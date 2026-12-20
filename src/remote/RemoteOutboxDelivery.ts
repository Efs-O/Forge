import * as fs from 'fs/promises';
import * as path from 'path';
import type { RemoteRequestStore } from './RemoteRequestStore';
import type { RemoteChannel, RemoteOutboxRecord } from './types';
import type { RemoteAuth } from './RemoteAuth';
import type { RemoteSpeechDelivery } from './RemoteSpeechDelivery';
import type { RemoteControllerOptions } from './remoteControllerOptions';
import type { CommandCleanupScheduler } from './CommandCleanupScheduler';
import { recordSessionQuestionMessages } from './RemoteSessionBridge';
import { plainTelegramText, splitTelegramText } from './TelegramText';
import {
  fileDeliveryRefusal,
  validateWorkspaceFileForDelivery,
} from '../util/fileDeliveryValidation';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import { logDetachedRejection } from '../util/detachedPromise';
import { errorCode } from '../util/errorCode';

const log = getLogger();

const MAX_ATTEMPTS = 10;
type CanDeliver = (chatId: string) => boolean | Promise<boolean>;
type SendItemResult = { kind: 'abandoned' } | { kind: 'sent'; ids: string[] | void };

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
  private readonly workspaceRoot?: string | undefined;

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
    this.workspaceRoot = deps.workspaceRoot;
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
      const deliverable = await this.coalesceChatBacklog(chatId, fresh);
      for (const item of deliverable) {
        if (this.stopped) return;
        if (!(await this.canDeliver(chatId))) continue;
        if (!this.stillBound(item)) {
          await this.store.markOutbox(item.id, 'abandoned');
          continue;
        }
        if (!(await this.deliverItem(item))) return;
      }
    }
  }

  private stillBound(item: ReturnType<RemoteRequestStore['pendingOutbox']>[number]): boolean {
    if (item.conversationId === undefined) return true;
    return this.store.binding(item.channel, item.chatId)?.conversationId === item.conversationId;
  }

  private async deliverItem(
    item: ReturnType<RemoteRequestStore['pendingOutbox']>[number],
  ): Promise<boolean> {
    if (!this.stillBound(item)) {
      await this.store.markOutbox(item.id, 'abandoned');
      return true;
    }
    await this.store.markOutbox(item.id, 'sending');
    let sentIds: string[] | void;
    try {
      const result = await this.sendItem(item);
      if (result.kind === 'abandoned') {
        await this.store.markOutbox(item.id, 'abandoned');
        return true;
      }
      sentIds = result.ids;
      await this.store.markOutbox(item.id, 'delivered');
      // Never inside the try that owns delivery state: `speak` swallows its
      // own errors, but the ordering has to make that impossible to get wrong
      // if it ever stops doing so.
      await this.speak?.(item.chatId, item.text).catch(() => false);
    } catch {
      await this.store.markOutbox(
        item.id,
        item.attempts + 1 >= MAX_ATTEMPTS ? 'abandoned' : 'pending',
      );
      return false;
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
    return true;
  }

  private async sendTelegramReply(
    item: ReturnType<RemoteRequestStore['pendingOutbox']>[number],
    parts: NonNullable<RemoteOutboxRecord['telegramReply']>,
  ): Promise<SendItemResult> {
    const { editMessage, sendProgress } = this.channel;
    if (!editMessage || !sendProgress) throw new Error('Telegram reply editing is unavailable.');
    const ids: string[] = [];
    for (const [index, part] of parts.entries()) {
      if (!this.stillBound(item)) return { kind: 'abandoned' };
      const options = { signal: this.signal, stopButton: false };
      let id = part.messageId;
      if (id) {
        await editMessage.call(this.channel, item.chatId, id, part.text, options);
      } else {
        id = await sendProgress.call(this.channel, item.chatId, part.text, options);
        if (!id) throw new Error('Telegram did not return a reply message id.');
        await this.store.recordTelegramReplyPart(item.id, index, id);
      }
      ids.push(id);
    }
    return { kind: 'sent', ids };
  }

  private async sendItem(
    item: ReturnType<RemoteRequestStore['pendingOutbox']>[number],
  ): Promise<SendItemResult> {
    if (item.telegramReply) return this.sendTelegramReply(item, item.telegramReply);
    if (!item.media) {
      if (!this.stillBound(item)) return { kind: 'abandoned' };
      const ids = await this.channel.send(item.chatId, item.text.slice(0, this.maxMessageChars), {
        signal: this.signal,
        ...(item.speedLine ? { speedLine: item.speedLine } : {}),
      });
      return { kind: 'sent', ids };
    }
    const original = await validateWorkspaceFileForDelivery(
      item.media.workspacePath,
      this.workspaceRoot,
    );
    let chosen = original.ok ? original : undefined;
    let preview = false;
    if (!original.ok && original.reason === 'too-large' && item.media.previewPath) {
      const candidate = await validateWorkspaceFileForDelivery(
        item.media.previewPath,
        this.workspaceRoot,
      );
      if (candidate.ok) {
        chosen = candidate;
        preview = true;
      }
    }
    if (!this.stillBound(item)) return { kind: 'abandoned' };
    if (!chosen) {
      const detail = !original.ok ? ` (${fileDeliveryRefusal(original)})` : '';
      const note = `Forge: the media file could not be attached${detail}. Full file: ${item.media.workspacePath}`;
      const ids = await this.channel.send(item.chatId, note.slice(0, this.maxMessageChars), {
        signal: this.signal,
      });
      return { kind: 'sent', ids };
    }
    const caption = preview
      ? `${item.text}\nPreview; full file: ${item.media.workspacePath}`
      : item.text;
    const native = item.media.kind === 'video' ? this.channel.sendVideo : this.channel.sendAudio;
    const send = native ?? this.channel.sendDocument;
    if (!send) {
      const ids = await this.channel.send(
        item.chatId,
        `Forge: this transport cannot send ${item.media.kind} files. Full file: ${item.media.workspacePath}`,
        { signal: this.signal },
      );
      return { kind: 'sent', ids };
    }
    await send.call(this.channel, item.chatId, chosen.absolutePath, caption, this.signal);
    // Only now: a throw above keeps the preview for the retry, and the render
    // that went out is the one the owner still has on disk.
    await this.deleteTelegramPreview(item.media.previewPath);
    return { kind: 'sent', ids: undefined };
  }

  /**
   * Delete the `.telegram-preview` copy beside a media render once the send has
   * landed. Nothing archives these: a preview survived even when the original
   * was small enough to send whole, so every oversized render left one behind
   * for good. The path comes out of a persisted store, so it is treated as data
   * — only a workspace-relative file whose own name carries the preview marker
   * is removed — and a failure here never requeues an already-delivered item.
   */
  private async deleteTelegramPreview(previewPath: string | undefined): Promise<void> {
    if (!previewPath || !this.workspaceRoot) return;
    const absolute = path.resolve(this.workspaceRoot, previewPath);
    const relative = path.relative(this.workspaceRoot, absolute);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return;
    if (!/\.telegram-preview\.[a-z0-9]+$/i.test(path.basename(absolute))) return;
    try {
      await fs.rm(absolute);
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') {
        try {
          this.onError?.(`Forge could not delete a Telegram preview: ${String(err)}`);
        } catch (err) {
          // A broken reporter hides that the preview file is still on disk; this
          // log line is the only place it can still be seen.
          log.warn(`[RemoteOutboxDelivery] preview-delete report failed: ${describeError(err)}`);
        }
      }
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

function coalesceBacklog(
  items: ReturnType<RemoteRequestStore['pendingOutbox']>,
  maximum: number,
): {
  coalesced: typeof items;
  deliverable: typeof items;
} {
  const persistent = items.filter((item) => !item.ephemeral);
  const retainedIds = new Set(
    persistent.filter((item) => item.media || item.telegramReply).map((item) => item.id),
  );
  const textItems = persistent.filter((item) => !item.media && !item.telegramReply);
  const recentTextIds = new Set(textItems.slice(-maximum).map((item) => item.id));
  const deliverableIds = new Set([...retainedIds, ...recentTextIds]);
  return {
    coalesced: [
      ...items.filter((item) => item.ephemeral),
      ...textItems.filter((item) => !recentTextIds.has(item.id)),
    ],
    deliverable: persistent.filter((item) => deliverableIds.has(item.id)),
  };
}

function formatBacklogSummary(
  coalesced: ReturnType<RemoteRequestStore['pendingOutbox']>,
  followCount: number,
  maximumChars: number,
): string {
  const lines = coalesced.map(
    (item) => `${formatOutboxTime(item.updatedAt)} · ${firstLine(item.text, 80)}`,
  );
  const header = `Forge: ${coalesced.length} earlier messages were held back. The last ${followCount} follow in full. Earlier ones:`;
  let text = header;
  for (let index = 0; index < lines.length; index += 1) {
    const candidate = `${text}\n${lines[index]}`;
    const hasMore = index < lines.length - 1;
    const suffix = hasMore ? `\n… and ${lines.length - index - 1} more` : '';
    if (candidate.length + suffix.length > maximumChars) {
      return appendSummaryRemainder(text, lines.length - index, maximumChars);
    }
    text = candidate;
  }
  return text.length <= maximumChars ? text : text.slice(0, maximumChars);
}

function appendSummaryRemainder(text: string, remaining: number, maximumChars: number): string {
  const suffix = `… and ${remaining} more`;
  const prefixLength = Math.max(0, maximumChars - suffix.length - 1);
  return `${text.slice(0, prefixLength).trimEnd()}\n${suffix}`.slice(0, maximumChars);
}

function firstLine(text: string, maximum: number): string {
  const first = text.split(/\r?\n/, 1)[0] ?? '';
  return first.length > maximum ? `${first.slice(0, maximum - 1)}…` : first;
}

function formatOutboxTime(timestamp: number): string {
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}
