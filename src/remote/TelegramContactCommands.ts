import { randomBytes, randomUUID } from 'crypto';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import { MAX_CONTACT_TEXT, cleanContactDisplayName, contactNameMatches } from './ContactPolicy';
import type { RemoteAuditLog } from './RemoteAuditLog';
import { logLostAuditRecord } from './RemoteAuditLog';
import type { RemoteAuth } from './RemoteAuth';
import { RemoteContactStore } from './RemoteContactStore';
import type {
  RemoteChannel,
  RemoteContactOutboundRecord,
  RemoteContactPendingRecord,
  RemoteContactRecord,
  RemoteInboundDisposition,
  RemoteInboundEvent,
} from './types';

const log = getLogger();

type ContactTextEvent = Extract<RemoteInboundEvent, { kind: 'text' }>;
type ContactActionEvent = Extract<RemoteInboundEvent, { kind: 'contact_action' }>;

/** Owner-only command and confirmation handling for the Telegram contact facade. */
export class TelegramContactCommands {
  constructor(
    private readonly channel: RemoteChannel,
    private readonly auth: RemoteAuth,
    private readonly store: RemoteContactStore,
    private readonly audit: RemoteAuditLog | undefined,
    private readonly onError: ((message: string) => void) | undefined,
    private readonly signal: AbortSignal,
    private readonly onContactStateChanged?: (contactId: string) => void,
  ) {}

  async handleAction(event: ContactActionEvent): Promise<RemoteInboundDisposition> {
    const ownerId = await this.auth.getOwner('telegram');
    const draft = this.store.outboundById(event.correlationId);
    if (!ownerId || !draft || event.senderId !== ownerId || event.chatId !== draft.ownerChatId) {
      await this.audit?.record(event, 'contact_foreign_callback').catch((error: unknown) => {
        logLostAuditRecord('contact_foreign_callback', error);
      });
      await this.answerCallback(event, 'This approval is not yours.');
      return { kind: 'rejected', reason: 'contact callback is not owned by this chat' };
    }
    this.auth.touch(event);
    if (event.action === 'cancel') {
      const result = await this.store.cancel(draft.id, ownerId);
      await this.finishCallback(event, result === 'cancelled' ? 'Cancelled.' : 'Already handled.');
      const action = result === 'cancelled' ? 'contact_cancelled' : 'contact_duplicate_callback';
      await this.audit?.record(event, action).catch((error: unknown) => {
        logLostAuditRecord(action, error);
      });
      return result === 'cancelled'
        ? { kind: 'handled' }
        : { kind: 'rejected', reason: 'contact draft is no longer pending' };
    }
    const result = await this.store.claim(draft.id, ownerId);
    if (result !== 'claimed') {
      await this.finishCallback(event, result === 'expired' ? 'Expired.' : 'Already handled.');
      const action =
        result === 'not_owned' ? 'contact_foreign_callback' : 'contact_duplicate_callback';
      await this.audit?.record(event, action).catch((error: unknown) => {
        logLostAuditRecord(action, error);
      });
      return { kind: 'rejected', reason: 'contact draft is no longer pending' };
    }
    await this.finishCallback(event, 'Sending.');
    return this.deliverClaimedDraft(event, draft, ownerId);
  }

  private async deliverClaimedDraft(
    event: ContactActionEvent,
    draft: NonNullable<ReturnType<RemoteContactStore['outboundById']>>,
    ownerId: string,
  ): Promise<RemoteInboundDisposition> {
    try {
      const contact = this.store.byId(draft.contactId);
      if (
        !contact ||
        contact.status !== 'active' ||
        contact.groupStatus !== 'bound' ||
        contact.groupChatId !== draft.recipientChatId
      ) {
        await this.store.setState(draft.id, 'failed');
        await this.audit?.record(event, 'contact_send_stale').catch((error: unknown) => {
          logLostAuditRecord('contact_send_stale', error);
        });
        return { kind: 'rejected', reason: 'contact group is no longer linked' };
      }
      await this.channel.send(draft.recipientChatId, draft.text, { signal: this.signal });
      await this.store.setState(draft.id, 'sent');
      await this.store.appendThread({
        id: randomUUID(),
        contactId: draft.contactId,
        role: 'assistant',
        text: draft.text,
        createdAt: Date.now(),
      });
      await this.audit?.record(event, 'contact_sent', draft.id).catch((error: unknown) => {
        logLostAuditRecord('contact_sent', error);
      });
      return { kind: 'handled' };
    } catch (error) {
      await this.store.setState(draft.id, 'failed');
      await this.audit?.record(event, 'contact_send_failed', draft.id).catch((error: unknown) => {
        logLostAuditRecord('contact_send_failed', error);
      });
      await this.notifyOwner(
        ownerId,
        `Forge: the approved message to ${draft.recipientDisplayName} could not be delivered.`,
      ).catch((noticeError: unknown) => {
        log.warn(
          `[remote] could not tell the owner a contact send failed: ${describeError(noticeError)}`,
        );
      });
      this.onError?.(
        `Forge contact delivery failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { kind: 'handled' };
    }
  }

  async handleOwnerCommand(
    event: ContactTextEvent,
    reply: RemoteChannel,
  ): Promise<RemoteInboundDisposition | undefined> {
    const text = event.text.trim();
    if (!/^\/(?:contacts?|send)(?:\s|$)/i.test(text)) return undefined;
    if (/^\/contacts?\s+pending$/i.test(text)) return this.handlePendingListCommand(event, reply);
    if (/^\/contacts?\s+list$/i.test(text)) return this.handleActiveListCommand(event, reply);
    const approval = /^\/contact\s+approve\s+(\S+)\s+(.+)$/is.exec(text);
    if (approval) return this.handleApproveCommand(event, reply, approval[1], approval[2]);
    const rejection = /^\/contact\s+reject\s+(\S+)$/i.exec(text);
    if (rejection) return this.handleRejectCommand(event, reply, rejection[1]);
    const bind = /^\/contact\s+bind\s+(\S+)$/i.exec(text);
    if (bind) return this.handleBindCommand(event, reply, bind[1]);
    const disable = /^\/contact\s+disable\s+(.+)$/is.exec(text);
    if (disable) return this.changeGroupState(event, reply, disable[1].trim(), 'disable');
    const unbind = /^\/contact\s+unbind\s+(.+)$/is.exec(text);
    if (unbind) return this.changeGroupState(event, reply, unbind[1].trim(), 'unbind');
    const direct = /^\/send\s+([^:]+):\s*([\s\S]+)$/i.exec(text);
    if (direct) return this.handleDirectSendCommand(event, reply, direct[1], direct[2]);
    return this.sendOwnerUsage(
      event,
      reply,
      'usage: /contacts pending|list, /contact approve|reject|bind|link|disable|unbind, or /send <name>: <message>',
    );
  }

  private async handlePendingListCommand(
    event: ContactTextEvent,
    reply: RemoteChannel,
  ): Promise<RemoteInboundDisposition> {
    const pending = await this.nameUnnamedRequests(this.store.pending());
    await reply.send(
      event.chatId,
      pending.length === 0
        ? 'Forge: no pending contact requests.'
        : `Forge: pending contacts:\n${pending.map((item) => pendingRequestLine(item)).join('\n')}`,
      { signal: this.signal },
    );
    return { kind: 'handled' };
  }

  private async handleActiveListCommand(
    event: ContactTextEvent,
    reply: RemoteChannel,
  ): Promise<RemoteInboundDisposition> {
    const contacts = this.store.contacts(true);
    await reply.send(
      event.chatId,
      contacts.length === 0
        ? 'Forge: no active contacts.'
        : `Forge: active contacts:\n${contacts
            .map((item) => `- ${item.displayName} (${item.id.slice(0, 8)}, ${item.groupStatus})`)
            .join('\n')}`,
      { signal: this.signal },
    );
    return { kind: 'handled' };
  }

  private async handleApproveCommand(
    event: ContactTextEvent,
    reply: RemoteChannel,
    rawId: string,
    rawName: string,
  ): Promise<RemoteInboundDisposition> {
    const displayName = cleanContactDisplayName(rawName);
    const pending = this.findByShortId(
      rawId,
      this.store.pending().map((item) => item.id),
    );
    if (!displayName || displayName.length > 80 || pending.length !== 1) {
      return this.sendOwnerUsage(
        event,
        reply,
        'usage: /contact approve <pending-id> <display-name>',
      );
    }
    const contact = await this.store.approve(pending[0], displayName);
    await reply.send(
      event.chatId,
      contact
        ? `Forge: contact approved as ${contact.displayName}; now link a private group with /contact link ${contact.displayName}.`
        : 'Forge: contact request is no longer pending.',
      { signal: this.signal },
    );
    const action = contact ? 'contact_approved' : 'contact_duplicate_rejected';
    await this.audit?.record(event, action).catch((error: unknown) => {
      logLostAuditRecord(action, error);
    });
    return { kind: 'handled' };
  }

  private async handleRejectCommand(
    event: ContactTextEvent,
    reply: RemoteChannel,
    rawId: string,
  ): Promise<RemoteInboundDisposition> {
    // Resolved over every request row, not just the pending ones: an id the
    // owner has already declined is answered as such, not read as a typo.
    const matches = this.findByShortId(
      rawId,
      this.store.allPendingRequests().map((item) => item.id),
    );
    if (matches.length !== 1) {
      return this.sendOwnerUsage(event, reply, 'usage: /contact reject <pending-id>');
    }
    const rejected = await this.store.reject(matches[0]);
    await reply.send(
      event.chatId,
      rejected
        ? `Forge: contact request ${matches[0].slice(0, 8)} rejected.`
        : 'Forge: contact request is no longer pending.',
      { signal: this.signal },
    );
    const action = rejected ? 'contact_rejected' : 'contact_duplicate_rejected';
    await this.audit?.record(event, action).catch((error: unknown) => {
      logLostAuditRecord(action, error);
    });
    return { kind: 'handled' };
  }

  private async handleBindCommand(
    event: ContactTextEvent,
    reply: RemoteChannel,
    token: string,
  ): Promise<RemoteInboundDisposition> {
    const result = await this.store.confirmGroupLink(token, event.senderId);
    const action = `contact_group_bind_${result}`;
    await this.audit?.record(event, action).catch((error: unknown) => {
      logLostAuditRecord(action, error);
    });
    if (result !== 'confirmed')
      return this.sendOwnerUsage(event, reply, this.groupLinkResult(result));
    await reply.send(event.chatId, this.groupLinkResult(result), {
      signal: this.signal,
    });
    return { kind: 'handled' };
  }

  private async handleDirectSendCommand(
    event: ContactTextEvent,
    reply: RemoteChannel,
    rawTarget: string,
    rawMessage: string,
  ): Promise<RemoteInboundDisposition> {
    const message = rawMessage.trim();
    if (!message || message.length > MAX_CONTACT_TEXT) {
      return this.sendOwnerUsage(
        event,
        reply,
        'usage: /send <name>: <message up to 12000 characters>',
      );
    }
    const matches = this.resolveContacts(rawTarget.trim());
    if (matches.length !== 1) {
      return this.sendOwnerUsage(
        event,
        reply,
        matches.length > 1
          ? 'Forge: multiple contacts match; use the short contact id.'
          : 'Forge: contact not found.',
      );
    }
    if (matches[0].groupStatus !== 'bound') {
      return this.sendOwnerUsage(event, reply, 'Forge: link this contact to a group first.');
    }
    await this.createAndPreview(matches[0], event.senderId, message, event);
    return { kind: 'handled' };
  }

  private async createAndPreview(
    contact: RemoteContactRecord,
    ownerId: string,
    text: string,
    source?: ContactTextEvent,
  ): Promise<void> {
    const recipientChatId = contact.groupChatId;
    if (contact.groupStatus !== 'bound' || !recipientChatId) {
      throw new Error('contact group is not linked');
    }
    const sendInlineKeyboard = this.channel.sendInlineKeyboard;
    if (!sendInlineKeyboard) throw new Error('contact approval transport is unavailable');
    const now = Date.now();
    const draft: RemoteContactOutboundRecord = {
      id: randomBytes(18).toString('base64url'),
      contactId: contact.id,
      ownerId,
      ownerChatId: ownerId,
      recipientChatId,
      recipientDisplayName: contact.displayName,
      text,
      createdAt: now,
      expiresAt: now + 10 * 60_000,
      updatedAt: now,
      state: 'pending',
    };
    await this.store.createOutbound(draft);
    await this.audit
      ?.record(source ?? this.syntheticEvent(contact), 'contact_draft_created', draft.id)
      .catch((error: unknown) => {
        logLostAuditRecord('contact_draft_created', error);
      });
    try {
      await sendInlineKeyboard.call(
        this.channel,
        ownerId,
        `${contact.displayName} asked:\n[owner-supplied message]\n\nForge drafted:\n${text}`,
        [
          [
            { text: 'Send', callbackData: `c:${draft.id}:s` },
            { text: 'Cancel', callbackData: `c:${draft.id}:c` },
          ],
        ],
        { signal: this.signal },
      );
      await this.audit
        ?.record(source ?? this.syntheticEvent(contact), 'contact_owner_previewed', draft.id)
        .catch((error: unknown) => {
          logLostAuditRecord('contact_owner_previewed', error);
        });
    } catch (error) {
      await this.store.setState(draft.id, 'failed');
      throw error;
    }
  }

  private async changeGroupState(
    event: ContactTextEvent,
    reply: RemoteChannel,
    query: string,
    action: 'disable' | 'unbind',
  ): Promise<RemoteInboundDisposition> {
    const matches = this.resolveContacts(query);
    if (matches.length !== 1) {
      return this.sendOwnerUsage(
        event,
        reply,
        matches.length > 1
          ? 'Forge: multiple contacts match; use the short contact id.'
          : 'Forge: contact not found.',
      );
    }
    const changed =
      action === 'disable'
        ? await this.store.disable(matches[0].id)
        : await this.store.unbind(matches[0].id);
    await reply.send(
      event.chatId,
      changed ? `Forge: contact ${action}d.` : 'Forge: contact was not changed.',
      { signal: this.signal },
    );
    if (changed) this.onContactStateChanged?.(matches[0].id);
    return { kind: 'handled' };
  }

  private resolveContacts(query: string): RemoteContactRecord[] {
    const contacts = this.store.contacts(true);
    const byId = contacts.filter((contact) => contact.id === query || contact.id.startsWith(query));
    return byId.length > 0 ? byId : contactNameMatches(contacts, query);
  }

  private findByShortId(query: string, ids: string[]): string[] {
    return ids.filter((id) => id === query || id.startsWith(query));
  }

  /**
   * A request made before the sender's name was kept shows the owner an id, and
   * an id opens no profile that hides itself. Ask the transport once per such
   * request, save what it answers so the next listing needs no call, and format
   * the copy rather than the stored row. A transport with no such lookup, or one
   * that refuses, leaves the request listed exactly as it was.
   */
  private async nameUnnamedRequests(
    pending: RemoteContactPendingRecord[],
  ): Promise<RemoteContactPendingRecord[]> {
    const lookup = this.channel.lookupContactSender;
    if (!lookup) return pending;
    return Promise.all(
      pending.map(async (record) => {
        if (record.firstName || record.username) return record;
        const found = await lookup.call(this.channel, record.telegramChatId);
        if (!found) return record;
        await this.store.rememberSenderNames(record.id, found);
        return { ...record, ...found };
      }),
    );
  }

  private groupLinkResult(result: string): string {
    return result === 'confirmed'
      ? 'Forge: group linked. The approved contact can now chat in this private group.'
      : result === 'missing'
        ? 'Forge: no group link with that id. Send /contact link <name> in the group first, then use the id it replies with (not the pending-request id).'
        : `Forge: group link could not be confirmed (${result}).`;
  }

  /**
   * Sent here, through the reply channel, and reported as handled: a
   * `rejected` reason is sent by acknowledgeTelegramDisposition instead, which
   * showed private refusals twice and never deleted them.
   */
  private async sendOwnerUsage(
    event: ContactTextEvent,
    reply: RemoteChannel,
    text: string,
  ): Promise<RemoteInboundDisposition> {
    await reply.send(event.chatId, text, { signal: this.signal });
    return { kind: 'handled' };
  }

  private notifyOwner(ownerId: string, text: string): Promise<void> {
    return this.channel.send(ownerId, text, { signal: this.signal }).then(() => undefined);
  }

  private async answerCallback(event: ContactActionEvent, text: string): Promise<void> {
    await this.channel
      .answerCallbackQuery?.(event.providerMessageId, text, { signal: this.signal })
      .catch((error: unknown) => {
        log.warn(`[remote] could not answer a contact callback: ${describeError(error)}`);
      });
  }

  private async finishCallback(event: ContactActionEvent, text: string): Promise<void> {
    await this.answerCallback(event, text);
    await this.channel
      .clearInlineKeyboard?.(event.chatId, event.messageId, { signal: this.signal })
      .catch((error: unknown) => {
        log.warn(`[remote] could not clear a contact's inline keyboard: ${describeError(error)}`);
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

/**
 * One `/contacts pending` line. The id alone was the whole line before, and a
 * Telegram id that hides its profile cannot be looked up from it: the name the
 * sender gave (or the transport looked up) is what makes the request answerable.
 */
function pendingRequestLine(record: RemoteContactPendingRecord): string {
  const name = [record.firstName, record.lastName]
    .filter((part): part is string => Boolean(part))
    .join(' ');
  const username = record.username ? ` (@${record.username})` : '';
  return `- ${record.id.slice(0, 8)} ${name || 'name unknown'}${username}`;
}
