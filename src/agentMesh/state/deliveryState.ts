/** Delivery progresses through `created → accepted → observed → started → completed` or a terminal failure.
 * A transport exit may advance only to `accepted`; owned sessions report `started` and `completed`.
 * Pure transition logic; `exchangeLog.ts` owns persistence.
 */

import type { BusTurnEnd } from '../bus/agentInboxPrompt';

export type ExchangeState =
  | 'created'
  | 'accepted'
  | 'observed'
  | 'started'
  | 'completed'
  | 'rejected'
  | 'timeout'
  | 'stalled'
  | 'cancelled'
  | 'unknown'
  | 'crashed'
  | 'recovered'
  | 'context_lost';

/**
 * Terminal states (M8): the set the compaction policy is allowed to remove
 * whole exchanges of. `unknown` and `stalled` are deliberately NOT terminal —
 * a receipt can still resolve `unknown`, and a stalled turn can still finish —
 * so they stay exempt from compaction until they reach a true terminal state
 * (or a deadline turns them into `timeout`).
 */
export const TERMINAL_STATES: ReadonlySet<ExchangeState> = new Set<ExchangeState>([
  'completed',
  'rejected',
  'timeout',
  'cancelled',
  'crashed',
  'recovered',
  'context_lost',
]);

export function isTerminal(state: ExchangeState): boolean {
  return TERMINAL_STATES.has(state);
}

/**
 * The legal transitions. Anything not listed here is a protocol error and must
 * be rejected (the log will not record a transition it cannot prove). The
 * `started → completed` edge is the one an owned session reports for free;
 * `accepted → started` is the normal path (a queued message begins its turn).
 */
const TRANSITIONS: Readonly<Record<ExchangeState, readonly ExchangeState[]>> = {
  created: ['accepted', 'rejected', 'timeout'],
  accepted: ['observed', 'started', 'rejected', 'timeout', 'cancelled', 'unknown'],
  observed: ['started', 'timeout', 'cancelled', 'unknown'],
  started: ['completed', 'stalled', 'cancelled', 'crashed', 'timeout', 'unknown'],
  stalled: ['completed', 'timeout', 'crashed', 'cancelled'],
  unknown: ['completed', 'timeout', 'crashed', 'cancelled'],
  crashed: ['recovered', 'context_lost'],
  completed: [],
  rejected: [],
  timeout: [],
  cancelled: [],
  recovered: [],
  context_lost: [],
};

/** Is `to` a legal next state after `from`? */
export function canTransition(from: ExchangeState, to: ExchangeState): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

/** Derive state from ordered events, skipping duplicate ids; return undefined without events.
 * Terminal states are final: ignore late events so timeout cannot become success.
 */
export function deriveLatestState(
  events: ReadonlyArray<{ state: ExchangeState; eventId: string }>,
): ExchangeState | undefined {
  const seen = new Set<string>();
  let latest: ExchangeState | undefined;
  for (const e of events) {
    if (seen.has(e.eventId)) continue;
    seen.add(e.eventId);
    latest = e.state;
    if (isTerminal(e.state)) return e.state;
  }
  return latest;
}

/** The states that render as "queued" in the board UI — never "delivered". */
export function rendersAsQueued(state: ExchangeState): boolean {
  return state === 'created' || state === 'accepted' || state === 'observed';
}

/** The board state a turn's outcome records. Shared by the single-exchange
 *  path and the cohort batch so the two cannot report one outcome two ways.
 *
 *  Audit F8: this used to say `completed` whatever the turn actually did, so a
 *  turn the user stopped read back as finished work. `cancelled` is the state
 *  the delivery machine has for it, and it is a legal step from `accepted` and
 *  from `started`. A failed turn keeps `completed` because the machine has no
 *  `failed` state and `accepted -> crashed` is not a legal transition, so its
 *  detail is what tells the reader the truth. */
export function turnVerdictState(kind: BusTurnEnd['kind']): ExchangeState {
  return kind === 'completed' || kind === 'failed' ? 'completed' : 'cancelled';
}

/** The detail that tells a reader whether the answer actually reached its
 *  session, for the state `turnVerdictState` chose. */
export function turnVerdictDetail(end: BusTurnEnd, delivered: boolean): string {
  return end.kind === 'completed'
    ? delivered
      ? 'reply delivered to the live sender session'
      : 'sender was not live; answer retained for read-verdict'
    : end.kind === 'failed'
      ? `turn failed (${end.error ?? 'no error given'}); ${
          delivered ? 'delivered to the live sender session' : 'retained for read-verdict'
        }`
      : `turn ${end.kind} before answering; ${
          delivered ? 'notice delivered to the live sender session' : 'retained for read-verdict'
        }`;
}
