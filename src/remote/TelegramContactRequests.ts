/**
 * A stranger's `/start`: the cap on open pending requests, the audit record for
 * one the cap dropped, and the owner's hourly overflow summary. Extracted from
 * `TelegramContactService` because admission is one concern with its own inputs
 * and that file is near its line cap; persistence stays owned by
 * `RemoteContactStore`.
 */

import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import type { RemoteAuditLog } from './RemoteAuditLog';
import { logLostAuditRecord } from './RemoteAuditLog';
import type { RemoteAuth } from './RemoteAuth';
import type { RemoteContactStore } from './RemoteContactStore';
import {
  contactGroupRequiredText,
  contactRequestCapText,
  contactRequestOverflowText,
} from './ContactPolicy';
import type { RemoteChannel, RemoteInboundDisposition, RemoteInboundEvent } from './types';

/** Open requests above which a new one is dropped instead of queued. */
export const MAX_OPEN_PENDING_REQUESTS = 20;
/** How often the owner hears about the requests the cap dropped. */
const OVERFLOW_SUMMARY_INTERVAL_MS = 60 * 60_000;

const log = getLogger();

type ContactTextEvent = Extract<RemoteInboundEvent, { kind: 'text' }>;

/** The inputs one new-request admission needs: transport, owner, store, audit. */
export interface TelegramContactRequestsDeps {
  channel: RemoteChannel;
  auth: RemoteAuth;
  store: RemoteContactStore;
  audit?: RemoteAuditLog | undefined;
  signal: AbortSignal;
}

/** Admission of new contact requests, capped, audited and summarised. */
export class TelegramContactRequests {
  private droppedSinceSummary = 0;
  private lastSummaryAt: number | undefined;

  constructor(private readonly deps: TelegramContactRequestsDeps) {}

  async startRequest(event: ContactTextEvent): Promise<RemoteInboundDisposition> {
    const { channel, auth, store, signal } = this.deps;
    // The sender's own name travels with the request: the numeric id alone opens
    // no profile that hides itself, and the owner cannot decide who to approve
    // from it. Absent names stay absent; `createPending` mirrors what arrives.
    const result = await store.createPending(
      event.senderId,
      event.chatId,
      {
        firstName: event.senderFirstName,
        lastName: event.senderLastName,
        username: event.senderUsername,
      },
      MAX_OPEN_PENDING_REQUESTS,
    );
    if (result === 'capped') return this.recordOverflow(event);
    const action =
      result === 'created' ? 'contact_pending_registered' : 'contact_pending_duplicate';
    await this.recordAudit(event, action);
    await channel.send(
      event.chatId,
      result === 'contact'
        ? contactGroupRequiredText()
        : 'Forge: your request was sent to the owner for review.',
      { signal },
    );
    if (result === 'created') {
      const ownerId = await auth.getOwner('telegram');
      if (ownerId) {
        await this.notifyOwner(
          ownerId,
          'Forge: a new contact request is waiting. Use /contacts pending.',
        );
      }
    }
    return { kind: 'handled' };
  }

  /**
   * A request the cap refused. The sender is told through the rejection reason,
   * which the acknowledgement layer sends once; the owner hears a tally, at most
   * hourly, so a flood of strangers cannot fill their chat.
   */
  private async recordOverflow(event: ContactTextEvent): Promise<RemoteInboundDisposition> {
    await this.recordAudit(event, 'contact_pending_dropped');
    this.droppedSinceSummary += 1;
    const now = Date.now();
    if (
      this.lastSummaryAt !== undefined &&
      now - this.lastSummaryAt < OVERFLOW_SUMMARY_INTERVAL_MS
    ) {
      return this.capped();
    }
    const ownerId = await this.deps.auth.getOwner('telegram');
    // No owner to tell yet: the tally stays for the next attempt, so nothing is
    // lost and no notice goes to nobody.
    if (!ownerId) return this.capped();
    this.lastSummaryAt = now;
    const count = this.droppedSinceSummary;
    this.droppedSinceSummary = 0;
    await this.deps.channel
      .send(ownerId, contactRequestOverflowText(count, MAX_OPEN_PENDING_REQUESTS), {
        signal: this.deps.signal,
      })
      .catch((error: unknown) => {
        log.warn(`[remote] the contact overflow summary failed: ${describeError(error)}`);
      });
    return this.capped();
  }

  private capped(): RemoteInboundDisposition {
    return {
      kind: 'rejected',
      reason: contactRequestCapText(MAX_OPEN_PENDING_REQUESTS),
    };
  }

  private async recordAudit(event: RemoteInboundEvent, action: string): Promise<void> {
    await this.deps.audit?.record(event, action).catch((error: unknown) => {
      logLostAuditRecord(action, error);
    });
  }

  private notifyOwner(ownerId: string, text: string): Promise<void> {
    return this.deps.channel
      .send(ownerId, text, { signal: this.deps.signal })
      .then(() => undefined);
  }
}
