import { createTestToolRegistry } from '../support/testToolRegistry';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { randomUUID } from 'crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  registerBridgeSurface,
  type BridgeSurface,
} from '../../src/agentMesh/bridge/agentBridgeRegistry';
import {
  createBridgePairing,
  rootProof,
  childProof,
  BridgeError,
} from '../../src/agentMesh/bridge/agentBridgeProtocol';
import { preflightToolCall } from '../../src/sidebar/toolDispatch/toolCallPreflight';
import { busPaths } from '../../src/agentMesh/bus/agentBus';
import { AgentRoutes } from '../../src/backend/agentRoutes';
import { handleAgentPeerRoute } from '../../src/backend/agentPeerRoutes';
import {
  runtimeToPersisted,
  persistedToRuntime,
} from '../../src/sidebar/conversation/sessionPersistence';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import { makeAskAgentTool } from '../../src/tools/askAgentTool';
import { makeListAgentTargetsTool } from '../../src/tools/listAgentTargetsTool';
import type { ForgeConfig } from '../../src/config/types';

const disposables: { dispose(): void }[] = [];
const directories: string[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  for (const disposable of disposables.splice(0)) disposable.dispose();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});
function surface() {
  const pair = createBridgePairing(randomUUID(), randomUUID());
  const parent = rootProof(pair, 'desktop');
  const marker = {
    pair_id: pair.pair_id,
    node: childProof(pair, parent),
    workspace_id: pair.laptop_workspace,
    exchange_id: randomUUID(),
  };
  const sessionId = randomUUID();
  const chatId = randomUUID();
  const local = vi.fn(async (route: string) =>
    route === 'GET /agent/peer/who'
      ? { v: 1, pair_id: pair.pair_id, targets: [] }
      : { exchange_id: randomUUID(), admission: { kind: 'pending' } },
  );
  const service: BridgeSurface = {
    enabled: () => true,
    marker: (id) => (id === chatId ? marker : undefined),
    inherit: vi.fn(),
    sourceForChat: (id) => ({ kind: 'chat', id, workspace_id: pair.laptop_workspace }),
    sourceForCli: (sender) => ({
      kind: sender.kind,
      id: sender.sessionId,
      workspace_id: pair.laptop_workspace,
    }),
    targets: vi.fn(async () => '{}'),
    ask: vi.fn(async () => 'accepted'),
    acknowledge: vi.fn(async () => undefined),
    local,
    assertOwnerAction: (sender) => {
      if (sender?.sessionId === sessionId)
        throw new BridgeError(403, 'forbidden', 'Bridged work cannot notify the owner');
    },
  };
  disposables.push(registerBridgeSurface(service));
  return { service, marker, chatId, sessionId, pair, local };
}
describe('bridge actual native dispatch and local route integration', () => {
  it('preserves local-only tool definitions while disabled and adds truthful remote fields only when enabled', async () => {
    let enabled = false;
    const getConfig = () =>
      ({ agent_bus: { enabled: true }, agent_bridge: { enabled } }) as ForgeConfig;
    const ask = makeAskAgentTool({ getConfig, getStarter: () => undefined });
    const list = makeListAgentTargetsTool(getConfig);
    const originalAsk = structuredClone(ask.definition);
    const originalList = structuredClone(list.definition);
    // `ToolDefinition.function.parameters` is `Record<string, unknown>`, so the schema
    // fields a test reads off `properties` are widened once, here.
    const askProps = ask.definition.function.parameters.properties as Record<string, unknown>;
    const listProps = list.definition.function.parameters.properties as Record<string, unknown>;
    expect(Object.keys(askProps)).toEqual([
      'agent',
      'message',
      'subject',
      'target_id',
      'session_id',
    ]);
    expect(Object.keys(listProps)).toEqual(['kind']);
    expect(ask.describe?.()).toEqual(originalAsk);
    expect(list.describe?.()).toEqual(originalList);
    await expect(
      ask.handler({ agent: 'codex', machine: 'laptop', message: 'task' }),
    ).rejects.toThrow();
    enabled = true;
    const remoteAsk = ask.describe!();
    const remoteList = list.describe!();
    const remoteAskProps = remoteAsk.function.parameters.properties as Record<string, unknown>;
    expect(remoteAskProps).toHaveProperty('machine');
    expect(remoteAskProps.agent).toMatchObject({
      enum: ['claude', 'codex', 'copilot', 'antigravity', 'forge'],
    });
    expect(JSON.stringify(remoteAsk)).toContain('NEW unrestricted CLI task');
    expect(JSON.stringify(remoteAsk)).toContain('never address linked owner sessions');
    expect(remoteList.function.parameters.properties).toHaveProperty('machine');
    expect(ask.definition).toEqual(originalAsk);
    expect(list.definition).toEqual(originalList);
    enabled = false;
    expect(ask.describe?.()).toEqual(originalAsk);
    expect(list.describe?.()).toEqual(originalList);
  });
  it('refuses job mutation at preflight while preserving list/get and normal owner mutation', () => {
    const f = surface();
    const registry = createTestToolRegistry();
    registry.register({
      definition: {
        type: 'function',
        function: {
          name: 'manage_jobs',
          description: 'Synthetic jobs',
          parameters: {
            type: 'object',
            properties: { action: { type: 'string' } },
            required: ['action'],
            additionalProperties: false,
          },
        },
      },
      permission: 'delegate',
      handler: vi.fn(),
    });
    const call = (action: string, convId = f.chatId) =>
      preflightToolCall(
        {
          id: randomUUID(),
          type: 'function',
          function: { name: 'manage_jobs', arguments: JSON.stringify({ action }) },
        },
        {
          toolRegistry: registry,
          allowed: new Set(['delegate']),
          convId,
          signal: undefined,
          budget: undefined,
          unavailableTools: undefined,
          clankerMode: true,
        },
      );
    for (const action of ['create', 'update', 'run', 'delete', 'pause']) {
      const result = call(action);
      expect(result.kind).toBe('refused');
      if (result.kind === 'refused')
        expect(result.result).toContain('cannot create or mutate jobs');
    }
    expect(call('list').kind).toBe('ready');
    expect(call('get').kind).toBe('ready');
    expect(call('create', randomUUID()).kind).toBe('ready');
  });
  it('blocks unmarked cross-window child creation through actual preflight', () => {
    const f = surface();
    const result = preflightToolCall(
      {
        id: randomUUID(),
        type: 'function',
        function: {
          name: 'message_chat',
          arguments: JSON.stringify({ action: 'new', window: 'other-window', message: 'spawn' }),
        },
      },
      {
        toolRegistry: createTestToolRegistry(),
        allowed: new Set(['delegate']),
        convId: f.chatId,
        signal: undefined,
        budget: undefined,
        unavailableTools: undefined,
        clankerMode: true,
      },
    );
    expect(result.kind).toBe('refused');
    if (result.kind === 'refused') expect(result.result).toContain('unmarked cross-window');
  });
  it('round-trips marker and pending/represented/unknown reply custody with conversation persistence', () => {
    const f = surface();
    const exchange = randomUUID();
    const conversation = {
      id: f.chatId,
      title: 'Bridge',
      createdAt: 1,
      updatedAt: 1,
      messages: [],
      bridgeMarker: f.marker,
      bridgeSessionIds: [randomUUID()],
      bridgeDeliveries: { [exchange]: { digest: 'a'.repeat(64), status: 'pending' as const } },
    } as ConversationRuntime;
    const stored = runtimeToPersisted({
      activeConversationId: conversation.id,
      conversations: [conversation],
      history: [],
    }).conversations[0]!;
    expect(persistedToRuntime(stored).bridgeMarker).toEqual(f.marker);
    expect(persistedToRuntime(stored).bridgeSessionIds).toEqual(conversation.bridgeSessionIds);
    expect(persistedToRuntime(stored).bridgeSessionIds).not.toBe(conversation.bridgeSessionIds);
    expect(persistedToRuntime(stored).bridgeDeliveries).toEqual(conversation.bridgeDeliveries);
  });
  it('local send rejects caller-provided proofs/ids before invoking source-derived builder or sender', async () => {
    const f = surface();
    const createSend = vi.fn();
    const send = vi.fn();
    const deps = {
      assertOwner() {},
      source: () => f.service.sourceForCli({ kind: 'codex', sessionId: f.sessionId }),
      peerMachine: () => 'desktop',
      client: {},
      sender: { send },
      store: {},
      createSend,
    } as unknown as Parameters<typeof handleAgentPeerRoute>[2];
    await expect(
      handleAgentPeerRoute(
        'POST /agent/peer/send',
        {
          machine: 'desktop',
          target: 'forge',
          text: 'task',
          thread: { fake: true },
          request_id: randomUUID(),
        },
        deps,
      ),
    ).rejects.toThrow();
    expect(createSend).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  async function router() {
    const f = surface();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bridge-routes-'));
    directories.push(directory);
    const token = 'r'.repeat(64);
    const validSession = randomUUID();
    const validate = vi.fn((sender) =>
      sender.sessionId === validSession || sender.sessionId === f.sessionId
        ? { ok: true as const }
        : { ok: false as const, error: 'Unknown local session' },
    );
    const routes = new AgentRoutes({
      paths: () => busPaths(directory),
      token,
      inbox: {
        accept: () => undefined,
        cancel: () => 0,
        release: () => false,
        isQueued: () => false,
      },
      validateAgentSender: validate,
      notifyOwner: async () => {
        throw new Error('Notification must never be reached');
      },
    });
    disposables.push(routes);
    routes.setEnabled(true);
    const server = http.createServer((req, res) => {
      void routes.handle(req, res);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as import('net').AddressInfo).port}`;
    routes.onListening(base);
    const post = (fields: Record<string, unknown>, endpoint = '/agent/peer/send') =>
      fetch(base + endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(fields),
      });
    return { ...f, base, token, validate, validSession, post };
  }
  it('routes peer form/JSON only after existing control token and exact local sender validation', async () => {
    const f = await router();
    expect(
      (
        await f.post({
          kind: 'codex',
          sessionId: randomUUID(),
          machine: 'desktop',
          target: 'forge',
          text: 'task',
        })
      ).status,
    ).toBe(403);
    expect(f.local).not.toHaveBeenCalled();
    const response = await f.post({
      kind: 'codex',
      sessionId: f.validSession,
      machine: 'desktop',
      target: 'forge',
      text: 'task',
    });
    expect(response.status).toBe(202);
    expect(f.local).toHaveBeenCalledWith(
      'POST /agent/peer/send',
      { machine: 'desktop', target: 'forge', text: 'task' },
      { kind: 'codex', sessionId: f.validSession },
    );
    expect(
      (await fetch(f.base + '/agent/peer/who', { headers: { Authorization: `Bearer ${f.token}` } }))
        .status,
    ).toBe(200);
    expect(f.local).toHaveBeenCalledWith('GET /agent/peer/who', {}, undefined);
  });
  it('checks declared bridge CLI custody BEFORE owner-notify/send-file/remote branches', async () => {
    const f = await router();
    for (const endpoint of ['/agent/notify', '/agent/message']) {
      const response = await f.post(
        { from: 'codex', sender: { kind: 'codex', sessionId: f.sessionId }, text: 'must not send' },
        endpoint,
      );
      expect(response.status).not.toBe(202);
      expect(await response.text()).toContain('cannot notify');
    }
  });
});
