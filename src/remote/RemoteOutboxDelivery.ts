import type { RemoteRequestStore } from './RemoteRequestStore';
import type { RemoteChannel, RemoteOutboxRecord } from './types';
import type { RemoteAuth } from './RemoteAuth';
import type { RemoteSpeechDelivery } from './RemoteSpeechDelivery';
import type { RemoteControllerOptions } from './remoteControllerOptions';
import type { CommandCleanupScheduler } from './CommandCleanupScheduler';
import { recordSessionQuestionMessages } from './RemoteSessionBridge';
import { plainTelegramText, splitTelegramText } from './TelegramText';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import { logDetachedRejection } from '../util/detachedPromise';
import { coalesceBacklog, formatBacklogSummary } from './outboxBacklog';
import { TelegramApiError } from './telegramSendQueue';
import { RemoteOutboxSender } from './RemoteOutboxSender';

const log = getLogger();

const MAX_ATTEMPTS = 10;
type CanDeliver = (chatId: string) => boolean | Promise<boolean>;
/** `retry` stops only its own chat's later items; `abandoned` is terminal. */
type ItemOutcome = 'sent' | 'abandoned' | 'retry';

/** B1: a refusal Telegram will never accept — 400 other than "not modified"
 *  (a success in every other path), 403, 404, 413. Everything else keeps the
 *  retry ladder. */
function isPermanentTelegramRefusal(err: unknown): boolean {
  if (!(err instanceof TelegramApiError)) return false;
  if (err.status === 400) return !/message is not modified/i.test(err.description);
  return err.status === 403 || err.status === 404 || err.status === 413;
}

export function createRemoteOutboxDelivery(input: {
  channel: RemoteChannel;
  store: RemoteRequestStore;
  auth: RemoteAuth;
  signal: AbortSignal;
  options: RemoteControllerOptions;
  speech?: RemoteSpeechDelivery | undefined;
  commandCleanup: CommandCleanupScheduler;
}): RemoteOutboxDelivery {
  const { channel, store, auth, signal, options, speech, commandCleanup } = input;
  return new RemoteOutboxDelivery({
    channel,
    store,
    maxMessageChars: options.maxMessageChars,
    signal,
    retryDelayMs: 1_000,
    onError: options.onError,
    canDeliver: (chatId) => auth.canDeliver(channel.name, chatId),
    speak: speech ? (chatId: string, text: string) => speech.speak(chatId, text) : undefined,
    armEphemeral: (chatId, messageIds) => commandCleanup.armEphemeral(chatId, messageIds),
    maxBacklog: options.unlockBacklogMax,
    workspaceRoot: options.workspaceRoot,
  });
}

/** What the delivery loop is built from: the transport and durable store it
 *  works on, plus the three optional behaviours layered on top of a send. */
export interface RemoteOutboxDeliveryDeps {
  channel: RemoteChannel;
  store: RemoteRequestStore;
  maxMessageChars: number;
  signal: AbortSignal;
  retryDelayMs?: number | undefined;
  onError?: ((message: string) => void) | undefined;
  canDeliver?: CanDeliver | undefined;
  /**
   * Optional spoken rendering, attempted AFTER the text is marked delivered.
   * Ordering is the contract: speech must never be able to affect whether a
   * message counts as sent, or a Piper failure would drive the retry loop.
   */
  speak?: ((chatId: string, text: string) => Promise<boolean>) | undefined;
  /**
   * Optional best-effort cleanup of a delivered ephemeral message (e.g. a
   * "model unloaded" broadcast). Called AFTER the item is marked delivered
   * and OUTSIDE the send/retry path, so a failure here can never requeue an
   * already-delivered item.
   */
  armEphemeral?: ((chatId: string, messageIds: string[]) => void) | undefined;
  maxBacklog?: number | undefined;
  workspaceRoot?: string | undefined;
}

/** One serialized, channel-scoped at-least-once notification delivery loop. */
export class RemoteOutboxDelivery {
  private running: Promise<void> | undefined;
  /**
   * Set by a kick that arrives while a pass is running. That pass has already
   * read the queue, so the kick would otherwise join it and be lost; its
   * `.finally` runs one more pass instead of waiting for the retry timer.
   */
  private kickPending = false;
  private stopped = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly channel: RemoteChannel;
  private readonly store: RemoteRequestStore;
  private maxMessageChars: number;
  private readonly signal: AbortSignal;
  private readonly retryDelayMs: number;
  private readonly onError?: ((message: string) => void) | undefined;
  private readonly canDeliver: CanDeliver;
  private readonly speak?: RemoteOutboxDeliveryDeps['speak'];
  private readonly armEphemeral?: RemoteOutboxDeliveryDeps['armEphemeral'];
  private maxBacklog: number;
  private readonly sender: RemoteOutboxSender;

  constructor(deps: RemoteOutboxDeliveryDeps) {
    this.channel = deps.channel;
    this.store = deps.store;
    this.maxMessageChars = deps.maxMessageChars;
    this.signal = deps.signal;
    this.retryDelayMs = deps.retryDelayMs ?? 1_000;
    this.onError = deps.onError;
    this.canDeliver = deps.canDeliver ?? (() => true);
    this.speak = deps.speak;
    this.armEphemeral = deps.armEphemeral;
    this.maxBacklog = deps.maxBacklog ?? 5;
    this.sender = new RemoteOutboxSender({
      channel: deps.channel,
      store: deps.store,
      signal: deps.signal,
      maxMessageChars: () => this.maxMessageChars,
      workspaceRoot: deps.workspaceRoot,
      stillBound: (item) => this.stillBound(item),
      report: (message) => this.report(message),
    });
  }

  start(): void {
    this.stopped = false;
    this.kick();
  }

  updateMaxMessageChars(maxMessageChars: number): void {
    this.maxMessageChars = maxMessageChars;
  }

  updateUnlockBacklogMax(maxBacklog: number): void {
    this.maxBacklog = maxBacklog;
  }

  kick(): void {
    if (this.stopped) return;
    if (this.running) {
      this.kickPending = true;
      return;
    }
    logDetachedRejection(this.ensureRunning(), 'remote: start outbox delivery');
  }

  /** Drain this chat's queue for at most two rounds; false leaves the caller responsible for a completion notice. */
  async flush(chatId: string): Promise<boolean> {
    if (this.stopped || this.signal.aborted) return false;
    for (let round = 0; round < 2; round += 1) {
      if (!this.running && !this.hasQueuedFor(chatId)) return true;
      await this.ensureRunning();
    }
    return !this.hasQueuedFor(chatId);
  }

  /** Keep the live split points where possible, with the canonical reply as the source. */
  prepareTelegramReply(
    text: string,
    speedLine: string | undefined,
    targets: ReadonlyArray<{ id: string; length: number }>,
  ): RemoteOutboxRecord['telegramReply'] {
    if (!targets.length) return undefined;
    const chars = Array.from(plainTelegramText(text.slice(0, this.maxMessageChars)).trim());
    if (chars.length < targets.length) return undefined;
    let offset = 0;
    const parts: NonNullable<RemoteOutboxRecord['telegramReply']> = targets.map((target, index) => {
      const remaining = targets.length - index - 1;
      const end = Math.min(offset + target.length, chars.length - remaining);
      const part = chars.slice(offset, end).join('');
      offset = end;
      return { text: part, messageId: target.id };
    });
    // `targets` is non-empty above and the map keeps one part per target, so
    // this index exists.
    const last = parts[parts.length - 1];
    const lastText = last.text + chars.slice(offset).join('');
    const [head, ...tail] = splitTelegramText(speedLine ? `${lastText}\n\n${speedLine}` : lastText);
    last.text = head;
    for (const part of tail) parts.push({ text: part });
    return parts.every((part) => part.text.trim()) ? parts : undefined;
  }

  /** Items still waiting to be sent to this chat; `sending` is not `pendingOutbox`. */
  private hasQueuedFor(chatId: string): boolean {
    return this.store.pendingOutbox(this.channel.name).some((item) => item.chatId === chatId);
  }

  /** The delivery loop, started if nothing is running; the same promise each caller joins. */
  private ensureRunning(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.deliver()
      .catch((err) =>
        this.onError?.(
          `Forge remote notification delivery failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      )
      .finally(() => {
        this.running = undefined;
        if (this.kickPending && !this.stopped) {
          this.kickPending = false;
          if (this.retryTimer) clearTimeout(this.retryTimer);
          this.retryTimer = undefined;
          logDetachedRejection(this.ensureRunning(), 'remote: start outbox delivery');
          return;
        }
        logDetachedRejection(this.scheduleRetry(), 'remote: retry an outbox delivery');
      });
    return this.running;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    await this.running;
  }

  private async coalesceChatBacklog(
    chatId: string,
    items: ReturnType<RemoteRequestStore['pendingOutbox']>,
  ): Promise<ReturnType<RemoteRequestStore['pendingOutbox']>> {
    const backlog =
      items.length > this.maxBacklog ? coalesceBacklog(items, this.maxBacklog) : undefined;
    if (!backlog?.coalesced.length) return items;
    const ids = backlog.coalesced.map((item) => item.id);
    await this.store.coalesceOutbox(ids);
    const summarized = backlog.coalesced.filter((item) => !item.ephemeral);
    if (!summarized.length) return backlog.deliverable;
    try {
      await this.channel.send(
        chatId,
        formatBacklogSummary(summarized, backlog.deliverable.length, this.maxMessageChars),
        { signal: this.signal },
      );
    } catch (err) {
      try {
        await this.store.coalesceOutbox(ids, 'pending');
      } catch (rollbackError) {
        throw new Error(
          `Unlock backlog summary failed (${String(err)}) and its items could not be restored (${String(rollbackError)}).`,
        );
      }
      throw err;
    }
    return backlog.deliverable;
  }

  private async deliver(): Promise<void> {
    const groups = new Map<string, ReturnType<RemoteRequestStore['pendingOutbox']>>();
    for (const item of this.store.pendingOutbox(this.channel.name)) {
      const group = groups.get(item.chatId) ?? [];
      group.push(item);
      groups.set(item.chatId, group);
    }
    for (const [chatId, items] of groups) {
      if (this.stopped) return;
      if (!(await this.canDeliver(chatId))) continue;
      // Abandon stale conversation-scoped items before coalescing so a backlog
      // summary never carries text from a conversation the chat has left.
      const fresh: typeof items = [];
      for (const item of items) {
        if (this.stopped) return;
        if (this.stillBound(item)) {
          fresh.push(item);
        } else {
          await this.store.markOutbox(item.id, 'abandoned');
        }
      }
      if (fresh.length === 0) continue;
      // R-B1: the coalesce throw stops only this chat — its items stay pending
      // for the retry pass, and no other chat waits behind it.
      let deliverable = fresh;
      try {
        deliverable = await this.coalesceChatBacklog(chatId, fresh);
      } catch (err) {
        this.report(
          `Forge remote notification delivery failed for chat ${chatId}: ${describeError(err)}`,
        );
        continue;
      }
      for (const item of deliverable) {
        if (this.stopped) return;
        if (!(await this.canDeliver(chatId))) continue;
        if (!this.stillBound(item)) {
          await this.store.markOutbox(item.id, 'abandoned');
          continue;
        }
        // B1: a failed item stops only its own chat's later items — order
        // inside one chat is kept, other chats keep flowing. An abandoned item
        // is terminal: the chat's next item goes in the same pass.
        if ((await this.deliverItem(item)) === 'retry') break;
      }
    }
  }

  private stillBound(item: ReturnType<RemoteRequestStore['pendingOutbox']>[number]): boolean {
    if (item.conversationId === undefined) return true;
    return this.store.binding(item.channel, item.chatId)?.conversationId === item.conversationId;
  }

  private async deliverItem(
    item: ReturnType<RemoteRequestStore['pendingOutbox']>[number],
  ): Promise<ItemOutcome> {
    if (!this.stillBound(item)) {
      await this.store.markOutbox(item.id, 'abandoned');
      return 'abandoned';
    }
    await this.store.markOutbox(item.id, 'sending');
    let sentIds: string[] | void;
    try {
      const result = await this.sender.send(item);
      if (result.kind === 'abandoned') {
        await this.store.markOutbox(item.id, 'abandoned');
        return 'abandoned';
      }
      sentIds = result.ids;
      await this.store.markOutbox(item.id, 'delivered');
      // Never inside the try that owns delivery state: `speak` swallows its
      // own errors, but the ordering has to make that impossible to get wrong
      // if it ever stops doing so.
      await this.speak?.(item.chatId, item.text).catch(() => false);
    } catch (err) {
      // B1: a permanent refusal is terminal on the first attempt; 429 and 5xx
      // keep the retry ladder, and every abandonment names its chat, kind and
      // Telegram's reason.
      if (isPermanentTelegramRefusal(err)) {
        await this.store.markOutbox(item.id, 'abandoned');
        this.reportAbandonment(item, err);
        return 'abandoned';
      }
      const terminal = item.attempts + 1 >= MAX_ATTEMPTS;
      await this.store.markOutbox(item.id, terminal ? 'abandoned' : 'pending');
      if (terminal) this.reportAbandonment(item, err);
      return terminal ? 'abandoned' : 'retry';
    }
    // Same rule: a failed record only costs reply-to-answer; /answer <id> still works.
    await recordSessionQuestionMessages(this.store, item.id, sentIds ?? []).catch((err) =>
      this.onError?.(`Forge could not record a session question's messages: ${String(err)}`),
    );
    // Best-effort, and OUTSIDE the try that owns delivery state: an
    // already-delivered item must never be requeued because arming its
    // ephemeral cleanup failed.
    if (item.ephemeral && this.armEphemeral) {
      try {
        this.armEphemeral(item.chatId, sentIds ?? []);
      } catch (err) {
        try {
          this.onError?.(
            `Forge remote ephemeral notification cleanup failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        } catch (err) {
          // A broken reporter hides that ephemeral cleanup was never armed; this
          // log line is the only place it can still be seen.
          log.warn(`[RemoteOutboxDelivery] cleanup-failure report failed: ${describeError(err)}`);
        }
      }
    }
    return 'sent';
  }

  /** Every abandonment names the chat, the item kind and Telegram's reason;
   *  a broken reporter must not cost the pass the rest of its flow. */
  private reportAbandonment(
    item: ReturnType<RemoteRequestStore['pendingOutbox']>[number],
    err: unknown,
  ): void {
    const kind = item.telegramReply ? 'reply' : item.media ? 'media' : 'text';
    const reason =
      err instanceof TelegramApiError ? err.description || err.message : describeError(err);
    this.report(
      `Forge remote ${kind} notification for chat ${item.chatId} was not delivered: ${reason}`,
    );
  }

  private report(message: string): void {
    try {
      this.onError?.(message);
    } catch (err) {
      // A broken reporter hides the notice; this log line is the only place it
      // can still be seen.
      log.warn(`[RemoteOutboxDelivery] failure report failed: ${describeError(err)}`);
    }
  }

  private async scheduleRetry(): Promise<void> {
    if (this.stopped || this.retryTimer) return;
    try {
      const pending = this.store.pendingOutbox(this.channel.name);
      const next = await this.nextDeliverable(pending);
      if (!next || this.stopped) return;
      const exponent = Math.max(0, Math.min(next.attempts - 1, 6));
      const delay = Math.min(this.retryDelayMs * 2 ** exponent, 60_000);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        this.kick();
      }, delay);
    } catch (err) {
      this.onError?.(
        `Forge remote notification scheduling failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async nextDeliverable<T extends { chatId: string }>(items: T[]): Promise<T | undefined> {
    for (const item of items) {
      if (await this.canDeliver(item.chatId)) return item;
    }
    return undefined;
  }
}
