/** Gate known agent routes before token checks so callers cannot probe disabled features. */

/** The optional dependencies whose presence decides whether a route exists.
 *  Structural rather than `AgentRoutesDeps`, because that type lives in
 *  `agentRoutesDeps.ts`, which would otherwise import this file — a type-only
 *  import back would tie the two modules together. Every field here is only ever
 *  tested for being set, never called, so the precise signature is not this
 *  gate's business. */
import { bridgeSurface } from '../agentMesh/bridge/agentBridgeRegistry';
export interface AgentRouteAvailability {
  stopForge?: unknown;
  prepareReload?: unknown;
  reloadWindow?: unknown;
  who?: unknown;
  sessions?: unknown;
  status?: unknown;
  view?: unknown;
  chats?: unknown;
  peerView?: unknown;
  sendFile?: unknown;
  validateAgentSender?: unknown;
  remoteSession?: unknown;
  notifyOwner?: unknown;
  board?: unknown;
  agentBusEnabled?: () => boolean;
}

const ALWAYS_KNOWN_ROUTES = new Set([
  '/agent/message',
  '/agent/holds-link',
  '/agent/reply',
  '/agent/cancel',
  // The verdict routes depend on nothing but the bus folder: `readVerdictArtifact`
  // and `acknowledgeVerdict` authorize the reader against the exchange's own
  // sender (and its session id, when the caller supplied one), so a stranger
  // gets 404 whatever this window thinks of the name. Gating them on
  // `validateFrom` — an optional dependency neither one uses — is what made
  // both answer `no route` in every production window (audit F1).
  '/agent/read-verdict',
  '/agent/ack-verdict',
  '/agent/exchange',
]);

const PEER_ROUTES = new Set([
  '/agent/peer/who',
  '/agent/peer/send',
  '/agent/peer/verdict',
  '/agent/peer/ack',
]);

const BOARD_ROUTES = new Set(['/agent/board/post', '/agent/board/read', '/agent/board/wait-poll']);

const ROUTE_AVAILABILITY_CHECKS: Record<string, (deps: AgentRouteAvailability) => boolean> = {
  '/agent/stop': (deps) => !!deps.stopForge,
  '/agent/reload': (deps) => !!deps.prepareReload && !!deps.reloadWindow,
  '/agent/who': (deps) => !!deps.who,
  '/agent/sessions': (deps) => !!deps.sessions,
  '/agent/status': (deps) => !!deps.status,
  '/agent/view': (deps) => !!deps.view,
  '/agent/chats': (deps) => !!deps.chats,
  '/agent/peer-view': (deps) => !!deps.peerView,
  '/agent/send-file': (deps) => !!deps.sendFile && !!deps.validateAgentSender,
  '/agent/remote-ask': (deps) => !!deps.remoteSession,
  '/agent/remote-notify': (deps) => !!deps.remoteSession,
  '/agent/notify': (deps) => !!deps.notifyOwner,
};

/** True when `route` is a path this window is wired to answer. */
export function isKnownAgentRoute(route: string, deps: AgentRouteAvailability): boolean {
  if (ALWAYS_KNOWN_ROUTES.has(route)) return true;
  if (PEER_ROUTES.has(route)) return bridgeSurface()?.enabled() === true;
  if (BOARD_ROUTES.has(route)) return !!deps.board && deps.agentBusEnabled?.() !== false;
  return ROUTE_AVAILABILITY_CHECKS[route]?.(deps) ?? false;
}
