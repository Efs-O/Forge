import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { SidebarProvider } from '../sidebar/SidebarProvider';
import type { BridgeMarker } from '../agentMesh/bridge/agentBridgeMarker';
import { AgentBridgeStore } from '../agentMesh/bridge/agentBridgeStore';
import { BridgeId } from '../agentMesh/bridge/agentBridgeProtocol';

function namespaces(
  root: string,
  current?: AgentBridgeStore,
  assertWriter?: () => void,
): AgentBridgeStore[] {
  const directory = path.join(root, 'agent-bridge');
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((id) => BridgeId.safeParse(id).success)
    .map((id) =>
      id === current?.pairId
        ? current
        : new AgentBridgeStore(
            root,
            id,
            current?.owner ?? {
              pid: process.pid,
              startedAt: 0,
              windowId: randomUUID(),
              generation: 0,
            },
            assertWriter ??
              (() => {
                throw new Error('Historical bridge namespace is read-only.');
              }),
          ),
    );
}
/** Read-only even while disabled/unpaired: old CLI provenance must still fence owner APIs. */
export function restoreBridgeProvenance(
  root: string,
  sidebar: SidebarProvider,
  markers: Map<string, BridgeMarker>,
): boolean {
  const restored = new Map<string, BridgeMarker>();
  let ambiguous = false;
  const remember = (key: string, marker: BridgeMarker): void => {
    const prior = restored.get(key);
    if (prior && key.startsWith('codex:') && prior.exchange_id !== marker.exchange_id)
      throw new Error('Bridge CLI session appears in more than one new-task binding.');
    if (!prior || marker.node.hop >= prior.node.hop) restored.set(key, marker);
  };
  for (const store of namespaces(root))
    for (const record of store.list()) {
      if (
        (record.target ?? record.request?.target) === 'codex' &&
        !record.session_id &&
        ['dispatching', 'running', 'unknown', 'revoked', 'expired'].includes(record.phase)
      )
        ambiguous = true;
      if (!record.marker) continue;
      if (record.session_id) remember(`codex:${record.session_id}`, record.marker);
      for (const id of [record.conversation_id, ...(record.descendant_ids ?? [])])
        if (id) remember(`chat:${id}`, record.marker);
    }
  for (const id of sidebar.liveConversationIds()) {
    const conversation = sidebar.getHostFacade().getConversation(id);
    if (!conversation?.bridgeMarker) continue;
    remember(`chat:${id}`, conversation.bridgeMarker);
    for (const session of conversation.bridgeSessionIds ?? [])
      remember(`codex:${session}`, conversation.bridgeMarker);
  }
  markers.clear();
  for (const [key, marker] of restored) markers.set(key, marker);
  return ambiguous;
}
/** Repair intrinsic controller ancestry BEFORE a retained journal may be garbage-collected. */
export async function hydrateBridgeControllerSessions(
  root: string,
  current: AgentBridgeStore,
  sidebar: SidebarProvider,
  assertOwner: () => void,
): Promise<void> {
  for (const store of namespaces(root, current))
    for (const record of store.list()) {
      if (!record.marker || !record.session_id || !record.conversation_id) continue;
      const conversation = sidebar.getHostFacade().getConversation(record.conversation_id);
      if (!conversation) continue; // Owner deletion of ancestry is a separate boundary.
      if (
        conversation.bridgeMarker &&
        conversation.bridgeMarker.exchange_id !== record.marker.exchange_id
      )
        throw new Error('Bridge controller ancestry conflicts with its retained task binding.');
      if (conversation.bridgeSessionIds?.includes(record.session_id)) continue;
      assertOwner();
      const ids = [...new Set([...(conversation.bridgeSessionIds ?? []), record.session_id])];
      if (ids.length > 64) throw new Error('Bridge controller session identity capacity reached.');
      conversation.bridgeMarker = record.marker;
      conversation.bridgeSessionIds = ids;
      await sidebar.persistBridgeConversation(conversation.id);
      assertOwner();
    }
}
/** Runs ONLY under the bound owner's fence, including retired pairing namespaces. */
export function sweepBridgeNamespaces(
  root: string,
  current: AgentBridgeStore,
  assertOwner: () => void,
): void {
  for (const store of namespaces(root, current, assertOwner)) {
    assertOwner();
    store.sweep();
  }
}
