import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as net from 'net';
import { randomUUID } from 'crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentBridgeConfigSchema } from '../../src/config/agentBridgeSchema';
import {
  createAgentBridgeServer,
  bridgeDynamicRoute,
} from '../../src/agentMesh/bridge/AgentBridgeServer';
import { AgentBridgeStore } from '../../src/agentMesh/bridge/agentBridgeStore';
import { AgentBridgeDispatch } from '../../src/agentMesh/bridge/agentBridgeDispatch';
import { AgentBridgeClient, AgentBridgeSender } from '../../src/agentMesh/bridge/agentBridgeClient';
import {
  BridgeSendSchema,
  bridgeHash,
  childProof,
  createBridgePairing,
  rootProof,
} from '../../src/agentMesh/bridge/agentBridgeProtocol';
import type { TailnetListener } from '../../src/backend/TailnetListener';
import {
  AgentBridgeWindowSurface,
  BRIDGE_TARGET_TTL_MS,
  type WindowBridgeCore,
} from '../../src/vscode/agentBridgeWindowSurface';
import type { SidebarProvider } from '../../src/sidebar/SidebarProvider';
import type { ForgeConfig } from '../../src/config/types';

const directories: string[] = [];
const listeners: TailnetListener[] = [];
const dispatches: AgentBridgeDispatch[] = [];
afterEach(() => {
  for (const dispatch of dispatches.splice(0)) dispatch.dispose();
  for (const listener of listeners.splice(0)) listener.dispose();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
async function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bridge-surface-'));
  directories.push(directory);
  const pair = createBridgePairing(randomUUID(), randomUUID());
  const owner = { pid: process.pid, startedAt: Date.now(), windowId: randomUUID(), generation: 0 };
  const config = AgentBridgeConfigSchema.parse({
    enabled: true,
    port: await freePort(),
    machine: 'laptop',
    workspace: { id: pair.laptop_workspace, root: directory },
    peer: { machine: 'desktop', url: 'http://100.64.0.2:8796' },
  });
  let bound = false;
  const assertOwner = (): void => {
    if (!bound) throw new Error('not bound');
  };
  const store = new AgentBridgeStore(directory, pair.pair_id, owner, assertOwner);
  const execute = vi.fn(async (_record, execution) => {
    execution.admission({ kind: 'admitted' });
    return { outcome: 'completed' as const, text: '🙂α'.repeat(20_000) };
  });
  const dispatch = new AgentBridgeDispatch({
    config: () => config,
    pairing: () => pair,
    store,
    assertActive: assertOwner,
    runtime: { preflight: async () => undefined, execute },
    reportError: (error) => {
      throw error;
    },
    admissionWaitMs: 25,
  });
  dispatches.push(dispatch);
  const server = createAgentBridgeServer({
    config,
    controlPort: 8799,
    pairing: pair,
    ownerWindowId: owner.windowId,
    store,
    dispatch,
    assertActive: assertOwner,
    onBound: (value) => {
      bound = value;
    },
    targets: async () => [{ id: 'forge', available: true, authority: 'native_policy' }],
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });
  listeners.push(server);
  await vi.waitFor(() => expect(server.boundAddress()?.address).toBe('127.0.0.1'));
  const base = `http://127.0.0.1:${config.port}`;
  const headers = {
    Authorization: `Bearer ${pair.token}`,
    'X-Forge-Pair-Id': pair.pair_id,
    'Content-Type': 'application/json',
  };
  const parent = rootProof(pair, 'desktop');
  const request = BridgeSendSchema.parse({
    v: 1,
    request_id: randomUUID(),
    issued_at: Date.now(),
    target: 'forge',
    workspace_id: pair.laptop_workspace,
    text: 'Synthetic localhost test.',
    from_label: 'Test source',
    thread: { parent, node: childProof(pair, parent) },
  });
  return {
    directory,
    pair,
    config,
    owner,
    server,
    store,
    execute,
    dispatch,
    base,
    headers,
    request,
  };
}

describe('agent bridge loopback surface and two-endpoint transport', () => {
  it('permits only the four route/method shapes and binds loopback', async () => {
    const f = await fixture();
    expect(bridgeDynamicRoute('GET', `/verdict/${randomUUID()}`)).toBe(true);
    expect(bridgeDynamicRoute('POST', `/ack/${randomUUID()}`)).toBe(true);
    for (const route of ['/healthz', '/models', '/agent/message', '/who/x', '/verdict/../x'])
      expect((await fetch(f.base + route, { headers: f.headers })).status).toBe(404);
    expect(
      (await fetch(f.base + '/who', { method: 'POST', headers: f.headers, body: '{}' })).status,
    ).toBe(404);
    expect((await fetch(f.base + '/who', { headers: f.headers })).status).toBe(200);
  });
  it('rejects missing/wrong auth, wrong pairing, origin and schema without dispatch', async () => {
    const f = await fixture();
    for (const headers of [
      {},
      { ...f.headers, Authorization: 'Bearer wrong' },
      { ...f.headers, Authorization: f.pair.token },
      { ...f.headers, 'X-Forge-Pair-Id': randomUUID() },
    ])
      expect((await fetch(f.base + '/who', { headers })).status).toBe(401);
    expect(
      (await fetch(f.base + '/who', { headers: { ...f.headers, Origin: 'https://evil.example' } }))
        .status,
    ).toBe(403);
    const invalid = await fetch(f.base + '/send', {
      method: 'POST',
      headers: f.headers,
      body: JSON.stringify({ ...f.request, cwd: '/bad' }),
    });
    expect(invalid.status).toBe(400);
    expect(f.execute).not.toHaveBeenCalled();
    expect(fs.readdirSync(f.directory)).toEqual([]);
  });
  it('bounds request bytes and rejects body/query on GET', async () => {
    const f = await fixture();
    const large = await fetch(f.base + '/send', {
      method: 'POST',
      headers: f.headers,
      body: JSON.stringify({ text: 'x'.repeat(65_536) }),
    });
    expect(large.status).toBe(413);
    expect((await fetch(f.base + '/who?extra=1', { headers: f.headers })).status).toBe(400);
    expect(f.execute).not.toHaveBeenCalled();
  });
  it('accepts once, pages a complete UTF8 result and ack is separate/idempotent', async () => {
    const f = await fixture();
    const send = () =>
      fetch(f.base + '/send', {
        method: 'POST',
        headers: f.headers,
        body: JSON.stringify(f.request),
      });
    expect((await send()).status).toBe(202);
    expect((await send()).status).toBe(202);
    expect(f.execute).toHaveBeenCalledTimes(1);
    const first = await (
      await fetch(`${f.base}/verdict/${f.request.request_id}`, { headers: f.headers })
    ).json();
    expect(first.state).toBe('finished');
    expect(first.next_offset).toBe(32768);
    expect(f.store.get(f.request.request_id)?.phase).toBe('finished');
    const ack = () =>
      fetch(`${f.base}/ack/${f.request.request_id}`, {
        method: 'POST',
        headers: f.headers,
        body: JSON.stringify({ v: 1, sha256: first.sha256 }),
      });
    expect((await ack()).status).toBe(200);
    expect((await ack()).status).toBe(200);
    expect(f.store.get(f.request.request_id)?.text).toBeUndefined();
  });
  it('uses client byte/identity validation across two localhost endpoints, retains source custody before ack', async () => {
    const receiver = await fixture();
    const senderEndpoint = await fixture();
    // The production policy stays tailnet-only. Injected fetch maps approved peer
    // URLs to REAL loopback test endpoints; no outbound test traffic occurs.
    const senderConfig = AgentBridgeConfigSchema.parse({
      ...senderEndpoint.config,
      machine: 'desktop',
      workspace: { id: receiver.pair.desktop_workspace, root: senderEndpoint.directory },
      peer: { machine: 'laptop', url: 'http://100.64.0.3:8796' },
    });
    const client = new AgentBridgeClient({
      context: () => ({ config: senderConfig, pairing: receiver.pair }),
      assertActive: () => undefined,
      fetchImpl: (input, init) => {
        const url = new URL(String(input));
        return fetch(receiver.base + url.pathname + url.search, init);
      },
    });
    const senderStore = new AgentBridgeStore(
      senderEndpoint.directory,
      receiver.pair.pair_id,
      senderEndpoint.owner,
      () => undefined,
    );
    const sender = new AgentBridgeSender(client, senderStore);
    const source = {
      kind: 'chat' as const,
      id: randomUUID(),
      workspace_id: receiver.pair.desktop_workspace,
    };
    expect((await client.who()).machine).toBe('laptop');
    await sender.send(receiver.request, source);
    const full = await sender.collect(receiver.request.request_id, source);
    expect('text' in full && full.text).toBe('🙂α'.repeat(20_000));
    expect(receiver.store.get(receiver.request.request_id)?.phase).toBe('finished');
    await sender.acknowledge(receiver.request.request_id, source);
    expect(senderStore.outgoing(receiver.request.request_id, source).phase).toBe('acked');
    expect(receiver.store.get(receiver.request.request_id)?.phase).toBe('acked');
    expect(senderStore.outgoing(receiver.request.request_id, source).digest).toBe(
      bridgeHash('🙂α'.repeat(20_000)),
    );
  });
  it('never fetches when disabled, preserves unknown after lost accepted response without replay', async () => {
    const f = await fixture();
    const fetchImpl = vi.fn(async () => {
      throw new Error('socket reset after acceptance');
    });
    const disabled = new AgentBridgeClient({
      context: () => undefined,
      assertActive: () => undefined,
      fetchImpl,
    });
    await expect(disabled.who()).rejects.toThrow('disabled');
    expect(fetchImpl).not.toHaveBeenCalled();
    const client = new AgentBridgeClient({
      context: () => ({ config: f.config, pairing: f.pair }),
      assertActive: () => undefined,
      fetchImpl,
    });
    const sender = new AgentBridgeSender(client, f.store);
    const source = {
      kind: 'chat' as const,
      id: randomUUID(),
      workspace_id: f.pair.laptop_workspace,
    };
    await expect(sender.send(f.request, source)).rejects.toThrow('socket reset');
    expect(f.store.outgoing(f.request.request_id, source).phase).toBe('unknown');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(sender.send(f.request, source)).rejects.toThrow('already exists');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('listTargets reports expires_in_minutes from BRIDGE_TARGET_TTL_MS (AC13)', async () => {
    const f = await fixture();
    const chatId = randomUUID();
    const core = {
      config: f.config,
      pair: f.pair,
      store: f.store,
      assertActive: () => undefined,
      client: {
        who: vi.fn(async () => ({
          targets: [{ id: 'forge' as const, available: true, authority: 'local' }],
        })),
      },
    } as unknown as WindowBridgeCore;
    const sidebar = {
      getHostFacade: () => ({
        getConversation: () => ({ id: chatId, title: 'Chat', messages: [] }),
      }),
    } as unknown as SidebarProvider;
    const surface = new AgentBridgeWindowSurface({
      core: () => core,
      sidebar,
      getConfig: () => ({}) as ForgeConfig,
      markers: new Map(),
      pendingLaunches: new Set(),
      refreshCustody: () => false,
      reportError: () => undefined,
    });
    const parsed = JSON.parse(await surface.targets(chatId, 'desktop'));
    expect(parsed.expires_in_minutes).toBe(BRIDGE_TARGET_TTL_MS / 60_000);
    expect(parsed.expires_in_minutes).toBe(10);
  });
});
