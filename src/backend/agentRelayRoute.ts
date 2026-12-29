import type * as http from 'http';
import { MAX_INBOUND_CHARS } from '../agentMesh/bus/busContent';
import { sendText } from './controlHttp';
import { AgentRouteHttpError as HttpError, requireText } from './agentRouteFields';
import { parseOriginConversation } from './agentMessageOptions';
import { parseOptionalAgentSender } from './agentSenderParsing';
import { noticesForSender, sendJsonWithWaitingVerdicts } from './agentWaitingVerdicts';
import { getLogger } from '../util/logger';
import { dispatchAgentRelay } from './agentRelayDispatch';
import { handleDirectSendRoute } from './agentDirectSendRoute';
import type { AgentRoutesDeps } from './agentRoutesDeps';

const log = getLogger();

/** Persists a Claude Code session id so the next reload can reopen it. */
export async function persistClaudeReopen(
  res: http.ServerResponse,
  rawClaudeSessionId: string,
  deps: AgentRoutesDeps,
): Promise<boolean> {
  try {
    if (!deps.rememberClaudeReopen) {
      throw new Error('rememberClaudeReopen is not wired');
    }
    await deps.rememberClaudeReopen(rawClaudeSessionId);
    return true;
  } catch (error) {
    log.error('[agentRoutes] Could not persist the pending Claude reopen request', error);
    sendText(res, 500, `Could not remember Claude Code session ${rawClaudeSessionId} for reload.`);
    return false;
  }
}

/** M6: an inbound message addressed to another agent (to != forge) is relayed by
 *  the host through the recipient's adapter, with zero Forge model turns. The
 *  model never decides whether to relay. A non-Forge `to` with no relay
 *  installed is rejected, not silently delivered to the Forge inbox (which
 *  would treat a message meant for another agent as a prompt for itself). */
export async function handleRelayRoute(
  res: http.ServerResponse,
  from: string,
  to: string,
  declaredSender: ReturnType<typeof parseOptionalAgentSender>,
  fields: Record<string, unknown>,
  deps: AgentRoutesDeps,
): Promise<void> {
  if (fields['conversation_id'] !== undefined || fields['to_running'] !== undefined) {
    throw new HttpError(400, 'Forge chat targeting requires to=forge');
  }
  const text = requireText(fields, MAX_INBOUND_CHARS);
  // F-06: a `priority=steer` message interrupts the recipient's active
  // turn and runs the steer next, instead of queuing behind it.
  const isSteer =
    (typeof fields['priority'] === 'string' ? fields['priority'] : '').trim().toLowerCase() ===
    'steer';
  if (fields['to_session'] !== undefined) {
    return await handleDirectSendRoute(res, {
      to,
      toSession: fields['to_session'],
      declaredSender,
      isSteer,
      fields,
      deps,
    });
  }
  if (isSteer && fields['origin_conversation'] !== undefined) {
    throw new HttpError(400, 'origin_conversation is only valid for relay sends');
  }
  const relayOrigin = isSteer ? undefined : parseOriginConversation(fields);
  const result = await dispatchAgentRelay({
    ...(declaredSender ? { sender: declaredSender } : {}),
    from,
    to,
    text,
    isSteer,
    ...(relayOrigin ? { originConversation: relayOrigin } : {}),
    ...(fields['collect'] === true ? { collect: true } : {}),
    deps,
  });
  if (!result.ok) throw new HttpError(400, result.error);
  return sendJsonWithWaitingVerdicts(
    res,
    202,
    {
      relayed: true,
      ...(result.exchangeId ? { exchangeId: result.exchangeId } : {}),
      ...(!isSteer
        ? {
            message:
              `Sent as exchange ${result.exchangeId}. The verdict wakes the sending Forge chat ` +
              'when it is open (when the send came from a Forge chat). Use `wait` and then ' +
              '`read-verdict` for the full response.',
          }
        : {}),
      ...(result.deliveredTo ? { delivered_to: result.deliveredTo } : {}),
      ...(result.note ? { note: result.note } : {}),
    },
    noticesForSender(deps.waitingVerdicts, declaredSender?.sessionId),
  );
}
