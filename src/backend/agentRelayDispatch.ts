import { agentKindSchema, type AgentSender } from '../agentMesh/links/chatAgentLinks';
import { AgentRouteHttpError } from './agentRouteFields';
import type { AgentRelayResult, AgentRoutesDeps } from './agentRoutesDeps';

/** The kinds a `to` can name that Forge has a session link for. */
const AGENT_TARGETS: readonly string[] = agentKindSchema.options;

/**
 * Route non-Forge targets through the sender's verified session links; refuse
 * bare names without a session rather than guessing a destination. Steering
 * requires the verified sender because its session id identifies the chat;
 * Forge itself is handled before this dispatcher.
 */
export async function dispatchAgentRelay(input: {
  sender?: AgentSender;
  from: string;
  to: string;
  text: string;
  isSteer: boolean;
  originConversation?: string;
  collect?: boolean;
  deps: Pick<AgentRoutesDeps, 'relay' | 'steer' | 'relayAgent'>;
}): Promise<AgentRelayResult> {
  const unavailable = new AgentRouteHttpError(
    400,
    `no relay available to deliver to "${input.to}"`,
  );
  const agentTarget = AGENT_TARGETS.includes(input.to);
  if (input.isSteer) {
    if (!agentTarget || !input.sender || !input.deps.steer) throw unavailable;
    return input.deps.steer(input.sender, input.to, input.text);
  }
  if (agentTarget && input.sender) {
    if (!input.deps.relayAgent) throw unavailable;
    return input.deps.relayAgent(
      input.sender,
      input.to,
      input.text,
      input.originConversation,
      ...(input.collect ? [true] : []),
    );
  }
  if (!input.deps.relay) throw unavailable;
  return input.deps.relay(input.from, input.to, input.text, input.originConversation);
}
