import { randomUUID } from 'crypto';
import { deliverBridgeReply } from './agentBridgeReplyDelivery';
import type { AgentSender } from '../agentMesh/links/chatAgentLinks';
import { discoverAgentTargets } from '../agentMesh/links/agentTargets';
import type { SidebarProvider } from '../sidebar/SidebarProvider';
import type { ForgeConfig } from '../config/types';
import type { AgentBridgeConfig } from '../config/agentBridgeSchema';
import type { BridgeSurface } from '../agentMesh/bridge/agentBridgeRegistry';
import { AgentBridgeStore, type BridgeSource } from '../agentMesh/bridge/agentBridgeStore';
import type { AgentBridgeClient, AgentBridgeSender } from '../agentMesh/bridge/agentBridgeClient';
import type { AgentBridgeDispatch } from '../agentMesh/bridge/agentBridgeDispatch';
import type { BridgeMarker } from '../agentMesh/bridge/agentBridgeMarker';
import { createSourceBridgeSend } from '../agentMesh/bridge/agentBridgeSource';
import {
  BridgeError,
  BridgeSendSchema,
  type BridgePairing,
  type BridgeTargetInfoSchema,
} from '../agentMesh/bridge/agentBridgeProtocol';
import type { z } from 'zod';
import { handleAgentPeerRoute } from '../backend/agentPeerRoutes';
import type { createBridgeWindowRuntime } from './agentBridgeWindowRuntime';

export const BRIDGE_TARGET_TTL_MS = 600_000;

export interface WindowBridgeCore {
  config: AgentBridgeConfig;
  pair: BridgePairing;
  store: AgentBridgeStore;
  client: AgentBridgeClient;
  sender: AgentBridgeSender;
  dispatch: AgentBridgeDispatch;
  runtime: ReturnType<typeof createBridgeWindowRuntime>;
  controller: AbortController;
  assertActive(): void;
}
interface Capability {
  source: string;
  machine: 'desktop' | 'laptop';
  agent: 'forge' | 'codex';
  expires: number;
  core: WindowBridgeCore;
}
export interface WindowBridgeSurfaceOptions {
  core(): WindowBridgeCore | undefined;
  sidebar: SidebarProvider;
  getConfig(): ForgeConfig;
  markers: Map<string, BridgeMarker>;
  pendingLaunches: Set<string>;
  refreshCustody(): boolean;
  reportError(error: unknown): void;
}

export class AgentBridgeWindowSurface implements BridgeSurface {
  private readonly capabilities = new Map<string, Capability>();
  private readonly monitors = new Map<string, Promise<void>>();
  constructor(private readonly options: WindowBridgeSurfaceOptions) {}
  private requireCore(): WindowBridgeCore {
    const core = this.options.core();
    if (!core)
      throw new BridgeError(
        404,
        'unavailable',
        'Bridge is disabled, unpaired or belongs to another workspace.',
      );
    try {
      core.assertActive();
    } catch {
      throw new BridgeError(
        409,
        'bridge_owner_required',
        'Use the window that owns the configured agent bridge.',
      );
    }
    return core;
  }
  /** The workspace the bridge is paired to. `requireCore` proved the core exists,
   *  and a core without a workspace is that same fault, so this names it instead
   *  of asserting the field. */
  private requireWorkspace(core: WindowBridgeCore): NonNullable<AgentBridgeConfig['workspace']> {
    const workspace = core.config.workspace;
    if (!workspace) throw new Error('Bridge pairing has no workspace.');
    return workspace;
  }
  /** The peer machine a request routes to, from the same pairing. */
  private peerMachine(core: WindowBridgeCore): NonNullable<AgentBridgeConfig['peer']>['machine'] {
    const peer = core.config.peer;
    if (!peer) throw new Error('Bridge pairing has no peer.');
    return peer.machine;
  }
  /** This window's own machine name, for a send that stays local. */
  private localMachine(core: WindowBridgeCore): NonNullable<AgentBridgeConfig['machine']> {
    const machine = core.config.machine;
    if (!machine) throw new Error('Bridge config names no machine for this window.');
    return machine;
  }
  enabled(): boolean {
    return this.options.core() !== undefined;
  }
  marker(id: string): BridgeMarker | undefined {
    return (
      this.options.sidebar.getHostFacade().getConversation(id)?.bridgeMarker ??
      this.options.markers.get(`chat:${id}`)
    );
  }
  inherit(parentId: string, childId: string): void {
    const marker = this.marker(parentId);
    if (!marker) return;
    const core = this.requireCore();
    if (marker.pair_id !== core.pair.pair_id)
      throw new Error('Parent bridge pairing is no longer active.');
    core.store.addDescendant(marker.exchange_id, childId);
    const child = this.options.sidebar.getHostFacade().getConversation(childId);
    if (!child) throw new Error('Bridge descendant conversation disappeared.');
    child.bridgeMarker = marker;
    this.options.markers.set(`chat:${childId}`, marker);
  }
  sourceForChat(id: string): BridgeSource {
    const core = this.requireCore();
    if (!this.options.sidebar.getHostFacade().getConversation(id))
      throw new Error('Bridge caller chat is unavailable.');
    return { kind: 'chat', id, workspace_id: this.requireWorkspace(core).id };
  }
  sourceForCli(sender: AgentSender): BridgeSource {
    const core = this.requireCore();
    if (sender.kind === 'codex' && this.options.refreshCustody())
      throw new Error(
        'Saved bridge CLI launch custody is uncertain; no new thread may be created.',
      );
    if (
      !this.options.markers.has(`${sender.kind}:${sender.sessionId}`) &&
      this.options.pendingLaunches.size
    )
      throw new Error(
        'Bridge CLI launch identity has not yet been bound; no new thread may be created.',
      );
    return {
      kind: sender.kind,
      id: sender.sessionId,
      workspace_id: this.requireWorkspace(core).id,
    };
  }
  assertOwnerAction(sender: AgentSender | undefined, _action: string): void {
    const ambiguous = sender ? this.options.refreshCustody() : false;
    if (
      sender &&
      ((sender.kind === 'codex' && ambiguous) ||
        this.options.markers.has(`${sender.kind}:${sender.sessionId}`))
    )
      throw new BridgeError(
        403,
        'forbidden',
        'Bridged work cannot notify the owner or address owner sessions. Return the result through the bridge verdict.',
      );
  }
  private createSend(
    core: WindowBridgeCore,
    args: { target: 'forge' | 'codex'; text: string; conversation_id?: string },
    source: BridgeSource,
  ) {
    return createSourceBridgeSend(
      {
        context: () => ({ config: core.config, pairing: core.pair }),
        store: core.store,
        assertActive: core.assertActive,
        label: (s) => `${s.kind} ${s.id.slice(0, 12)}`,
        custody: (s) => {
          const marker =
            s.kind === 'chat' ? this.marker(s.id) : this.options.markers.get(`${s.kind}:${s.id}`);
          return marker ? { kind: 'bridged', marker } : { kind: 'local' };
        },
      },
      args,
      source,
    );
  }
  async local(
    route: string,
    input: unknown,
    sender: AgentSender | undefined,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const core = this.requireCore();
    const result = await handleAgentPeerRoute(
      route,
      input,
      {
        assertOwner: core.assertActive,
        peerMachine: () => this.peerMachine(core),
        source: () => {
          if (!sender) throw new Error('A validated local session identity is required.');
          return this.sourceForCli(sender);
        },
        client: core.client,
        sender: core.sender,
        store: core.store,
        createSend: (args, source) => this.createSend(core, args, source),
      },
      signal,
    );
    if (route === 'GET /agent/peer/verdict' && result && typeof result === 'object') {
      const value = result as {
        id?: string;
        exchange_id?: string;
        phase?: string;
        state?: string;
        text?: string;
        digest?: string;
      };
      return {
        exchange_id: value.id ?? value.exchange_id,
        state: value.phase ?? value.state,
        ...(value.digest ? { sha256: value.digest } : {}),
        ...(value.text !== undefined ? { text: value.text } : {}),
      };
    }
    return result;
  }
  async targets(
    conversationId: string,
    machine?: 'desktop' | 'laptop',
    signal?: AbortSignal,
  ): Promise<string> {
    const core = this.requireCore();
    const source = this.sourceForChat(conversationId);
    const local = machine === undefined;
    if (machine && machine !== this.peerMachine(core))
      throw new Error('Machine is not this bridge peer.');
    const targets = local
      ? await this.localTargets(core, signal)
      : (await core.client.who(signal)).targets;
    const destination = local ? this.localMachine(core) : this.peerMachine(core);
    const listed = targets
      .filter((t) => t.available)
      .map((target) => {
        while (this.capabilities.size >= 256) {
          const oldest = this.capabilities.keys().next().value;
          if (oldest === undefined) break;
          this.capabilities.delete(oldest);
        }
        const id = randomUUID();
        this.capabilities.set(id, {
          source: JSON.stringify(source),
          machine: destination,
          agent: target.id,
          expires: Date.now() + BRIDGE_TARGET_TTL_MS,
          core,
        });
        return {
          target_id: id,
          machine: destination,
          agent: target.id,
          kind: 'new_task',
          authority: target.authority,
          ...(target.model ? { model: target.model, effort: target.effort } : {}),
        };
      });
    return JSON.stringify({
      targets: listed,
      errors: targets.filter((t) => !t.available).map((t) => t.reason),
      expires_in_minutes: Math.round(BRIDGE_TARGET_TTL_MS / 60_000),
      usage:
        'Pass machine, agent and target_id to ask_agent. Acceptance is not completion; do not replay uncertain sends.',
    });
  }
  private async localTargets(
    core: WindowBridgeCore,
    signal?: AbortSignal,
  ): Promise<z.infer<typeof BridgeTargetInfoSchema>[]> {
    const selected = core.config.codex_target;
    if (!core.config.allow_unrestricted_cli || !core.config.expose.includes('codex') || !selected)
      return [
        {
          id: 'codex' as const,
          available: false,
          authority: 'unrestricted_cli' as const,
          reason: 'Receiving policy has not enabled an explicit unrestricted Codex task.',
        },
      ];
    const result = await discoverAgentTargets(
      this.options.getConfig(),
      this.requireWorkspace(core).root,
      signal,
      'new_task',
    );
    const found = result.targets.some(
      (t) =>
        t.kind === 'new_task' &&
        t.agent === 'codex' &&
        t.model === selected.model &&
        t.effort === selected.effort,
    );
    return [
      {
        id: 'codex' as const,
        available: found,
        authority: 'unrestricted_cli' as const,
        ...selected,
        ...(!found ? { reason: 'Configured Codex model/effort is unavailable.' } : {}),
      },
    ];
  }
  async receivingTargets(core: WindowBridgeCore) {
    const forge = core.config.expose.includes('forge')
      ? [
          {
            id: 'forge' as const,
            available: core.runtime.nativeAvailable(),
            authority: 'native_policy' as const,
            ...(!core.runtime.nativeAvailable()
              ? { reason: 'Select a native Forge model on this machine.' }
              : {}),
          },
        ]
      : [];
    return [
      ...forge,
      ...(core.config.expose.includes('codex')
        ? await this.localTargets(core, core.controller.signal)
        : []),
    ];
  }
  async ask(
    conversationId: string,
    request: {
      machine?: 'desktop' | 'laptop';
      agent: 'forge' | 'codex';
      targetId: string;
      message: string;
    },
    signal?: AbortSignal,
  ): Promise<string> {
    const core = this.requireCore();
    const source = this.sourceForChat(conversationId);
    const capability = this.capabilities.get(request.targetId);
    if (
      !capability ||
      capability.core !== core ||
      capability.source !== JSON.stringify(source) ||
      capability.expires <= Date.now() ||
      capability.agent !== request.agent ||
      (request.machine && request.machine !== capability.machine)
    )
      throw new Error('Bridge target expired or belongs to another source; discover again.');
    const local = capability.machine === core.config.machine;
    let accepted;
    if (local) {
      const marker = this.marker(conversationId);
      const original = marker && core.store.get(marker.exchange_id)?.request;
      if (!original || request.agent !== 'codex')
        throw new Error(
          'Only a marked bridge chat may start the policy-approved local Codex task.',
        );
      const fresh = { ...original };
      delete fresh.conversation_id;
      const send = BridgeSendSchema.parse({
        ...fresh,
        request_id: randomUUID(),
        issued_at: Date.now(),
        target: 'codex',
        text: request.message,
      });
      accepted = await core.dispatch.receive(send, signal, source);
    } else {
      const send = this.createSend(core, { target: request.agent, text: request.message }, source);
      accepted = await core.sender.send(send, source, signal);
    }
    this.monitor(core, accepted.exchange_id, source, local);
    return `Bridge accepted exchange ${accepted.exchange_id}; startup ${accepted.admission.kind}. Its verdict will arrive in this chat. Do not resend automatically.`;
  }
  private monitor(core: WindowBridgeCore, id: string, source: BridgeSource, local: boolean): void {
    const key = `${core.store.owner.windowId}:${core.store.owner.generation}:${id}`;
    if (this.monitors.has(key)) return;
    const run = this.poll(core, id, source, local)
      .catch(this.options.reportError)
      .finally(() => this.monitors.delete(key));
    this.monitors.set(key, run);
  }
  async acknowledge(conversationId: string, exchangeId: string): Promise<void> {
    const core = this.requireCore();
    const source = this.sourceForChat(conversationId);
    const local = core.store.get(exchangeId);
    if (
      local?.local_source?.id === source.id &&
      local.local_source.kind === source.kind &&
      local.local_source.workspace_id === source.workspace_id
    ) {
      const delivery = this.options.sidebar.getHostFacade().getConversation(conversationId)
        ?.bridgeDeliveries?.[exchangeId];
      if (!local.digest || delivery?.digest !== local.digest || delivery.status === 'pending')
        throw new Error(
          'The full local bridge result must be durably represented in this chat before acknowledgement.',
        );
      await this.options.sidebar.persistBridgeConversation(conversationId);
      core.assertActive();
      core.store.acknowledge(exchangeId, local.digest);
      return;
    }
    await core.sender.acknowledge(exchangeId, source, core.controller.signal);
  }

  resume(core: WindowBridgeCore): void {
    for (const record of core.store.list())
      if (
        record.local_source?.kind === 'chat' &&
        record.accepted_at + 86_400_000 > Date.now() &&
        ['unknown', 'finished', 'running', 'accepted', 'dispatching'].includes(record.phase)
      )
        this.monitor(core, record.id, record.local_source, true);
    for (const record of core.store.listOutgoing())
      if (
        record.source.kind === 'chat' &&
        record.created_at + 86_400_000 > Date.now() &&
        ['unknown', 'accepted', 'finished', 'ack_pending'].includes(record.phase)
      )
        this.monitor(core, record.id, record.source, false);
  }
  private async poll(
    core: WindowBridgeCore,
    id: string,
    source: BridgeSource,
    local: boolean,
  ): Promise<void> {
    const started = local
      ? core.store.get(id)?.accepted_at
      : core.store.outgoing(id, source).created_at;
    while (
      !core.controller.signal.aborted &&
      started !== undefined &&
      Date.now() < started + 86_400_000
    ) {
      try {
        core.assertActive();
        const value = local
          ? core.store.get(id)
          : await core.sender.collect(id, source, core.controller.signal);
        if (
          value &&
          'phase' in value &&
          value.phase === 'finished' &&
          value.text !== undefined &&
          value.digest
        ) {
          await deliverBridgeReply(
            { core, sidebar: this.options.sidebar, reportError: this.options.reportError },
            source.id,
            id,
            value.text,
            value.digest,
          );
          return;
        }
        if (
          value &&
          (('phase' in value && ['revoked', 'expired', 'acked'].includes(value.phase)) ||
            ('state' in value && ['revoked', 'expired', 'acked'].includes(value.state)))
        )
          return;
      } catch (error) {
        if (core.controller.signal.aborted) return;
        this.options.reportError(error);
      }
      await pause(55_000 + Math.floor(Math.random() * 5000), core.controller.signal);
    }
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}
