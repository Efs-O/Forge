import * as fs from 'fs';
import type * as http from 'http';
import * as path from 'path';
import { readEvents, EXCHANGES_LOG_NAME } from '../agentMesh/state/exchangeLog';
import { TERMINAL_STATES } from '../agentMesh/state/deliveryState';
import {
  hasRecordedOrRetainedVerdict,
  verdictArtifactPath,
  verdictEventId,
} from '../agentMesh/state/verdictArtifact';
import type { BusPaths } from '../agentMesh/bus/agentBus';
import { sendJson } from './controlHttp';
import { allowed, sessionIdentity } from './agentVerdictRoute';

export type ExchangeReadState = 'running' | 'completed' | 'failed';
/** `state` here is any string read from the exchange log, so the terminal set is
 *  widened from the delivery-state union to compare against it: a state the log
 *  holds that the union does not know is the defect this function raises for. */
const knownTerminalStates: ReadonlySet<string> = TERMINAL_STATES;
/**
 * `verdictRetained` is normally the exchange log's `verdict-<id>` row: proof
 * an answer was written for this exchange. Past that row the artifact leaves
 * `verdicts/` two ways: the recipient acknowledged it (which writes no row of
 * its own), or the maintenance sweep pruned it unread after 24 h
 * (`verdictArtifact.ts` `pruneStaleVerdicts`). Neither is a failed exchange,
 * and the same rule is what `waitingVerdictsForSession` and
 * `agentReplyBatch.ts` `isAuthorized` read. Calling a row without a file a
 * failure told an agent that an exchange which succeeded had failed.
 *
 * When both writes of the `verdict-<id>` row fail on a `relay` or `direct`
 * exchange with no terminal row, `hasRecordedOrRetainedVerdict` also accepts
 * the retained file on disk as completion.
 */
export function mapExchangeState(
  state: string | undefined,
  verdictRetained: boolean,
  detail?: string,
): ExchangeReadState {
  if (!state) return 'running';
  if (!knownTerminalStates.has(state))
    throw new Error(`unmapped terminal exchange state: ${state}`);
  if (state === 'completed' && verdictRetained && !detail?.startsWith('turn failed ('))
    return 'completed';
  if (state === 'recovered' && verdictRetained) return 'completed';
  return 'failed';
}

function buildExchangeStatusPayload(
  root: string,
  exchangeId: string,
  events: ReturnType<typeof readEvents>,
  eventId: string,
  artifactPath: string,
): Record<string, unknown> {
  const reversed = [...events].reverse();
  const state = reversed.find((event) => TERMINAL_STATES.has(event.state))?.state;
  const verdictRowExists = events.some((event) => event.eventId === eventId);
  const verdictAvailable = hasRecordedOrRetainedVerdict(root, exchangeId, events);
  const verdictReadable = verdictAvailable && fs.existsSync(artifactPath);
  const detail = state ? reversed.find((event) => event.state === state)?.detail : undefined;
  const result =
    !state && verdictAvailable ? 'completed' : mapExchangeState(state, verdictRowExists, detail);
  return {
    state: result,
    ...(result === 'failed' ? { failureState: state } : {}),
    // Whether the full text can still be fetched. A row that still stands with
    // no readable file means the answer is no longer retained — acknowledged,
    // or pruned unread past 24 h — and `verdictGone` says that without naming
    // a cause, so a caller stops reading a file that is gone.
    hasVerdict: verdictReadable,
    ...(verdictRowExists && !verdictReadable ? { verdictGone: true } : {}),
    ...(state && result === 'failed' ? { detail: detail ?? state } : {}),
  };
}

export async function handleAgentExchange(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  paths: BusPaths,
): Promise<void> {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'GET only' });
  const id = (url.searchParams.get('id') ?? '').trim();
  const from = (url.searchParams.get('from') ?? '').trim();
  const kind = url.searchParams.get('kind') ?? undefined;
  const sessionId = url.searchParams.get('sessionId') ?? undefined;
  const identity = sessionIdentity(kind, sessionId, from);
  const senderError =
    identity.error ?? (await allowed(from, { paths: () => paths }, identity.sessionId));
  if (senderError) return sendJson(res, 400, { error: senderError });
  let eventId: string;
  let artifactPath: string;
  try {
    eventId = verdictEventId(id);
    artifactPath = verdictArtifactPath(paths.root, id);
  } catch {
    return sendJson(res, 404, { error: 'exchange unavailable for this sender' });
  }
  const events = readEvents(path.join(paths.root, EXCHANGES_LOG_NAME)).filter(
    (event) => event.exchangeId === id,
  );
  const first = events[0];
  if (
    !first ||
    first.from.toLowerCase() !== from.toLowerCase() ||
    first.senderSessionId !== identity.sessionId
  ) {
    return sendJson(res, 404, { error: 'exchange unavailable for this sender' });
  }
  return sendJson(
    res,
    200,
    buildExchangeStatusPayload(paths.root, id, events, eventId, artifactPath),
  );
}
