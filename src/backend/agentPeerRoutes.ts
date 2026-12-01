import { z } from 'zod';
import type { AgentBridgeClient, AgentBridgeSender } from '../agentMesh/bridge/agentBridgeClient';
import type { AgentBridgeStore, BridgeSource } from '../agentMesh/bridge/agentBridgeStore';
import {
  BridgeDigest,
  BridgeError,
  BridgeId,
  BridgeSendSchema,
} from '../agentMesh/bridge/agentBridgeProtocol';
import { BridgeMachineSchema } from '../config/agentBridgeSchema';

export const AGENT_PEER_ROUTES = [
  'GET /agent/peer/who',
  'POST /agent/peer/send',
  'GET /agent/peer/verdict',
  'POST /agent/peer/ack',
] as const;
export interface AgentPeerRouteDeps {
  assertOwner(): void;
  /** Derive this from authenticated local sender/chat context, NEVER request JSON. */
  source(): BridgeSource;
  peerMachine(): 'desktop' | 'laptop';
  client: AgentBridgeClient;
  sender: AgentBridgeSender;
  store: AgentBridgeStore;
  createSend(
    args: { target: 'forge' | 'codex'; text: string; conversation_id?: string },
    source: BridgeSource,
  ): ReturnType<typeof BridgeSendSchema.parse>;
}
/** Invoked by existing authenticated AgentRoutes; no second control listener/proxy. */
export async function handleAgentPeerRoute(
  route: string,
  input: unknown,
  deps: AgentPeerRouteDeps,
  signal?: AbortSignal,
): Promise<unknown> {
  deps.assertOwner();
  const machineShape = { machine: BridgeMachineSchema };
  if (route === 'GET /agent/peer/who') {
    const args = z.object({ machine: BridgeMachineSchema.optional() }).strict().parse(input);
    if (args.machine && args.machine !== deps.peerMachine())
      throw new BridgeError(403, 'not_accepted', 'Machine is not the configured peer.');
    return deps.client.who(signal);
  }
  // source() must also reject forged/unknown CLI identities and missing bridge provenance.
  const source = deps.source();
  if (route === 'POST /agent/peer/send') {
    const args = z
      .object({
        ...machineShape,
        target: z.enum(['forge', 'codex']),
        text: z.string().min(1).max(16_000),
        conversation_id: BridgeId.optional(),
      })
      .strict()
      .parse(input);
    if (args.machine !== deps.peerMachine())
      throw new BridgeError(403, 'not_accepted', 'Machine is not the configured peer.');
    const request = BridgeSendSchema.parse(
      deps.createSend(
        {
          target: args.target,
          text: args.text,
          ...(args.conversation_id ? { conversation_id: args.conversation_id } : {}),
        },
        source,
      ),
    );
    return deps.sender.send(request, source, signal);
  }
  if (route === 'GET /agent/peer/verdict') {
    const args = z
      .object({ ...machineShape, id: BridgeId })
      .strict()
      .parse(input);
    if (args.machine !== deps.peerMachine())
      throw new BridgeError(403, 'not_accepted', 'Machine is not the configured peer.');
    deps.store.outgoing(args.id, source);
    return deps.sender.collect(args.id, source, signal);
  }
  if (route === 'POST /agent/peer/ack') {
    const args = z
      .object({ ...machineShape, id: BridgeId, sha256: BridgeDigest })
      .strict()
      .parse(input);
    if (args.machine !== deps.peerMachine())
      throw new BridgeError(403, 'not_accepted', 'Machine is not the configured peer.');
    const owned = deps.store.outgoing(args.id, source);
    if (owned.digest !== args.sha256)
      throw new BridgeError(
        409,
        'digest_conflict',
        'Local result digest differs from acknowledgement.',
        true,
      );
    await deps.sender.acknowledge(args.id, source, signal);
    return { exchange_id: args.id, state: 'acked' };
  }
  throw new BridgeError(404, 'unknown_id', 'Unknown local bridge route.');
}
