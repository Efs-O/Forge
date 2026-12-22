/**
 * Volatile, conversation-scoped messages waiting for the next tool-round gap.
 * The sidebar and remote transports share this owner; neither surface keeps a
 * second copy of a tell that could be delivered out of order.
 */

import { z } from 'zod';
import type { ChatMessage } from '../llm/types';

export interface MidTurnTell {
  ownerAuthored?: boolean;
  id: string;
  text: string;
  createdAt?: number;
  internal?: boolean;
  /** Who delivered the tell; unmarked tells were typed by this chat's user. */
  origin?: MidTurnTellOrigin;
  /** The user pressed "Send now": it needs a turn of its own, never a tool-round gap. */
  sendNow?: boolean;
}

/**
 * Who delivered a prompt that this chat did not type. The schema is the type's
 * only home: `slimPersist` validates the copy it writes for the transcript
 * against this, so a variant added here cannot land in a chat that reloads as
 * an unparseable session.
 */
export const midTurnTellOriginSchema = z.union([
  z.object({ kind: z.literal('chat') }).strict(),
  z.object({ kind: z.literal('worker-wake'), workerId: z.string().min(1) }).strict(),
  // The chat's own background job finished, and its exit notice started (or
  // queued) this turn. Carried to the stored user message, so the agent-bus
  // reply lifecycle can tell a wake from an owner's message without matching
  // the notice's text — see `BUS_REPLY_AFTER_BACKGROUND_WAKE_PLAN.md` decision 4.
  z.object({ kind: z.literal('background-exit'), jobId: z.string().min(1) }).strict(),
]);
export type MidTurnTellOrigin = z.infer<typeof midTurnTellOriginSchema>;

/**
 * What a drain at a tool-round gap returns: the messages to inject into the
 * transcript, plus an optional settle step that runs only after they have been
 * pushed and persisted. The remote transport settles the claimed request here
 * so the record is finished once the session is durable; the sidebar tells
 * carry no settle.
 */
export interface MidTurnDrainResult {
  messages: ChatMessage[];
  settle?: () => Promise<void>;
}

export class MidTurnInbox {
  private readonly pending = new Map<string, MidTurnTell[]>();
  private readonly listeners = new Map<string, Set<() => void>>();

  onAdded(conversationId: string, callback: () => void): () => void {
    const callbacks = this.listeners.get(conversationId) ?? new Set<() => void>();
    callbacks.add(callback);
    this.listeners.set(conversationId, callbacks);
    if ((this.pending.get(conversationId)?.length ?? 0) > 0) callback();
    return () => {
      callbacks.delete(callback);
      if (callbacks.size === 0) this.listeners.delete(conversationId);
    };
  }

  add(conversationId: string, tell: MidTurnTell): void {
    const stamped = { ...tell, createdAt: tell.createdAt ?? Date.now() };
    const current = this.pending.get(conversationId);
    const workerId = stamped.origin?.kind === 'worker-wake' ? stamped.origin.workerId : undefined;
    const existingWake = workerId
      ? current?.find(
          (candidate) =>
            candidate.origin?.kind === 'worker-wake' && candidate.origin.workerId === workerId,
        )
      : undefined;
    if (existingWake) {
      existingWake.text = stamped.text;
      existingWake.createdAt = stamped.createdAt;
    } else if (current) current.push(stamped);
    else this.pending.set(conversationId, [stamped]);
    for (const listener of this.listeners.get(conversationId) ?? []) listener();
  }

  /**
   * The tells for the running turn's next tool-round gap. Nothing while a
   * send-now tell is held: read a moment before its interrupt lands, it would
   * sit in the transcript with no turn left to answer it. Tells queued with it
   * wait too, so they keep their order.
   */
  drain(conversationId: string): MidTurnTell[] {
    if (this.pending.get(conversationId)?.some((tell) => tell.sendNow)) return [];
    return this.take(conversationId);
  }

  drainResult(conversationId: string): MidTurnDrainResult {
    return {
      messages: this.drain(conversationId).map((tell) => ({
        role: 'user',
        content: tell.text,
        ...(tell.createdAt !== undefined ? { createdAt: tell.createdAt } : {}),
        midTurn: true,
        ...(tell.internal ? { internal: true } : {}),
        // The marker travels with the stored message, exactly as it does on a
        // turn prompt: a notice read mid-turn stays recognisable as a
        // background-exit wake to the reply lifecycle (decision 4).
        ...(tell.origin ? { origin: tell.origin } : {}),
      })),
    };
  }

  /** True while a background-exit notice is still queued for this chat
   *  (recovery-reply routing, rule 3): the notice has not reached a turn yet,
   *  so a kept recovery route must survive the turn that just judged it. */
  hasPendingBackgroundExit(conversationId: string): boolean {
    return (
      this.pending.get(conversationId)?.some((tell) => tell.origin?.kind === 'background-exit') ??
      false
    );
  }

  /** Holds one tell for the turn after an interrupt; false once a drain has already taken it. */
  markSendNow(conversationId: string, id: string): boolean {
    const tell = this.pending.get(conversationId)?.find((candidate) => candidate.id === id);
    if (!tell) return false;
    tell.sendNow = true;
    return true;
  }

  /** Withdraws one tell the user cancelled; false once a drain has already taken it. */
  remove(conversationId: string, id: string): boolean {
    const tells = this.pending.get(conversationId);
    const index = tells?.findIndex((tell) => tell.id === id) ?? -1;
    if (!tells || index < 0) return false;
    tells.splice(index, 1);
    if (tells.length === 0) this.pending.delete(conversationId);
    return true;
  }

  takeUndelivered(conversationId: string): MidTurnTell[] {
    return this.take(conversationId);
  }

  private take(conversationId: string): MidTurnTell[] {
    const tells = this.pending.get(conversationId);
    if (!tells) return [];
    this.pending.delete(conversationId);
    return tells.map((tell) => ({ ...tell }));
  }
}
