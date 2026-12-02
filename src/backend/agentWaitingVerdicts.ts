import type { WaitingVerdict } from '../agentMesh/state/verdictArtifact';
import { sendJson } from './controlHttp';
import type { AgentRoutesDeps } from './agentRoutesDeps';

/**
 * Append waiting verdicts only to successful responses: JSON gets an optional
 * `waiting_verdicts` field; text gets `WAITING_VERDICT<TAB><exchangeId><TAB><chat>`
 * lines. Preserve empty JSON responses and all 4xx bodies; the client formats
 * the human sentence because it knows the sender name.
 */
export const WAITING_VERDICT_TRAILER = 'WAITING_VERDICT';

/** The JSON field, present only when the list is non-empty. */
export const WAITING_VERDICTS_FIELD = 'waiting_verdicts';

/** The trailer for these answers: `''` when there is none to announce, so a
 *  window with nothing waiting answers byte-identically to today. */
export function waitingVerdictTrailer(notices: readonly WaitingVerdict[]): string {
  if (notices.length === 0) return '';
  return `\n${notices
    .map((notice) => `${WAITING_VERDICT_TRAILER}\t${notice.exchangeId}\t${notice.chatLabel}`)
    .join('\n')}`;
}

/** Text body plus the trailer — what `sendText` then terminates with a newline. */
export function appendWaitingVerdictTrailer(
  body: string,
  notices: readonly WaitingVerdict[],
): string {
  return `${body}${waitingVerdictTrailer(notices)}`;
}

/** One waiting answer as it travels in the JSON field: the two things the
 *  client needs to print its sentence — which exchange to read, and which chat
 *  it came from. Key order is the order `forge.sh` scans for, so a change here
 *  is a change there (`WaitingVerdicts.test.ts` pins both). */
export interface WaitingVerdictNotice {
  exchangeId: string;
  chat: string;
}

/** The field's value, in the order the answers were found (oldest first). */
export function waitingVerdictNotices(notices: readonly WaitingVerdict[]): WaitingVerdictNotice[] {
  return notices.map((notice) => ({ exchangeId: notice.exchangeId, chat: notice.chatLabel }));
}

/** A body `sendJson` can grow a field on: an object, not an array or a scalar. */
function isJsonObject(body: unknown): body is Record<string, unknown> {
  return typeof body === 'object' && body !== null && !Array.isArray(body);
}

/**
 * JSON body plus the waiting list as one field. With nothing waiting this is
 * `sendJson` itself, so the bytes of a clean response do not change. A body
 * that is not an object gets no field rather than a reshaped body: the route
 * that answers that way is not this helper's to redesign.
 */
export function sendJsonWithWaitingVerdicts(
  res: Parameters<typeof sendJson>[0],
  status: number,
  body: unknown,
  notices: readonly WaitingVerdict[],
): void {
  if (notices.length === 0 || !isJsonObject(body)) return sendJson(res, status, body);
  sendJson(res, status, {
    ...body,
    [WAITING_VERDICTS_FIELD]: waitingVerdictNotices(notices),
  });
}

/**
 * The answers to announce for this request's sender, and the one rule that
 * decides it: no session identity, nothing to announce. A bare `from` name is
 * not an identity — three Claude sessions can share one name, and telling the
 * wrong one about an answer it cannot read is worse than silence.
 */
export function noticesForSender(
  waitingVerdicts: AgentRoutesDeps['waitingVerdicts'],
  senderSessionId: string | undefined,
): WaitingVerdict[] {
  if (!waitingVerdicts || senderSessionId === undefined) return [];
  return waitingVerdicts(senderSessionId);
}
