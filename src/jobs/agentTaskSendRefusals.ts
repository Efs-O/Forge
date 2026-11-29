/**
 * Chat sends that a job's own turn was refused, remembered so the run cannot
 * report `ok` while one of its deliveries failed.
 *
 * The job runner sees only the turn's final text (`outcomeOf` in
 * `agentTaskReport.ts` parses a `RESULT:` line the model wrote), so a
 * `message_chat` refusal that the model glossed over would be persisted as a
 * success. Recording the refusal at the moment the tool sees it, keyed by the
 * SENDING conversation, lets the runner downgrade the outcome no matter what
 * the final line says — which is the deterministic half of
 * `docs/reports/TOOL_ERROR_INVESTIGATION_2026-11-29.md` §21.1 item 1.
 *
 * Only job turns are recorded: an attended chat that fails to send is its own
 * agent's problem, and recording it here would grow a map nothing reads.
 *
 * Entries are kept until the run takes them, with no age limit: a job turn can
 * run for hours, and dropping a refusal at a fixed age would re-introduce the
 * silent `ok` this exists to prevent. The map is bounded by conversation
 * instead, so a conversation that never runs again cannot leak.
 */

import { unattendedConversations } from '../sidebar/unattendedConversations';
import type { AgentTaskOutcome } from './agentTaskReport';

export interface UnresolvedSendRefusal {
  /** The chat that did not accept the message, as the sender saw its name. */
  readonly recipient: string;
  /** Its conversation id, so the report names the chat and not a similar title. */
  readonly recipientId: string;
  /** The recipient's own refusal text. */
  readonly error: string;
}

/** Bound per conversation: a turn that keeps failing to send cannot grow one entry's list. */
const MAX_PER_CONVERSATION = 8;
/** Bound the map itself; the oldest conversation's unread refusals go first. */
const MAX_CONVERSATIONS = 32;

const byConversation = new Map<string, UnresolvedSendRefusal[]>();

/** Record a refused send from `conversationId`, when that conversation is a
 *  marked job run. Silent otherwise, and never throws. */
export function recordSendRefusalForJobTurn(params: {
  conversationId: string;
  recipient: string;
  recipientId: string;
  error: string;
}): void {
  if (!unattendedConversations.jobMeta(params.conversationId)) return;
  const kept = (byConversation.get(params.conversationId) ?? []).slice(-MAX_PER_CONVERSATION + 1);
  kept.push({
    recipient: params.recipient,
    recipientId: params.recipientId,
    error: params.error,
  });
  byConversation.set(params.conversationId, kept);
  evictOverflow();
}

/** Trim the map back to its bound. A conversation still marked unattended is a
 *  run that has not taken its refusals yet, so it goes last: evicting one would
 *  re-open the silent `ok` this module exists to close. */
function evictOverflow(): void {
  if (byConversation.size <= MAX_CONVERSATIONS) return;
  for (const id of [...byConversation.keys()]) {
    if (byConversation.size <= MAX_CONVERSATIONS) return;
    if (unattendedConversations.has(id)) continue;
    byConversation.delete(id);
  }
  // Still over: every conversation in the map is an active run. Drop the oldest
  // anyway rather than grow without bound — this bound exists for that case.
  while (byConversation.size > MAX_CONVERSATIONS) {
    const oldest = byConversation.keys().next().value;
    if (oldest === undefined) break;
    byConversation.delete(oldest);
  }
}

/** Take (and clear) this conversation's refusals. Clearing is what keeps a
 *  second run from inheriting the first one's failure. */
export function takeSendRefusals(conversationId: string): UnresolvedSendRefusal[] {
  const found = byConversation.get(conversationId) ?? [];
  byConversation.delete(conversationId);
  return found;
}

function nameRefusals(refusals: readonly UnresolvedSendRefusal[]): string {
  return refusals
    .map((refusal) => `${refusal.recipient} (${refusal.recipientId}): ${refusal.error}`)
    .join('; ');
}

/**
 * Fold recorded refusals into the outcome the `RESULT:` line produced. An
 * `ok`/`no_change`/`skipped` run becomes a failure naming the recipient and its
 * id; a run that already failed keeps its own cause and gains the refusals.
 */
export function applySendRefusals(
  outcome: AgentTaskOutcome,
  refusals: readonly UnresolvedSendRefusal[],
): AgentTaskOutcome {
  if (refusals.length === 0) return outcome;
  const named = nameRefusals(refusals);
  if (outcome.kind === 'failed' || outcome.kind === 'timeout') {
    return {
      ...outcome,
      sentence: `${outcome.sentence} (also ${refusals.length} refused chat send(s): ${named})`,
    };
  }
  return {
    ...outcome,
    kind: 'failed',
    sentence:
      `a chat send was refused during this run (${named}), ` +
      `so the run is reported failed although it said ${outcome.kind}`,
  };
}
