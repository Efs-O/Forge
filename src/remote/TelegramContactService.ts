import { randomUUID } from 'crypto';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import type { HostSending } from '../sidebar/hostFacadeRoles';
import { ContactInstructionsLoader } from './ContactInstructionsLoader';
import {
  CONTACT_BURST_LIMIT,
  CONTACT_BURST_WINDOW_MS,
  CONTACT_HISTORY_LIMIT,
  MAX_CONTACT_TEXT,
  buildContactPrompt,
  contactBusyText,
  contactGroupRequiredText,
  contactPrivateText,
  contactThinkingText,
  contactThrottleText,
  containsSensitiveContactOutput,
} from './ContactPolicy';
import type { RemoteAuditLog } from './RemoteAuditLog';
import { logLostAuditRecord } from './RemoteAuditLog';
import type { RemoteAuth } from './RemoteAuth';
import { RemoteContactStore } from './RemoteContactStore';
import { TelegramContactCommands } from './TelegramContactCommands';
import { TelegramGroupContacts } from './TelegramGroupContacts';
import type {
  RemoteChannel,
  RemoteContactRecord,
  RemoteInboundDisposition,
  RemoteInboundEvent,
} from './types';
import { logDetachedRejection } from '../util/detachedPromise';

const OWNER_ALERT_COOLDOWN_MS = 60_000;
const log = getLogger();

type ContactTextEvent = Extract<RemoteInboundEvent, { kind: 'text' }>;

interface Burst {
  startedAt: number;
  count: number;
  messages: Array<{ role: 'contact' | 'owner'; text: string }>;
  messageIds: string[];
  timer?: ReturnType<typeof setTimeout>;
}

export interface TelegramContactRuntimeOptions {
  webEnabled: boolean;
}

/** What the contact workflow is built from: the transport, the durable contact
 *  store, the chat host a summary is written with, and the tuning knobs. */
export interface TelegramContactServiceDeps {
  channel: RemoteChannel;
  auth: RemoteAuth;
  store: RemoteContactStore;
  host: HostSending;
  instructions: ContactInstructionsLoader;
  audit?: RemoteAuditLog | undefined;
  onError?: ((message: string) => void) | undefined;
  burstWindowMs?: number;
  runtime?: TelegramContactRuntimeOptions;
}

/** Telegram group contact workflow; persistence remains owned by RemoteContactStore. */
export class TelegramContactService {
  private readonly abort = new AbortController();
  private readonly bursts = new Map<string, Burst>();
  private readonly activeGenerations = new Set<string>();
  private readonly ownerAlerts = new Map<string, number>();
  private readonly commands: TelegramContactCommands;
  private readonly group: TelegramGroupContacts;
  private readonly channel: RemoteChannel;
  private readonly auth: RemoteAuth;
  private readonly store: RemoteContactStore;
  private readonly host: HostSending;
  private readonly instructions: ContactInstructionsLoader;
  private readonly audit?: RemoteAuditLog | undefined;
  private readonly onError?: ((message: string) => void) | undefined;
  private readonly burstWindowMs: number;
  private readonly runtime: TelegramContactRuntimeOptions;

  constructor(deps: TelegramContactServiceDeps) {
    this.channel = deps.channel;
    this.auth = deps.auth;
    this.store = deps.store;
    this.host = deps.host;
    this.instructions = deps.instructions;
    this.audit = deps.audit;
    this.onError = deps.onError;
    this.burstWindowMs = deps.burstWindowMs ?? CONTACT_BURST_WINDOW_MS;
    this.runtime = deps.runtime ?? { webEnabled: false };
    this.commands = new TelegramContactCommands(
      this.channel,
      this.auth,
      this.store,
      this.audit,
      this.onError,
      this.abort.signal,
      (contactId) => this.cancelContactGeneration(contactId),
    );
    this.group = new TelegramGroupContacts({
      channel: this.channel,
      auth: this.auth,
      store: this.store,
      audit: this.audit,
      signal: this.abort.signal,
      acceptContactMessage: (event, contact, role) =>
        this.acceptContactMessage(event, contact, role),
    });
  }

  async handleNonOwner(event: RemoteInboundEvent): Promise<RemoteInboundDisposition | undefined> {
    if (event.channel !== 'telegram' || event.chatType !== 'private') return undefined;
    if (event.kind === 'contact_action') {
      await this.audit?.record(event, 'contact_foreign_callback').catch((error: unknown) => {
        logLostAuditRecord('contact_foreign_callback', error);
      });
      await this.answerCallback(event, contactPrivateText());
      return { kind: 'rejected', reason: 'contact callback is owner-only' };
    }
    if (event.kind !== 'text') return undefined;
    if (/^\/pair(?:\s|$)/i.test(event.text)) return undefined;
    // Also `/start@bot` and a deep-link `/start <payload>`: an exact match turned
    // those away with nothing recorded for the owner to approve.
    if (/^\/start(?:@\S+)?(?:\s|$)/i.test(event.text.trim())) return this.startRequest(event);
    const contact = this.store.byTelegram(event.senderId, event.chatId);
    if (!contact || contact.status !== 'active') {
      // Private chat: acknowledgeTelegramDisposition sends the reason, once.
      await this.audit?.record(event, 'contact_unknown_rejected').catch((error: unknown) => {
        logLostAuditRecord('contact_unknown_rejected', error);
      });
      return { kind: 'rejected', reason: contactPrivateText() };
    }
    await this.audit?.record(event, 'contact_private_rejected').catch((error: unknown) => {
      logLostAuditRecord('contact_private_rejected', error);
    });
    return { kind: 'rejected', reason: contactGroupRequiredText() };
  }

  async handleGroup(event: RemoteInboundEvent): Promise<RemoteInboundDisposition | undefined> {
    return this.group.handleGroup(event);
  }

  handleAction(
    event: Extract<RemoteInboundEvent, { kind: 'contact_action' }>,
  ): Promise<RemoteInboundDisposition> {
    return this.commands.handleAction(event);
  }

  handleOwnerCommand(
    event: ContactTextEvent,
    reply: RemoteChannel,
  ): Promise<RemoteInboundDisposition | undefined> {
    return this.commands.handleOwnerCommand(event, reply);
  }

  /**
   * Re-queue contact requests a reload or crash interrupted (audit A3): the
   * Telegram cursor is already past them. A `running` row followed by an
   * answer only gets marked; a repeat answer beats no answer at all.
   */
  async recoverInterrupted(): Promise<void> {
    for (const [contactId, open] of await this.store.reclaimUnfinished()) {
      if (this.bursts.has(contactId)) continue;
      this.bursts.set(contactId, {
        startedAt: Date.now(),
        count: open.length,
        messages: open.map((r) => ({
          role: r.role === 'owner' ? 'owner' : 'contact',
          text: r.text,
        })),
        messageIds: open.map((r) => r.id),
        timer: setTimeout(
          () =>
            logDetachedRejection(this.processBurst(contactId), 'remote: process a contact burst'),
          0,
        ),
      });
    }
  }

  dispose(): void {
    this.abort.abort();
    for (const burst of this.bursts.values()) if (burst.timer) clearTimeout(burst.timer);
    this.bursts.clear();
    this.host.cancelContactPrompts?.();
  }

  private async startRequest(event: ContactTextEvent): Promise<RemoteInboundDisposition> {
    // The sender's own name travels with the request: the numeric id alone opens
    // no profile that hides itself, and the owner cannot decide who to approve
    // from it. Absent names stay absent; `createPending` mirrors what arrives.
    const result = await this.store.createPending(event.senderId, event.chatId, {
      firstName: event.senderFirstName,
      lastName: event.senderLastName,
      username: event.senderUsername,
    });
    const action =
      result === 'created' ? 'contact_pending_registered' : 'contact_pending_duplicate';
    await this.audit?.record(event, action).catch((error: unknown) => {
      logLostAuditRecord(action, error);
    });
    await this.channel.send(
      event.chatId,
      result === 'contact'
        ? contactGroupRequiredText()
        : 'Forge: your request was sent to the owner for review.',
      { signal: this.abort.signal },
    );
    if (result === 'created') {
      const ownerId = await this.auth.getOwner('telegram');
      if (ownerId) {
        await this.notifyOwner(
          ownerId,
          'Forge: a new contact request is waiting. Use /contacts pending.',
        );
      }
    }
    return { kind: 'handled' };
  }

  private async acceptContactMessage(
    event: ContactTextEvent,
    contact: RemoteContactRecord,
    role: 'contact' | 'owner' = 'contact',
  ): Promise<RemoteInboundDisposition> {
    if (event.text.length > MAX_CONTACT_TEXT) {
      await this.channel.send(event.chatId, contactBusyText(), { signal: this.abort.signal });
      return { kind: 'rejected', reason: 'contact message exceeds the limit' };
    }
    // Telegram redelivers an update whose cursor was not committed; the same
    // message must not become a second request (audit A6).
    const inboundKey = `${event.channel}:${event.chatId}:${event.providerMessageId}`;
    if (this.store.hasInbound(inboundKey)) {
      await this.audit?.record(event, 'contact_duplicate_ignored').catch((error: unknown) => {
        logLostAuditRecord('contact_duplicate_ignored', error);
      });
      return { kind: 'handled' };
    }
    const now = Date.now();
    let burst = this.bursts.get(contact.id);
    if (!burst || now - burst.startedAt >= this.burstWindowMs) {
      if (burst?.timer) clearTimeout(burst.timer);
      burst = { startedAt: now, count: 0, messages: [], messageIds: [] };
      this.bursts.set(contact.id, burst);
    }
    if (burst.count >= CONTACT_BURST_LIMIT) {
      await this.audit?.record(event, 'contact_throttled').catch((error: unknown) => {
        logLostAuditRecord('contact_throttled', error);
      });
      await this.channel.send(event.chatId, contactThrottleText(), { signal: this.abort.signal });
      return { kind: 'handled' };
    }
    const messageId = randomUUID();
    // Durable before the acknowledgement: after "thinking…" the cursor moves
    // on, and this row is what a reload recovers the request from.
    const admitted = await this.store.appendInbound({
      id: messageId,
      contactId: contact.id,
      role,
      text: event.text,
      createdAt: now,
      inboundKey,
    });
    if (!admitted) {
      await this.audit?.record(event, 'contact_duplicate_ignored').catch((error: unknown) => {
        logLostAuditRecord('contact_duplicate_ignored', error);
      });
      return { kind: 'handled' };
    }
    burst.count += 1;
    burst.messages.push({ role, text: event.text });
    burst.messageIds.push(messageId);
    if (burst.count === 1) {
      await this.channel
        .send(event.chatId, contactThinkingText(), { signal: this.abort.signal })
        .catch((error: unknown) => {
          log.warn(`[remote] the contact "thinking…" notice failed: ${describeError(error)}`);
        });
    }
    if (burst.timer) clearTimeout(burst.timer);
    const delay = Math.max(0, burst.startedAt + this.burstWindowMs - Date.now());
    burst.timer = setTimeout(
      () => logDetachedRejection(this.processBurst(contact.id), 'remote: process a contact burst'),
      delay,
    );
    const action = burst.count === 1 ? 'contact_request_accepted' : 'contact_request_coalesced';
    await this.audit?.record(event, action).catch((error: unknown) => {
      logLostAuditRecord(action, error);
    });
    return { kind: 'handled' };
  }

  private async deliverBurstAnswer(
    contact: RemoteContactRecord,
    groupChatId: string,
    burst: Burst,
  ): Promise<void> {
    await this.store.setDisposition(burst.messageIds, 'running');
    const { prompt, systemPrompt } = buildContactPrompt({
      displayName: contact.displayName,
      history: this.store
        .thread(contact.id, CONTACT_HISTORY_LIMIT + burst.messageIds.length)
        .filter((message) => !burst.messageIds.includes(message.id)),
      messages: burst.messages,
      extraInstructions: this.instructions.load(),
    });
    const answer = (
      await this.host.runContactPrompt?.(prompt, systemPrompt, { web: this.runtime.webEnabled })
    )?.trim();
    if (!answer || answer.length > MAX_CONTACT_TEXT || containsSensitiveContactOutput(answer)) {
      throw new Error('contact answer failed the privacy guard');
    }
    if (!this.hasBoundGroup(contact.id, groupChatId)) {
      await this.settle(burst.messageIds, 'failed');
      return;
    }
    await this.channel.send(groupChatId, answer, { signal: this.abort.signal });
    await this.store.appendThread({
      id: randomUUID(),
      contactId: contact.id,
      role: 'assistant',
      text: answer,
      createdAt: Date.now(),
    });
    await this.settle(burst.messageIds, 'answered');
    await this.audit
      ?.record(this.syntheticEvent(contact), 'contact_answer_sent')
      .catch((error: unknown) => {
        logLostAuditRecord('contact_answer_sent', error);
      });
  }

  private hasBoundGroup(contactId: string, groupChatId: string): boolean {
    const current = this.store.byId(contactId);
    return Boolean(
      current &&
      current.status === 'active' &&
      current.groupStatus === 'bound' &&
      current.groupChatId === groupChatId,
    );
  }

  private async processBurst(contactId: string): Promise<void> {
    const burst = this.bursts.get(contactId);
    if (!burst) return;
    this.bursts.delete(contactId);
    if (this.activeGenerations.has(contactId)) {
      this.bursts.set(contactId, burst);
      burst.timer = setTimeout(
        () => logDetachedRejection(this.processBurst(contactId), 'remote: process a contact burst'),
        1_000,
      );
      return;
    }
    const contact = this.store.byId(contactId);
    const groupChatId = contact?.groupChatId;
    if (
      !contact ||
      contact.status !== 'active' ||
      contact.groupStatus !== 'bound' ||
      !groupChatId
    ) {
      await this.settle(burst.messageIds, 'failed');
      return;
    }
    this.activeGenerations.add(contactId);
    try {
      await this.deliverBurstAnswer(contact, groupChatId, burst);
    } catch (error) {
      await this.settle(burst.messageIds, 'failed');
      if (!this.hasBoundGroup(contact.id, groupChatId)) {
        return;
      }
      await this.audit
        ?.record(this.syntheticEvent(contact), 'contact_unavailable')
        .catch((error: unknown) => {
          logLostAuditRecord('contact_unavailable', error);
        });
      await this.channel
        .send(groupChatId, contactBusyText(), { signal: this.abort.signal })
        .catch((noticeError: unknown) => {
          log.warn(`[remote] the contact "busy" notice failed: ${describeError(noticeError)}`);
        });
      await this.notifyOwnerRateLimited(
        contact.id,
        `Forge: contact service could not answer ${contact.displayName}; Forge may be offline or busy.`,
      );
      this.onError?.(
        `Forge contact request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.activeGenerations.delete(contactId);
      if (this.bursts.has(contactId))
        logDetachedRejection(this.processBurst(contactId), 'remote: process a contact burst');
    }
  }

  /** Record a burst's outcome; a failed write is reported, never swallowed. */
  private async settle(ids: readonly string[], disposition: 'answered' | 'failed'): Promise<void> {
    await this.store.setDisposition(ids, disposition).catch((err: Error) => {
      this.onError?.(`Forge could not record a contact request as ${disposition}: ${err.message}`);
    });
  }

  private cancelContactGeneration(contactId: string): void {
    const burst = this.bursts.get(contactId);
    if (burst?.timer) clearTimeout(burst.timer);
    this.bursts.delete(contactId);
    if (burst)
      logDetachedRejection(
        this.settle(burst.messageIds, 'failed'),
        'remote: settle a contact burst',
      );
    if (this.activeGenerations.has(contactId)) this.host.cancelContactPrompts?.();
  }

  private notifyOwner(ownerId: string, text: string): Promise<void> {
    return this.channel.send(ownerId, text, { signal: this.abort.signal }).then(() => undefined);
  }

  private async notifyOwnerRateLimited(key: string, text: string): Promise<void> {
    const now = Date.now();
    const previous = this.ownerAlerts.get(key) ?? 0;
    if (now - previous < OWNER_ALERT_COOLDOWN_MS) return;
    const ownerId = await this.auth.getOwner('telegram');
    if (!ownerId) return;
    this.ownerAlerts.set(key, now);
    await this.notifyOwner(ownerId, text).catch((error: unknown) => {
      log.warn(`[remote] the owner contact alert failed: ${describeError(error)}`);
    });
  }

  private async answerCallback(
    event: Extract<RemoteInboundEvent, { kind: 'contact_action' }>,
    text: string,
  ): Promise<void> {
    await this.channel
      .answerCallbackQuery?.(event.providerMessageId, text, { signal: this.abort.signal })
      .catch((error: unknown) => {
        log.warn(`[remote] could not answer a contact callback: ${describeError(error)}`);
      });
  }

  private syntheticEvent(contact: RemoteContactRecord): ContactTextEvent {
    return {
      channel: 'telegram',
      kind: 'text',
      providerMessageId: `contact-${contact.id}`,
      senderId: contact.telegramUserId,
      chatId: contact.groupChatId ?? contact.telegramChatId,
      chatType: contact.groupChatId ? 'group' : 'private',
      receivedAt: Date.now(),
      text: '',
    };
  }
}
