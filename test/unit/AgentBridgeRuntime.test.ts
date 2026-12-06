import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import type {
  AskAgentContext,
  AskAgentServiceOptions,
} from '../../src/agentMesh/links/askAgentService';
import type { ForgeConfig } from '../../src/config/types';
import { AgentBridgeConfigSchema } from '../../src/config/agentBridgeSchema';
import {
  AgentBridgeRuntime,
  markerFor,
  type BridgeCodexHooks,
  type BridgeNativeHooks,
} from '../../src/agentMesh/bridge/agentBridgeRuntime';
import {
  BridgeSendSchema,
  childProof,
  createBridgePairing,
  rootProof,
  sendHash,
} from '../../src/agentMesh/bridge/agentBridgeProtocol';
import type { BridgeRecord } from '../../src/agentMesh/bridge/agentBridgeStore';
import { discoverAgentTargets } from '../../src/agentMesh/links/agentTargets';

vi.mock('../../src/agentMesh/links/agentTargets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agentMesh/links/agentTargets')>();
  return { ...actual, discoverAgentTargets: vi.fn() };
});
function fixture(target: 'forge' | 'codex' = 'forge') {
  const pair = createBridgePairing(randomUUID(), randomUUID());
  const parent = rootProof(pair, 'desktop');
  const request = BridgeSendSchema.parse({
    v: 1,
    request_id: randomUUID(),
    issued_at: Date.now(),
    workspace_id: pair.laptop_workspace,
    target,
    text: 'Synthetic task',
    from_label: 'Desktop synthetic',
    thread: { parent, node: childProof(pair, parent) },
  });
  const config = AgentBridgeConfigSchema.parse({
    enabled: true,
    machine: 'laptop',
    workspace: { id: pair.laptop_workspace, root: process.cwd() },
    peer: { machine: 'desktop', url: 'http://100.64.0.2:8796' },
    expose: ['forge', 'codex'],
    codex_target: { model: 'synthetic-model', effort: 'medium' },
  });
  const record: BridgeRecord = {
    v: 1,
    id: request.request_id,
    pair_id: pair.pair_id,
    hash: sendHash(request),
    accepted_at: Date.now(),
    updated_at: Date.now(),
    owner: { pid: process.pid, startedAt: Date.now(), windowId: randomUUID(), generation: 0 },
    phase: 'dispatching',
    admission: { kind: 'pending' },
    request,
  };
  const order: string[] = [];
  const id = randomUUID();
  const markers = new Map();
  const native: BridgeNativeHooks = {
    available: () => true,
    create: async () => {
      order.push('create');
      return id;
    },
    getMarker: (chat) => markers.get(chat),
    persistMarker: async (chat, marker) => {
      order.push('marker');
      markers.set(chat, marker);
    },
    send: vi.fn<BridgeNativeHooks['send']>(async (_chat, _text, options) => {
      order.push('send');
      options.onStarted?.();
      return { kind: 'completed', finalText: 'answer' };
    }),
    cancel: vi.fn(async () => undefined),
    recordFailure: vi.fn(async () => undefined),
    reportError: vi.fn(),
  };
  const execution = { signal: new AbortController().signal, admission: vi.fn(), bind: vi.fn() };
  return { pair, request, config, record, native, order, execution, id };
}
describe('bridge adapters preserve actual native/CLI authority and startup seams', () => {
  it('durably marks native chat before origin-tagged send and admits only from accurate hook', async () => {
    const f = fixture();
    const runtime = new AgentBridgeRuntime(() => f.config, f.native);
    await runtime.preflight(f.request);
    expect(await runtime.execute(f.record, f.execution)).toEqual({
      outcome: 'completed',
      text: 'answer',
    });
    expect(f.order).toEqual(['create', 'marker', 'send']);
    expect(f.execution.admission).toHaveBeenCalledWith({ kind: 'admitted' });
    expect(f.native.send).toHaveBeenCalledWith(
      f.id,
      `[Bridge exchange ${f.record.id} from desktop (Desktop synthetic)]\n\n${f.request.text}`,
      expect.objectContaining({ origin: { kind: 'chat' } }),
    );
  });
  it('rejects unrelated followup chats before creating/sending and preserves source-labelled startup failure', async () => {
    const f = fixture();
    const runtime = new AgentBridgeRuntime(() => f.config, f.native);
    await expect(
      runtime.preflight({ ...f.request, conversation_id: randomUUID() }),
    ).rejects.toThrow('bridge-owned');
    f.native.send = vi.fn<BridgeNativeHooks['send']>(async () => ({
      kind: 'failed',
      error: 'Multi is serving another chat',
    }));
    expect((await runtime.execute(f.record, f.execution)).outcome).toBe('failed');
    expect(f.execution.admission).not.toHaveBeenCalled();
    expect(f.native.recordFailure).toHaveBeenCalledWith(
      f.id,
      'Desktop synthetic',
      'Synthetic task',
      'Multi is serving another chat',
    );
  });
  it('never discovers or launches Codex without receiving unrestricted opt-in', async () => {
    const f = fixture('codex');
    const runtime = new AgentBridgeRuntime(() => f.config, f.native);
    vi.mocked(discoverAgentTargets).mockClear();
    await expect(runtime.preflight(f.request)).rejects.toThrow('separate receiving policy');
    await expect(runtime.execute(f.record, f.execution)).rejects.toThrow(
      'separate receiving policy',
    );
    expect(discoverAgentTargets).not.toHaveBeenCalled();
  });
  it('uses existing catalog/ask service for an exact NEW Codex task, binding id before admission', async () => {
    const f = fixture('codex');
    f.config.allow_unrestricted_cli = true;
    const context = {
      conversation: { id: randomUUID(), title: 'Isolated bridge controller' },
      checkpoint: {},
      signal: f.execution.signal,
      workspaceRoot: process.cwd(),
      persistConversation: () => undefined,
    } as unknown as AskAgentContext;
    const session = randomUUID();
    const order: string[] = [];
    const runHeadless = vi.fn(async (launch) => {
      expect(launch.startNew).toBe(true);
      expect(launch.model).toBe('synthetic-model');
      expect(launch.effort).toBe('medium');
      launch.onAccepted?.();
      expect(f.execution.admission).not.toHaveBeenCalled();
      launch.onSessionId(session);
      return { status: 'completed' as const, finalText: 'CLI answer' };
    });
    const options: AskAgentServiceOptions = {
      getConfig: () => ({ agent_bus: { enabled: true } }) as ForgeConfig,
      getLinkConfig: () => ({
        open_panel: 'never',
        panel_live_timeout_ms: 1000,
        codex_liveness_timeout_ms: 1000,
        headless_timeout_ms: 2_700_000,
      }),
      runtime: {
        runHeadless,
        openPanel: async () => 'unavailable',
        isLive: async () => false,
        sendLive: async () => {
          throw new Error('Owner sessions must never be contacted');
        },
      },
    };
    vi.mocked(discoverAgentTargets).mockResolvedValue({
      targets: [
        {
          agent: 'codex',
          kind: 'new_task',
          cwd: process.cwd(),
          title: 'synthetic',
          model: 'synthetic-model',
          effort: 'medium',
        },
      ],
      errors: [],
    });
    const dispose = vi.fn(async () => {
      order.push('dispose');
    });
    const hooks: BridgeCodexHooks = {
      options,
      createContext: async (marker) => {
        expect(marker).toEqual(markerFor(f.request));
        return { context, dispose };
      },
      registerLaunch: () => {
        order.push('register');
        return () => {
          order.push('unregister');
        };
      },
      bindSession: (id, marker) => {
        order.push('session');
        expect(id).toBe(session);
        expect(marker.exchange_id).toBe(f.record.id);
      },
    };
    const runtime = new AgentBridgeRuntime(() => f.config, f.native, hooks);
    expect(await runtime.execute(f.record, f.execution)).toEqual({
      outcome: 'completed',
      text: 'CLI answer',
    });
    expect(order).toEqual(['register', 'session', 'unregister', 'dispose']);
    expect(f.execution.bind).toHaveBeenCalledWith({ session_id: session });
    expect(f.execution.admission).toHaveBeenCalledWith({ kind: 'admitted' });
    expect(runHeadless).toHaveBeenCalledTimes(1);
  });
});
