import type * as http from 'http';
import type { BusPaths } from '../agentMesh/bus/agentBus';
import type { WaitingVerdict } from '../agentMesh/state/verdictArtifact';
import {
  acknowledgeVerdict,
  readVerdictArtifact,
  VerdictRowRestoreError,
} from '../agentMesh/state/verdictArtifact';
import { sendJson } from './controlHttp';
import { agentSenderSchema } from '../agentMesh/links/chatAgentLinks';
import { BUS_SENDER_NAME } from './agentSenderParsing';
import {
  appendWaitingVerdictTrailer,
  noticesForSender,
  sendJsonWithWaitingVerdicts,
} from './agentWaitingVerdicts';
import { errorCode } from '../util/errorCode';

export interface VerdictRouteDeps {
  paths: () => BusPaths;
  validateFrom?: (
    from: string,
  ) =>
    | { ok: true }
    | { ok: false; error: string }
    | Promise<{ ok: true } | { ok: false; error: string }>;
  /** The other answers still waiting for this session, announced alongside the
   *  one it came to read or acknowledge. */
  waitingVerdicts?: (senderSessionId: string) => WaitingVerdict[];
}

export function sessionIdentity(
  kind: string | undefined,
  sessionId: string | undefined,
  from: string,
): { sessionId?: string; error?: string } {
  if (kind === undefined && sessionId === undefined) return {};
  if (kind === undefined || sessionId === undefined)
    return { error: 'kind and sessionId are both required' };
  const parsed = agentSenderSchema.safeParse({ kind, sessionId });
  if (!parsed.success) return { error: 'invalid kind-specific session identity' };
  if (parsed.data.kind !== from) return { error: 'sender kind must match from' };
  return { sessionId: parsed.data.sessionId };
}

export async function allowed(
  from: string,
  deps: VerdictRouteDeps,
  senderSessionId?: string,
): Promise<string | undefined> {
  if (!BUS_SENDER_NAME.test(from)) return 'invalid sender';
  if (senderSessionId !== undefined) return undefined;
  const sender = await deps.validateFrom?.(from);
  return sender && !sender.ok ? sender.error : undefined;
}

/** Both verdict routes answer 404 with this once the authorization row exists
 *  but the artifact does not. Past that row the file leaves `verdicts/` two
 *  ways: `acknowledgeVerdict` deleted it and wrote no row of its own, or the
 *  maintenance sweep pruned an answer nobody read past 24 h
 *  (`verdictArtifact.ts` `pruneStaleVerdicts`). Either way it is not coming
 *  back, and the exchange itself still reads `completed`, so the caller needs
 *  the reason, not a refusal that reads like it named the wrong sender. */
const VERDICT_ARTIFACT_GONE =
  'verdict is gone for this sender and exchange: it was already acknowledged, or it expired unread after 24 h';

/** True when authorization passed and only the file was missing. */
function isMissingArtifact(error: unknown): boolean {
  return errorCode(error) === 'ENOENT';
}

export async function handleVerdictRead(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  deps: VerdictRouteDeps,
): Promise<void> {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'GET only' });
  const from = (url.searchParams.get('from') ?? '').trim();
  const id = (url.searchParams.get('id') ?? '').trim();
  const identity = sessionIdentity(
    url.searchParams.get('kind') ?? undefined,
    url.searchParams.get('sessionId') ?? undefined,
    from,
  );
  const error = identity.error ?? (await allowed(from, deps, identity.sessionId));
  if (error) return sendJson(res, 400, { error });
  try {
    const body = readVerdictArtifact(deps.paths(), id, from, identity.sessionId);
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
    // Reading does not consume the answer, so the answer it came for is still
    // waiting: the trailer lines list every one of them, and the session sees
    // the whole set rather than learning about the next one another call later.
    // Lines, not the `waiting_verdicts` field: this body is the verdict's own
    // markdown, and wrapping it in JSON to carry a field would change what
    // `read-verdict` answers for every caller.
    res.end(
      appendWaitingVerdictTrailer(body, noticesForSender(deps.waitingVerdicts, identity.sessionId)),
    );
    return;
  } catch (error) {
    if (isMissingArtifact(error)) return sendJson(res, 404, { error: VERDICT_ARTIFACT_GONE });
    return sendJson(res, 404, { error: 'verdict unavailable for this sender and exchange' });
  }
}

export async function handleVerdictAck(
  res: http.ServerResponse,
  url: URL,
  fields: Readonly<Record<string, unknown>>,
  deps: VerdictRouteDeps,
): Promise<void> {
  if (
    url.searchParams.size > 0 ||
    Object.keys(fields).some((key) => !['from', 'id', 'kind', 'sessionId'].includes(key))
  ) {
    return sendJson(res, 400, { error: 'ack-verdict accepts only from and id in the body' });
  }
  const from = typeof fields['from'] === 'string' ? fields['from'].trim() : '';
  const id = typeof fields['id'] === 'string' ? fields['id'].trim() : '';
  const identity = sessionIdentity(
    typeof fields['kind'] === 'string' ? fields['kind'] : undefined,
    typeof fields['sessionId'] === 'string' ? fields['sessionId'] : undefined,
    from,
  );
  const error = identity.error ?? (await allowed(from, deps, identity.sessionId));
  if (error) return sendJson(res, 400, { error });
  try {
    await acknowledgeVerdict(deps.paths(), id, from, identity.sessionId);
  } catch (error) {
    if (error instanceof VerdictRowRestoreError) {
      return sendJson(res, 500, { error: error.message });
    }
    if (isMissingArtifact(error)) return sendJson(res, 404, { error: VERDICT_ARTIFACT_GONE });
    return sendJson(res, 404, { error: 'verdict unavailable for this sender and exchange' });
  }
  // Asked after the acknowledgment, so the one it just acked is already off the
  // list and only the ones still waiting are announced.
  return sendJsonWithWaitingVerdicts(
    res,
    200,
    { acknowledged: true },
    noticesForSender(deps.waitingVerdicts, identity.sessionId),
  );
}
