import type * as http from 'http';
import { MAX_INBOUND_CHARS } from '../agentMesh/bus/busContent';
import { agentKindSchema, type AgentSender } from '../agentMesh/links/chatAgentLinks';
import { parseOriginConversation } from './agentMessageOptions';
import { AgentRouteHttpError as HttpError, requireText } from './agentRouteFields';
import type { AgentRoutesDeps } from './agentRoutesDeps';
import { noticesForSender, sendJsonWithWaitingVerdicts } from './agentWaitingVerdicts';

const SESSION_ID_RE = /^[A-Za-z0-9._-]+$/u;

export type DirectSendRouteDeps = Pick<AgentRoutesDeps, 'directAgent' | 'waitingVerdicts'>;

/** Handle a `POST /agent/message` carrying `to_session`.
 *  Refuses any invalid combination with a 400 naming the right form. */
export async function handleDirectSendRoute(
  res: http.ServerResponse,
  options: {
    to: string;
    toSession: unknown;
    declaredSender: AgentSender | undefined;
    isSteer: boolean;
    fields: Record<string, unknown>;
    deps: DirectSendRouteDeps;
  },
): Promise<void> {
  const { to, toSession, declaredSender, isSteer, fields, deps } = options;
  if (typeof toSession !== 'string' || !SESSION_ID_RE.test(toSession.trim())) {
    throw new HttpError(
      400,
      'to_session must be a session id ([A-Za-z0-9._-]+). Use: forge.sh send <me> <agent>:<sessionId>',
    );
  }
  const sessionId = toSession.trim();
  const parsedAgent = agentKindSchema.safeParse(to.toLowerCase());
  if (!parsedAgent.success) {
    throw new HttpError(
      400,
      'to_session requires an agent recipient (claude, codex, copilot or antigravity). Use: forge.sh send <me> <agent>:<sessionId>',
    );
  }
  const targetAgent = parsedAgent.data;
  if (!declaredSender) {
    throw new HttpError(
      400,
      'to_session requires a declared sender session (kind and sessionId). Use: forge.sh send <me> <agent>:<sessionId>',
    );
  }
  if (isSteer) {
    throw new HttpError(
      400,
      `Cannot steer ${targetAgent}:${sessionId}; send it as a new message instead: forge.sh send ${declaredSender.kind} ${targetAgent}:${sessionId}`,
    );
  }
  if (fields['conversation_id'] !== undefined || fields['to_running'] !== undefined) {
    throw new HttpError(400, 'Forge chat targeting requires to=forge without to_session.');
  }
  if (declaredSender.kind === targetAgent && declaredSender.sessionId === sessionId) {
    throw new HttpError(
      400,
      `Cannot send a message to your own session (${targetAgent}:${sessionId}); choose another session with forge.sh sessions ${declaredSender.kind}.`,
    );
  }
  if (!deps.directAgent) {
    throw new HttpError(400, `direct session delivery is not available for "${targetAgent}"`);
  }
  const text = requireText(fields, MAX_INBOUND_CHARS);
  const originConversation = parseOriginConversation(fields);
  const result = await deps.directAgent(declaredSender, { agent: targetAgent, sessionId }, text, {
    ...(originConversation ? { originConversation } : {}),
    ...(fields['collect'] === true ? { collect: true } : {}),
  });
  if (!result.ok) throw new HttpError(400, result.error);
  return sendJsonWithWaitingVerdicts(
    res,
    202,
    {
      relayed: true,
      exchangeId: result.exchangeId,
      delivered_to: result.deliveredTo,
      message:
        `Sent as exchange ${result.exchangeId} to ${result.deliveredTo}. ` +
        'Use `read-verdict` for the full response if it is not delivered live.',
      ...(result.note ? { note: result.note } : {}),
    },
    noticesForSender(deps.waitingVerdicts, declaredSender.sessionId),
  );
}
