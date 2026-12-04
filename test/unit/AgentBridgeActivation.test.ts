import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionContext } from 'vscode';
import type { AgentBridgeServerOptions } from '../../src/agentMesh/bridge/AgentBridgeServer';
import type { AgentBridgeActivationOptions } from '../../src/vscode/agentBridgeActivation';
import { AgentBridgeConfigSchema } from '../../src/config/agentBridgeSchema';
import {
  BRIDGE_PAIRING_KEY,
  BridgeSendSchema,
  childProof,
  createBridgePairing,
  rootProof,
} from '../../src/agentMesh/bridge/agentBridgeProtocol';
import { AgentBridgeStore } from '../../src/agentMesh/bridge/agentBridgeStore';
import { bridgeSurface } from '../../src/agentMesh/bridge/agentBridgeRegistry';
import { activateAgentBridge } from '../../src/vscode/agentBridgeActivation';
import {
  persistedToRuntime,
  runtimeToPersisted,
} from '../../src/sidebar/conversation/sessionPersistence';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';

const state = vi.hoisted(() => ({
  root: '',
  listeners: [] as AgentBridgeServerOptions[],
  host: vi.fn(),
  errors: vi.fn(),
}));
vi.mock('vscode', () => ({
  commands: { registerCommand: vi.fn(() => ({ dispose() {} })) },
  window: {
    showInformationMessage: vi.fn(),
    showInputBox: vi.fn(),
    showWarningMessage: vi.fn(),
    showQuickPick: vi.fn(),
  },
}));
vi.mock('../../src/agentMesh/bus/agentBus', () => ({ busPaths: () => ({ root: state.root }) }));
vi.mock('../../src/util/logger', () => ({
  getLogger: () => ({ info() {}, warn() {}, error: state.errors }),
}));
vi.mock('../../src/agentMesh/state/hostIdentity', () => ({
  getHostIdentity: () => {
    state.host();
    return { pid: process.pid, startedAt: 1 };
  },
  isHostAlive: () => true,
}));
vi.mock('../../src/vscode/remoteWindowKind', () => ({ thisWindowHostedElsewhere: () => false }));
vi.mock('../../src/vscode/agentBridgeWindowRuntime', () => ({
  createBridgeWindowRuntime: () => ({
    runtime: {
      preflight: async () => undefined,
      execute: async () => {
        throw new Error('No task was requested in activation test');
      },
    },
    nativeAvailable: () => true,
    reply: vi.fn(),
    dispose: vi.fn(),
  }),
}));
vi.mock('../../src/agentMesh/bridge/AgentBridgeServer', () => ({
  createAgentBridgeServer: (options: AgentBridgeServerOptions) => {
    state.listeners.push(options);
    return { boundAddress: () => null, dispose: () => options.onBound?.(false) };
  },
}));
const contexts: ExtensionContext[] = [];
const roots: string[] = [];
beforeEach(() => {
  state.listeners.length = 0;
  state.host.mockClear();
  state.errors.mockClear();
});
afterEach(() => {
  for (const context of contexts.splice(0))
    for (const disposable of context.subscriptions) disposable.dispose();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture(enabled = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bridge-activation-'));
  roots.push(root);
  state.root = root;
  const pair = createBridgePairing(randomUUID(), randomUUID());
  const config = {
    agent_bridge: AgentBridgeConfigSchema.parse({
      enabled,
      machine: 'laptop',
      workspace: { id: pair.laptop_workspace, root },
      peer: { machine: 'desktop', url: 'http://100.64.0.2:8796' },
    }),
  };
  const secret = new Map<string, string>([[BRIDGE_PAIRING_KEY, JSON.stringify(pair)]]);
  const callbacks = new Set<(event: { key: string }) => void>();
  const context = {
    subscriptions: [],
    secrets: {
      get: async (key: string) => secret.get(key),
      store: async (key: string, value: string) => {
        secret.set(key, value);
        for (const callback of callbacks) callback({ key });
      },
      delete: async (key: string) => {
        secret.delete(key);
        for (const callback of callbacks) callback({ key });
      },
      onDidChange: (callback: (event: { key: string }) => void) => {
        callbacks.add(callback);
        return {
          dispose: () => {
            callbacks.delete(callback);
          },
        };
      },
    },
  } as unknown as ExtensionContext;
  contexts.push(context);
  const options = {
    context,
    getConfig: () => config,
    workspaceRoot: root,
    sidebar: {
      liveConversationIds: () => [],
      getHostFacade: () => ({ getConversation: () => undefined }),
    },
    checkpoints: {},
    controlServer: { status: vi.fn(() => ({ port: 8799 })) },
  } as unknown as AgentBridgeActivationOptions;
  const parent = rootProof(pair, 'desktop');
  const request = (target: 'forge' | 'codex' = 'forge') =>
    BridgeSendSchema.parse({
      v: 1,
      request_id: randomUUID(),
      issued_at: Date.now(),
      workspace_id: pair.laptop_workspace,
      target,
      text: 'Synthetic activation task',
      from_label: 'Test',
      thread: { parent, node: childProof(pair, parent) },
    });
  const oldStore = new AgentBridgeStore(
    root,
    pair.pair_id,
    { pid: process.pid, startedAt: 1, windowId: randomUUID(), generation: 0 },
    () => undefined,
    () => Date.now(),
  );
  return { root, pair, config, context, options, request, oldStore };
}
describe('bridge activation ownership, takeover and disabled provenance', () => {
  it('keeps disabled startup inert: no listener, host/process lookup or journal writes', async () => {
    const f = fixture(false);
    const wiring = activateAgentBridge(f.options);
    await Promise.resolve();
    await Promise.resolve();
    wiring.applyConfig();
    expect(state.listeners).toHaveLength(0);
    expect(state.host).not.toHaveBeenCalled();
    expect(fs.readdirSync(f.root)).toEqual([]);
    expect(bridgeSurface()?.enabled()).toBe(false);
  });
  it('starts the listener when agent_bridge is enabled by reload', async () => {
    const f = fixture(false);
    const wiring = activateAgentBridge(f.options);
    expect(state.listeners).toHaveLength(0);
    expect(state.host).not.toHaveBeenCalled();

    f.config.agent_bridge.enabled = true;
    wiring.applyConfig();
    await vi.waitFor(() => expect(state.listeners).toHaveLength(1));

    expect(state.host).toHaveBeenCalledTimes(1);
  });
  it('restores old CLI provenance read-only while disabled and blocks owner APIs after reload', async () => {
    const f = fixture(false);
    const request = f.request('codex');
    const session = randomUUID();
    f.oldStore.accept(request);
    f.oldStore.dispatch(request.request_id);
    f.oldStore.bind(request.request_id, { session_id: session });
    f.oldStore.revoke();
    const before = JSON.stringify(f.oldStore.list());
    activateAgentBridge(f.options);
    await Promise.resolve();
    await Promise.resolve();
    expect(() =>
      bridgeSurface()?.assertOwnerAction({ kind: 'codex', sessionId: session }, '/agent/notify'),
    ).toThrow('cannot notify');
    expect(JSON.stringify(f.oldStore.list())).toBe(before);
    expect(state.listeners).toHaveLength(0);
    expect(state.host).not.toHaveBeenCalled();
  });
  it('fails closed on an unresolved launch without a session binding while disabled', () => {
    const f = fixture(false);
    const request = f.request('codex');
    f.oldStore.accept(request);
    f.oldStore.dispatch(request.request_id);
    f.oldStore.revoke();
    activateAgentBridge(f.options);
    expect(() =>
      bridgeSurface()?.assertOwnerAction(
        { kind: 'codex', sessionId: randomUUID() },
        '/agent/message',
      ),
    ).toThrow('cannot notify');
  });
  it('keeps intrinsic CLI provenance after journal GC and disabled reload, through actual session roundtrip', () => {
    const f = fixture(false);
    const request = f.request('codex');
    const session = randomUUID();
    const chatId = randomUUID();
    f.oldStore.accept(request);
    f.oldStore.dispatch(request.request_id);
    f.oldStore.bind(request.request_id, { session_id: session, conversation_id: chatId });
    f.oldStore.finish(request.request_id, 'completed', 'Retained result');
    const marker = f.oldStore.get(request.request_id)!.marker!;
    f.oldStore.acknowledge(request.request_id, f.oldStore.get(request.request_id)!.digest!);
    const conversation = {
      id: chatId,
      title: 'Marked controller',
      createdAt: 1,
      updatedAt: 1,
      messages: [],
      bridgeMarker: marker,
      bridgeSessionIds: [session],
    } as ConversationRuntime;
    const saved = runtimeToPersisted({
      activeConversationId: chatId,
      conversations: [conversation],
      history: [],
    }).conversations[0]!;
    const reloaded = persistedToRuntime(saved);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 86_400_000);
    f.oldStore.sweep();
    clock.mockRestore();
    expect(f.oldStore.list()).toEqual([]);
    f.options.sidebar = {
      liveConversationIds: () => [chatId],
      getHostFacade: () => ({ getConversation: () => reloaded }),
    } as unknown as AgentBridgeActivationOptions['sidebar'];
    activateAgentBridge(f.options);
    expect(() =>
      bridgeSurface()?.assertOwnerAction({ kind: 'codex', sessionId: session }, '/agent/notify'),
    ).toThrow('cannot notify');
    expect(state.listeners).toHaveLength(0);
    expect(state.host).not.toHaveBeenCalled();
  });
  it('retains expired CLI identity bindings across disabled reload while pruning prompt and result', async () => {
    const f = fixture(false);
    const request = f.request('codex');
    const session = randomUUID();
    f.oldStore.accept(request);
    f.oldStore.dispatch(request.request_id);
    f.oldStore.bind(request.request_id, { session_id: session });
    f.oldStore.finish(request.request_id, 'completed', 'Private retained result');
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_001);
    f.oldStore.sweep();
    now.mockRestore();
    const expired = f.oldStore.get(request.request_id)!;
    expect(expired.phase).toBe('expired');
    expect(expired.request).toBeUndefined();
    expect(expired.text).toBeUndefined();
    expect(expired.marker).toBeDefined();
    expect(expired.session_id).toBe(session);
    activateAgentBridge(f.options);
    await Promise.resolve();
    await Promise.resolve();
    expect(() =>
      bridgeSurface()?.assertOwnerAction({ kind: 'codex', sessionId: session }, '/agent/notify'),
    ).toThrow('cannot notify');
    expect(state.listeners).toHaveLength(0);
  });
  it('ignores old close after replacement bind and rejects stale store writes under a new owner', async () => {
    const f = fixture();
    const wiring = activateAgentBridge(f.options);
    await vi.waitFor(() => expect(state.listeners).toHaveLength(1));
    const old = state.listeners[0]!;
    old.onBound?.(true);
    f.config.agent_bridge.port = 8795;
    wiring.applyConfig();
    expect(state.listeners).toHaveLength(2);
    const replacement = state.listeners[1]!;
    replacement.onBound?.(true);
    old.onBound?.(false); // Delayed close from the previous generation.
    expect(() => old.store.accept(f.request())).toThrow('generation');
    expect(() => replacement.store.accept(f.request())).not.toThrow();
    expect(bridgeSurface()?.enabled()).toBe(true);
  });
  it('takes custody after exclusive bind even when the prior owner PID remains alive, without replay', async () => {
    const f = fixture();
    const accepted = f.request();
    const running = f.request();
    f.oldStore.accept(accepted);
    f.oldStore.accept(running);
    f.oldStore.dispatch(running.request_id);
    activateAgentBridge(f.options);
    await vi.waitFor(() => expect(state.listeners).toHaveLength(1));
    state.listeners[0]!.onBound?.(true);
    expect(f.oldStore.get(accepted.request_id)?.phase).toBe('finished');
    expect(f.oldStore.get(running.request_id)?.phase).toBe('unknown');
    expect(f.oldStore.get(running.request_id)?.reason).toContain('Do not resend');
  });
});
