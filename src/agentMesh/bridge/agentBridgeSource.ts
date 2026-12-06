import { randomUUID } from 'crypto';
import type { AgentBridgeConfig } from '../../config/agentBridgeSchema';
import type { BridgeMarker } from './agentBridgeRuntime';
import type { AgentBridgeStore, BridgeSource } from './agentBridgeStore';
import {
  BridgeError,
  BridgeSendSchema,
  childProof,
  rootProof,
  verifyBridgeThread,
  workspaceFor,
  type BridgePairing,
  type BridgeSend,
} from './agentBridgeProtocol';

type BridgeSourceCustody =
  | { kind: 'local' }
  | { kind: 'bridged'; marker: BridgeMarker }
  | { kind: 'unknown' };
export interface BridgeSourceOptions {
  context(): { config: AgentBridgeConfig; pairing: BridgePairing } | undefined;
  /** Must distinguish explicit local provenance from unknown, not infer absence. */
  custody(source: BridgeSource): BridgeSourceCustody;
  label(source: BridgeSource): string;
  store: AgentBridgeStore;
  assertActive(): void;
  now?: () => number;
}
/** Only this trusted boundary mints network ids and proofs; local input cannot. */
export function createSourceBridgeSend(
  options: BridgeSourceOptions,
  args: { target: 'forge' | 'codex'; text: string; conversation_id?: string },
  source: BridgeSource,
): BridgeSend {
  options.assertActive();
  const context = options.context();
  if (!context) throw new BridgeError(403, 'not_accepted', 'Bridge is disabled or unpaired.');
  const { config, pairing } = context;
  const { machine, peer, workspace } = config;
  if (!config.enabled || !machine || !peer || !workspace)
    throw new BridgeError(403, 'not_accepted', 'Bridge is disabled or unpaired.');
  if (
    source.workspace_id !== workspace.id ||
    workspaceFor(pairing, machine) !== source.workspace_id
  )
    throw new BridgeError(403, 'not_accepted', 'Source workspace differs from bridge policy.');
  const custody = options.custody(source);
  if (custody.kind === 'unknown')
    throw new BridgeError(403, 'not_accepted', 'Bridge source provenance is unknown.');
  const now = options.now?.() ?? Date.now();
  const parent =
    custody.kind === 'bridged'
      ? custody.marker.node
      : args.conversation_id
        ? options.store.conversationParent(source, args.conversation_id)
        : rootProof(pairing, machine, now);
  if (
    parent.pair_id !== pairing.pair_id ||
    parent.receiver_machine !== machine ||
    parent.workspace_id !== source.workspace_id ||
    (custody.kind === 'bridged' && custody.marker.pair_id !== pairing.pair_id)
  )
    throw new BridgeError(
      403,
      'not_accepted',
      'Bridge source marker belongs to another pairing or machine.',
    );
  const request = BridgeSendSchema.parse({
    v: 1,
    request_id: randomUUID(),
    issued_at: now,
    workspace_id: workspaceFor(pairing, peer.machine),
    target: args.target,
    text: args.text,
    from_label: options.label(source),
    ...(args.conversation_id ? { conversation_id: args.conversation_id } : {}),
    thread: { parent, node: childProof(pairing, parent) },
  });
  verifyBridgeThread(pairing, request, peer.machine, config.max_hops, now);
  return request;
}
