import type { ConversationPersisted, ConversationRuntime } from './sessionTypes';

/** Agent links, recovery routing and bridge custody share the session's atomic snapshot. */
export function readAgentState(p: ConversationPersisted) {
  return {
    ...(p.agentLinks !== undefined ? { agentLinks: { ...p.agentLinks } } : {}),
    ...(p.agentSessions !== undefined
      ? { agentSessions: p.agentSessions.map((entry) => ({ ...entry })) }
      : {}),
    ...(p.recovery_reply_route !== undefined ? { recoveryReplyRoute: p.recovery_reply_route } : {}),
    ...(p.bridge_marker !== undefined ? { bridgeMarker: p.bridge_marker } : {}),
    ...(p.bridge_session_ids !== undefined ? { bridgeSessionIds: [...p.bridge_session_ids] } : {}),
    ...(p.bridge_deliveries !== undefined ? { bridgeDeliveries: { ...p.bridge_deliveries } } : {}),
  };
}

export function writeAgentState(c: ConversationRuntime) {
  return {
    ...(c.agentLinks !== undefined ? { agentLinks: { ...c.agentLinks } } : {}),
    ...(c.agentSessions !== undefined
      ? { agentSessions: c.agentSessions.map((entry) => ({ ...entry })) }
      : {}),
    ...(c.recoveryReplyRoute !== undefined ? { recovery_reply_route: c.recoveryReplyRoute } : {}),
    ...(c.bridgeMarker !== undefined ? { bridge_marker: c.bridgeMarker } : {}),
    ...(c.bridgeSessionIds !== undefined ? { bridge_session_ids: [...c.bridgeSessionIds] } : {}),
    ...(c.bridgeDeliveries !== undefined ? { bridge_deliveries: { ...c.bridgeDeliveries } } : {}),
  };
}
