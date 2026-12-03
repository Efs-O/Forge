import * as fs from 'fs';
import type * as http from 'http';
import * as path from 'path';
import { readEvents, EXCHANGES_LOG_NAME } from '../agentMesh/state/exchangeLog';
import { TERMINAL_STATES } from '../agentMesh/state/deliveryState';
import { verdictArtifactPath, verdictEventId } from '../agentMesh/state/verdictArtifact';
import type { BusPaths } from '../agentMesh/bus/agentBus';
import { sendJson } from './controlHttp';
import { allowed, sessionIdentity } from './agentVerdictRoute';

export type ExchangeReadState = 'running' | 'completed' | 'failed';
export function mapExchangeState(
  state: string | undefined,
  hasVerdict: boolean,
  detail?: string,
): ExchangeReadState {
  if (!state) return 'running';
  if (!TERMINAL_STATES.has(state as never))
    throw new Error(`unmapped terminal exchange state: ${state}`);
  if (state === 'completed' && hasVerdict && !detail?.startsWith('turn failed ('))
    return 'completed';
  if (state === 'recovered' && hasVerdict) return 'completed';
  return 'failed';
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
  )
    return sendJson(res, 404, { error: 'exchange unavailable for this sender' });
  const state = [...events].reverse().find((event) => TERMINAL_STATES.has(event.state))?.state;
  const hasVerdict =
    events.some((event) => event.eventId === eventId) && fs.existsSync(artifactPath);
  const detail = state
    ? [...events].reverse().find((event) => event.state === state)?.detail
    : undefined;
  const result = mapExchangeState(state, hasVerdict, detail);
  return sendJson(res, 200, {
    state: result,
    ...(result === 'failed' ? { failureState: state, hasVerdict } : {}),
    ...(state && result === 'failed' ? { detail: detail ?? state } : {}),
  });
}
