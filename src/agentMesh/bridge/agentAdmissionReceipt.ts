import { z } from 'zod';

/**
 * One bounded question about a message another window accepted: did the turn
 * actually start there, and if not, why not?
 *
 * A `202` from `POST /agent/message` proves only that the receiving window put
 * the prompt in its inbox. The incident this exists for (STRATAONE_FORGE_INCIDENT_FIX_PLAN
 * Phase 2) was a cross-window wake that answered `202`, the sender read "idle,
 * so a turn starts there", and a scheduled job paused on the strength of a turn
 * that never started: the receiving chat had picked Solo while Multi held the
 * GPUs, and it failed before inference 80 ms after the acceptance.
 *
 * So this module carries exactly one bounded fact — startup evidence, with a
 * deadline — and never pretends to more:
 * - `admitted` comes from the accurate `UserPromptOptions.onStarted` hook, which
 *   runs after the backend was acquired and the prompt committed. The inbox's
 *   own `onAgentTurnStarted` fires BEFORE `submit` and is not admission.
 * - `claimed` comes from the mid-turn claim, where a running turn took the
 *   message at a tool-round gap and no new turn starts at all.
 * - `refused` comes from a startup failure or a withdrawal that happened before
 *   any of that, with the receiving window's own reason.
 * - `pending` means only "this call stopped looking". The turn may still start,
 *   or fail, after the bound; nothing here can say which, and the sender must
 *   not claim either way.
 *
 * There is no queue, no callback endpoint and no durable store behind it: one
 * waiter per in-flight request, dropped when the wait ends.
 */

/** How long the receiving window holds its `202` waiting for startup evidence.
 *  Inside the sender's own 10-second peer deadline (`PEER_WRITE_LIMIT_MS`), so
 *  the answer always arrives before the sender gives up on the socket. */
export const ADMISSION_WAIT_MS = 8_000;

/** What the receiving window knows about startup, as it answers. */
export type AgentAdmissionReceipt =
  | { kind: 'admitted' }
  | { kind: 'claimed' }
  | { kind: 'refused'; error: string }
  /** Nothing had settled by the bound. Not a failure, and not a success. */
  | { kind: 'pending' };

/** The transient callback a message carries so the submission boundary can
 *  report its own startup. Internal only: it is never wire input and never
 *  serialized, and the inbox hands it to `submit` with the rest of the options. */
export type AdmissionSettle = (receipt: AgentAdmissionReceipt) => void;

/** One waiter: the settle side the inbox holds, and the wait side the route
 *  answers with. Settling twice is a no-op, so a late claim after a timeout
 *  cannot rewrite an answer that already went out. */
export interface AdmissionReceiptWaiter {
  /** Record startup evidence. Only the first call counts. */
  settle(receipt: AgentAdmissionReceipt): void;
  /** The receipt, or `{kind:'pending'}` when the bound passes with nothing. */
  waitFor(ms?: number): Promise<AgentAdmissionReceipt>;
  /** Give up without answering: the sender went away, or the window is closing.
   *  Accepted work is never cancelled here — this only stops the waiting. */
  close(): void;
}

class Waiter implements AdmissionReceiptWaiter {
  private settled: AgentAdmissionReceipt | undefined;
  private closed = false;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly listeners: ((receipt: AgentAdmissionReceipt) => void)[] = [];

  /** Bound on purpose: this is the callback that travels inside the message
   *  options, and a detached method reference would lose `this`. */
  readonly settle = (receipt: AgentAdmissionReceipt): void => {
    if (this.settled || this.closed) return;
    this.settled = receipt;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const listener of this.listeners.splice(0, this.listeners.length)) listener(receipt);
  };

  waitFor(ms: number = ADMISSION_WAIT_MS): Promise<AgentAdmissionReceipt> {
    if (this.settled) return Promise.resolve(this.settled);
    if (this.closed) return Promise.resolve({ kind: 'pending' });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        this.settle({ kind: 'pending' });
      }, ms);
      this.timers.add(timer);
      this.listeners.push((receipt) => {
        this.timers.delete(timer);
        clearTimeout(timer);
        resolve(receipt);
      });
    });
  }

  close(): void {
    if (this.settled) return;
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const listener of this.listeners.splice(0, this.listeners.length))
      listener({ kind: 'pending' });
  }
}

export function createAdmissionReceiptWaiter(): AdmissionReceiptWaiter {
  return new Waiter();
}

/**
 * A bus turn that ended without ever reaching the accurate startup hook never
 * admitted its prompt, so a sender waiting on this message gets the receiving
 * window's own reason now rather than `pending` at the bound. Every terminal
 * non-success counts, not just `failed`: a Stop that landed during backend
 * start, or an interrupt that pre-empted the turn before it committed, is a
 * turn that never started, and answering it `pending` would tell the sender a
 * late start is still possible when the window already knows it is not.
 *
 * A turn that ended AFTER admitting has already answered `admitted` once, and
 * this cannot rewrite it — the waiter keeps the first receipt.
 */
export function settleAdmissionFailure(
  settle: AdmissionSettle | undefined,
  end: { kind: string; error?: string },
): void {
  if (end.kind === 'failed') {
    settle?.({ kind: 'refused', error: end.error ?? 'the turn failed before it started' });
    return;
  }
  if (end.kind === 'cancelled' || end.kind === 'interrupted') {
    settle?.({
      kind: 'refused',
      error: end.error ?? `the turn was ${end.kind} before it started`,
    });
  }
}

/** What a peer window's `202` body proves, read strictly: a peer on another
 *  Forge build answers anything at all, and an answer this window cannot read
 *  is an uncertain send, not a free pass. */
export type PeerAcceptanceRead =
  /** The documented shape: the inbox id it accepted under, and the startup
   *  evidence beside it (`admission` absent means an older window). */
  | { ok: true; id: string; admission?: AgentAdmissionReceipt }
  /** Not the documented shape at all: the message may or may not be queued
   *  there, so nothing may be claimed and nothing may be refunded. */
  | { ok: false };

/** The two strings a peer may put in this window's tool result, bounded: an
 *  unbounded field from another build could swallow the answer it belongs to,
 *  and a blank one proves nothing. Both are trimmed, so `"  "` fails rather
 *  than reading as an id. */
const RECEIPT_ID_MAX_CHARS = 200;
const RECEIPT_ERROR_MAX_CHARS = 1_000;
const boundedText = (max: number): z.ZodType<string> => z.string().trim().min(1).max(max);

/** One of the four answers, each strict: a variant carries exactly its own
 *  fields, so `{kind:'admitted', error:'startup failed'}` is a contradiction
 *  about a turn this window cannot resolve, and an array or a bare string is
 *  not an answer at all. */
const AdmissionReceiptSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('admitted') }).strict(),
  z.object({ kind: z.literal('claimed') }).strict(),
  z.object({ kind: z.literal('refused'), error: boundedText(RECEIPT_ERROR_MAX_CHARS) }).strict(),
  z.object({ kind: z.literal('pending') }).strict(),
]);

/** The acceptance envelope a `202` carries: the inbox id it took the message
 *  under, and the fields this window reads beside it.
 *
 *  Unknown ENVELOPE fields are tolerated on purpose, unlike unknown receipt
 *  fields: a newer peer that adds one has still accepted the message, and
 *  calling that uncertain would forbid a resend the sender never needed and
 *  burn a counter on a shape this build simply predates. An absent `admission`
 *  is likewise not a defect — it is the documented older window. */
const AcceptanceEnvelopeSchema = z.object({
  id: boundedText(RECEIPT_ID_MAX_CHARS),
  admission: AdmissionReceiptSchema.optional(),
  conversationId: boundedText(200).optional(),
  title: boundedText(1_000).optional(),
  exchangeId: boundedText(200).optional(),
  receipt: boundedText(2_000).optional(),
});

/** Validate a peer's acceptance body before quoting any outcome from it. */
export function readPeerAcceptance(value: Record<string, unknown>): PeerAcceptanceRead {
  const parsed = AcceptanceEnvelopeSchema.safeParse(value);
  if (!parsed.success) return { ok: false };
  return parsed.data.admission === undefined
    ? { ok: true, id: parsed.data.id }
    : { ok: true, id: parsed.data.id, admission: parsed.data.admission };
}

/** The one sentence a peer send answers with, chosen by the receipt — and by
 *  its absence, which is the same sentence a timeout gets: an older window
 *  saying `202` proves it took the message, and says nothing about a turn. */
export function admissionStatusSentence(receipt: AgentAdmissionReceipt | undefined): string {
  switch (receipt?.kind) {
    case 'admitted':
      return 'The target accepted the prompt and started its turn.';
    case 'claimed':
      return 'The running target claimed the message.';
    case 'refused':
      return `Target startup failed: ${receipt.error}. The message was accepted; do not resend automatically.`;
    default:
      return 'Target startup is not confirmed yet. Do not resend automatically; check with list or view.';
  }
}
