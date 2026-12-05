import type { BridgeMarker } from './agentBridgeRuntime';
import type { BridgeSource } from './agentBridgeStore';
import type { AgentSender } from '../links/chatAgentLinks';

/** One extension host/window. Registration alone performs no peer operation. */
export interface BridgeSurface {
  enabled(): boolean;
  marker(conversationId: string): BridgeMarker | undefined;
  inherit(parentId: string, childId: string): void;
  sourceForChat(conversationId: string): BridgeSource;
  sourceForCli(sender: AgentSender): BridgeSource;
  targets(
    conversationId: string,
    machine?: 'desktop' | 'laptop',
    signal?: AbortSignal,
  ): Promise<string>;
  ask(
    conversationId: string,
    request: {
      machine?: 'desktop' | 'laptop';
      agent: 'forge' | 'codex';
      targetId: string;
      message: string;
    },
    signal?: AbortSignal,
  ): Promise<string>;
  acknowledge(conversationId: string, exchangeId: string): Promise<void>;
  local(
    route: string,
    input: unknown,
    sender: AgentSender | undefined,
    signal?: AbortSignal,
  ): Promise<unknown>;
  assertOwnerAction(sender: AgentSender | undefined, action: string): void;
}
// composition-root locator: `activateAgentBridge` registers the surface after the
// tools, the sidebar and the agent bus are wired, so all seven readers need a
// getter; reaching them adds a field down three hops apiece (`agentRouteDeps`,
// `sidebarWiring` → `ToolDispatch`, `registerAllTools`) through layers that
// otherwise never see a bridge. This registry also owns the one-surface-per-window
// check below, which a holder would have to re-implement in the activation code.
let active: BridgeSurface | undefined;
export function registerBridgeSurface(surface: BridgeSurface): { dispose(): void } {
  if (active) throw new Error('This window already has an agent bridge surface.');
  active = surface;
  return {
    dispose: () => {
      if (active === surface) active = undefined;
    },
  };
}
export function bridgeSurface(): BridgeSurface | undefined {
  return active;
}

/** Defence at actual native dispatch, even when a hidden tool is called blind. */
export function bridgeToolRefusal(
  conversationId: string | undefined,
  name: string,
  args: Record<string, unknown>,
): string | undefined {
  if (!conversationId || !active?.marker(conversationId)) return undefined;
  if (['notify_user', 'send_file', 'notify', 'remote_ask', 'remote_notify'].includes(name))
    return 'Bridged work cannot notify the owner or address owner sessions. Return the result through the bridge verdict.';
  if (name === 'message_chat' && args['action'] !== 'new' && args['action'] !== 'new_chat')
    return 'Bridged work cannot address unrelated local chats. Use ask_agent with an explicitly discovered bridge target, or return the result.';
  if (name === 'message_chat' && args['window'] !== undefined)
    return 'Bridged work must use ask_agent for paired-machine tasks; unmarked cross-window chat creation is unavailable.';
  if (name === 'delegate_task')
    return 'Bridged delegation must use a policy-approved new Codex task through ask_agent; owner sessions are unavailable.';
  if (name === 'manage_jobs' && !['list', 'get'].includes(String(args['action'])))
    return 'Bridged work cannot create or mutate jobs. Return the result through the bridge verdict; readonly job list/get remain available.';
  return undefined;
}
