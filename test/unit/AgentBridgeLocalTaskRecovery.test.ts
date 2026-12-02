import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SidebarProvider } from '../../src/sidebar/SidebarProvider';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import { AgentBridgeConfigSchema } from '../../src/config/agentBridgeSchema';
import { AgentBridgeStore } from '../../src/agentMesh/bridge/agentBridgeStore';
import { AgentBridgeDispatch } from '../../src/agentMesh/bridge/agentBridgeDispatch';
import {
  BridgeSendSchema,
  createBridgePairing,
  rootProof,
  childProof,
} from '../../src/agentMesh/bridge/agentBridgeProtocol';
import { markerFor } from '../../src/agentMesh/bridge/agentBridgeRuntime';
import {
  AgentBridgeWindowSurface,
  type WindowBridgeCore,
} from '../../src/vscode/agentBridgeWindowSurface';
import { discoverAgentTargets } from '../../src/agentMesh/links/agentTargets';

vi.mock('../../src/agentMesh/links/agentTargets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agentMesh/links/agentTargets')>();
  return { ...actual, discoverAgentTargets: vi.fn() };
});
const roots: string[] = [];
const disposables: { dispose(): void }[] = [];
const controllers: AbortController[] = [];
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.abort();
  for (const disposable of disposables.splice(0)) disposable.dispose();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
describe('native follow-up to local unrestricted Codex: durable source custody', () => {
  it('omits remote conversation targeting, persists source before dispatch, restores reply after restart and acknowledges locally', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bridge-local-task-'));
    roots.push(root);
    const pair = createBridgePairing(randomUUID(), randomUUID());
    const parent = rootProof(pair, 'desktop');
    const chatId = randomUUID();
    const original = BridgeSendSchema.parse({
      v: 1,
      request_id: randomUUID(),
      issued_at: Date.now(),
      workspace_id: pair.laptop_workspace,
      target: 'forge',
      text: 'Follow-up already bound to native chat',
      from_label: 'Desktop',
      conversation_id: chatId,
      thread: { parent, node: childProof(pair, parent) },
    });
    const owner = { pid: process.pid, startedAt: 1, windowId: randomUUID(), generation: 0 };
    const store = new AgentBridgeStore(root, pair.pair_id, owner, () => undefined);
    store.accept(original);
    store.dispatch(original.request_id);
    store.bind(original.request_id, { conversation_id: chatId });
    const config = AgentBridgeConfigSchema.parse({
      enabled: true,
      machine: 'laptop',
      workspace: { id: pair.laptop_workspace, root },
      peer: { machine: 'desktop', url: 'http://100.64.0.2:8796' },
      expose: ['forge', 'codex'],
      allow_unrestricted_cli: true,
      codex_target: { model: 'synthetic-model', effort: 'medium' },
    });
    const conversation = {
      id: chatId,
      title: 'Bridge source',
      createdAt: 1,
      updatedAt: 1,
      messages: [],
      bridgeMarker: markerFor(original),
    } as ConversationRuntime;
    const notices: string[] = [];
    const persisted = vi.fn(async () => undefined);
    const sidebar = {
      getHostFacade: () => ({
        getConversation: () => conversation,
        recordConversationNotice: (_id: string, text: string) => {
          notices.push(text);
          return true;
        },
      }),
      persistBridgeConversation: persisted,
    } as unknown as SidebarProvider;
    const execute = vi.fn(async (record, execution) => {
      expect(record.request.conversation_id).toBeUndefined();
      expect(store.get(record.id)?.local_source).toEqual({
        kind: 'chat',
        id: chatId,
        workspace_id: pair.laptop_workspace,
      });
      execution.bind({ session_id: 'synthetic-new-task-session' });
      execution.admission({ kind: 'admitted' });
      return { outcome: 'completed' as const, text: 'Local Codex result retained across restart' };
    });
    const dispatch = new AgentBridgeDispatch({
      config: () => config,
      pairing: () => pair,
      store,
      runtime: { preflight: async () => undefined, execute },
      assertActive: () => undefined,
      reportError: (error) => {
        throw error;
      },
    });
    disposables.push(dispatch);
    const failedRemoteAck = vi.fn(async () => {
      throw new Error('Local task must not use remote outgoing acknowledgement.');
    });
    const reply = vi.fn(async (_id, prompt, started) => {
      conversation.messages.push({ role: 'user', internal: true, content: prompt });
      started?.();
      return { kind: 'completed' as const, finalText: '' };
    });
    // Simulate loss of the old window's observation after dispatch, while the
    // runtime's final durable callback still wins before that process dies.
    const oldController = new AbortController();
    controllers.push(oldController);
    oldController.abort();
    const core = {
      config,
      pair,
      store,
      dispatch,
      controller: oldController,
      assertActive: () => undefined,
      runtime: { reply, nativeAvailable: () => true },
      sender: { acknowledge: failedRemoteAck },
      client: {},
    } as unknown as WindowBridgeCore;
    const options = {
      core: () => core,
      sidebar,
      getConfig: () => ({}),
      markers: new Map(),
      pendingLaunches: new Set(),
      refreshCustody: () => false,
      reportError: (error) => {
        throw error;
      },
    };
    vi.mocked(discoverAgentTargets).mockResolvedValue({
      targets: [
        {
          agent: 'codex',
          kind: 'new_task',
          cwd: root,
          title: 'Synthetic',
          model: 'synthetic-model',
          effort: 'medium',
        },
      ],
      errors: [],
    });
    const surface = new AgentBridgeWindowSurface(
      options as ConstructorParameters<typeof AgentBridgeWindowSurface>[0],
    );
    const target = JSON.parse(await surface.targets(chatId)).targets[0];
    const receipt = await surface.ask(chatId, {
      machine: 'laptop',
      agent: 'codex',
      targetId: target.target_id,
      message: 'Do local task',
    });
    const exchange = /exchange ([a-f0-9-]+)/u.exec(receipt)![1]!;
    await vi.waitFor(() => expect(store.get(exchange)?.phase).toBe('finished'));
    expect(reply).not.toHaveBeenCalled();
    const replacement = new AgentBridgeStore(
      root,
      pair.pair_id,
      { ...owner, windowId: randomUUID(), generation: 1 },
      () => undefined,
    );
    replacement.recover(() => false);
    const controller = new AbortController();
    controllers.push(controller);
    const restoredCore = { ...core, store: replacement, controller };
    const restored = new AgentBridgeWindowSurface({
      ...options,
      core: () => restoredCore,
    } as ConstructorParameters<typeof AgentBridgeWindowSurface>[0]);
    restored.resume(restoredCore);
    await vi.waitFor(() =>
      expect(conversation.bridgeDeliveries?.[exchange]?.status).toBe('represented'),
    );
    expect(notices.join('\n')).toContain('Local Codex result retained across restart');
    expect(reply).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    await restored.acknowledge(chatId, exchange);
    await restored.acknowledge(chatId, exchange);
    expect(replacement.get(exchange)?.phase).toBe('acked');
    expect(replacement.get(exchange)?.text).toBeUndefined();
    expect(replacement.get(exchange)?.local_source?.id).toBe(chatId);
    expect(failedRemoteAck).not.toHaveBeenCalled();
  });
});
