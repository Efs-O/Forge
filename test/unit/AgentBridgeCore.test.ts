import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentBridgeConfigSchema,
  isBridgePeerUrl,
  validateBridgeControlPort,
} from '../../src/config/agentBridgeSchema';
import {
  AdmissionSchema,
  BRIDGE_DAY_MS,
  BridgeSendSchema,
  bridgeHash,
  childProof,
  createBridgePairing,
  rootProof,
  sendHash,
  verifyBridgeThread,
  type BridgeSend,
} from '../../src/agentMesh/bridge/agentBridgeProtocol';
import { AgentBridgeStore, type BridgeSource } from '../../src/agentMesh/bridge/agentBridgeStore';
import { AgentBridgeDispatch } from '../../src/agentMesh/bridge/agentBridgeDispatch';
import { createSourceBridgeSend } from '../../src/agentMesh/bridge/agentBridgeSource';
import {
  refuseBridgeOwnerAccess,
  markerFor,
  type BridgeRuntime,
} from '../../src/agentMesh/bridge/agentBridgeRuntime';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});
function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-bridge-'));
  directories.push(directory);
  const pair = createBridgePairing(randomUUID(), randomUUID());
  const now = { value: Date.now() };
  const owner = { pid: process.pid, startedAt: now.value, windowId: randomUUID(), generation: 0 };
  let writer = true;
  const store = new AgentBridgeStore(
    directory,
    pair.pair_id,
    owner,
    () => {
      if (!writer) throw new Error('not owner');
    },
    () => now.value,
  );
  const config = AgentBridgeConfigSchema.parse({
    enabled: true,
    machine: 'laptop',
    workspace: { id: pair.laptop_workspace, root: directory },
    peer: { machine: 'desktop', url: 'http://100.64.0.2:8796' },
  });
  const source: BridgeSource = {
    kind: 'chat',
    id: randomUUID(),
    workspace_id: pair.desktop_workspace,
  };
  function request(text = 'Perform the synthetic task.'): BridgeSend {
    const parent = rootProof(pair, 'desktop', now.value);
    return BridgeSendSchema.parse({
      v: 1,
      request_id: randomUUID(),
      issued_at: now.value,
      workspace_id: pair.laptop_workspace,
      target: 'forge',
      text,
      from_label: 'Synthetic sender',
      thread: { parent, node: childProof(pair, parent) },
    });
  }
  return {
    directory,
    pair,
    now,
    owner,
    store,
    config,
    source,
    request,
    stopWriting: () => {
      writer = false;
    },
  };
}

describe('bridge policy, proofs and strict protocol', () => {
  it('defaults off and rejects widened or malformed policy fields', () => {
    expect(AgentBridgeConfigSchema.parse({}).enabled).toBe(false);
    expect(AgentBridgeConfigSchema.parse({}).allow_unrestricted_cli).toBe(false);
    for (const input of [
      { enabled: true },
      { unknown: true },
      { expose: ['forge', 'forge'] },
      { max_hops: 101 },
    ])
      expect(AgentBridgeConfigSchema.safeParse(input).success).toBe(false);
  });
  it('permits only policy tailnet IPs and refuses control ports, DNS, userinfo and redirects', () => {
    expect(isBridgePeerUrl('http://100.100.1.2:8796')).toBe(true);
    for (const value of [
      'http://127.0.0.1:8796',
      'https://100.64.0.1:8796',
      'http://evil.example:8796',
      'http://100.64.0.1:8799',
      'http://a@100.64.0.1:8796',
      'http://100.64.0.1:8796/x',
      'http://100.64.0.1:8796/?x=1',
    ])
      expect(isBridgePeerUrl(value)).toBe(false);
    const f = fixture();
    expect(() => validateBridgeControlPort(f.config, 8796)).toThrow('control');
  });
  it('allows hop1 and bridge-back hop2, enforces configured max and rejects MAC/body custody changes', () => {
    const f = fixture();
    const first = f.request();
    expect(() => verifyBridgeThread(f.pair, first, 'laptop', 20, f.now.value)).not.toThrow();
    const second = {
      ...first,
      request_id: randomUUID(),
      workspace_id: f.pair.desktop_workspace,
      thread: { parent: first.thread.node, node: childProof(f.pair, first.thread.node) },
    };
    expect(() => verifyBridgeThread(f.pair, second, 'desktop', 20, f.now.value)).not.toThrow();
    expect(() => verifyBridgeThread(f.pair, second, 'desktop', 1, f.now.value)).toThrow(
      'Hop limit reached (1 sends along this thread branch). Report back in your reply instead.',
    );
    first.thread.node.hop = 0;
    expect(() => verifyBridgeThread(f.pair, first, 'laptop', 20, f.now.value)).toThrow(
      'authentication',
    );
  });
  it('rejects stale/future clocks, expired proof, nonmatching pairing and extra receipt fields', () => {
    const f = fixture();
    const s = f.request();
    expect(() =>
      verifyBridgeThread(
        f.pair,
        { ...s, issued_at: f.now.value + 300_001 },
        'laptop',
        20,
        f.now.value,
      ),
    ).toThrow('clocks');
    expect(() => verifyBridgeThread(f.pair, s, 'laptop', 20, f.now.value + BRIDGE_DAY_MS)).toThrow(
      'expired',
    );
    expect(() =>
      verifyBridgeThread(
        createBridgePairing(randomUUID(), randomUUID()),
        s,
        'laptop',
        20,
        f.now.value,
      ),
    ).toThrow();
    expect(AdmissionSchema.safeParse({ kind: 'admitted', error: 'failure' }).success).toBe(false);
    expect(AdmissionSchema.safeParse({ kind: 'refused', error: '  ' }).success).toBe(false);
    expect(BridgeSendSchema.safeParse({ ...s, cwd: 'somewhere' }).success).toBe(false);
  });
  it('hashes the exact whole request and preserves literal prompt whitespace', () => {
    const f = fixture();
    const s = f.request(' \nKeep this.\n ');
    expect(sendHash(s)).not.toBe(sendHash({ ...s, text: s.text.trim() }));
    expect(sendHash(s)).not.toBe(sendHash({ ...s, from_label: 'Different source' }));
  });
});

describe('bridge accepted state and result custody', () => {
  it('reserves every unfinished incoming AND outgoing result before admitting more work', () => {
    const f = fixture();
    const store = new AgentBridgeStore(
      f.directory,
      f.pair.pair_id,
      f.owner,
      () => undefined,
      () => f.now.value,
      { quotaBytes: 24_000, reservationBytes: 10_000 },
    );
    store.accept(f.request());
    store.prepare(f.request(), f.source);
    expect(() => store.accept(f.request())).toThrow('disk quota');
  });
  it('enforces actual JSON disk growth at result write even with deliberately tiny test reservations', () => {
    const f = fixture();
    const request = f.request();
    const store = new AgentBridgeStore(
      f.directory,
      f.pair.pair_id,
      f.owner,
      () => undefined,
      () => f.now.value,
      { quotaBytes: 7000, reservationBytes: 100 },
    );
    store.accept(request);
    expect(() => store.finish(request.request_id, 'completed', '\0'.repeat(1500))).toThrow(
      'disk quota',
    );
    expect(store.get(request.request_id)?.phase).toBe('accepted');
  });
  it('prunes revoked/expired prompt and result content while preserving identity and CLI custody', () => {
    const f = fixture();
    const request = f.request('Private task prompt');
    f.store.accept(request);
    f.store.dispatch(request.request_id);
    f.store.bind(request.request_id, { session_id: 'bound-cli' });
    f.store.revoke();
    const revoked = f.store.get(request.request_id)!;
    expect(revoked.request).toBeUndefined();
    expect(revoked.marker).toBeDefined();
    expect(revoked.session_id).toBe('bound-cli');
    const outgoing = f.request('Other private task');
    f.store.prepare(outgoing, f.source);
    f.store.updateOutgoing(outgoing.request_id, f.source, 'finished', {
      text: 'private result',
      digest: bridgeHash('private result'),
    });
    f.now.value += BRIDGE_DAY_MS + 1;
    f.store.sweep();
    const expired = f.store.outgoing(outgoing.request_id, f.source);
    expect(expired.phase).toBe('expired');
    expect(expired.request).toBeUndefined();
    expect(expired.text).toBeUndefined();
  });
  it('has no filesystem effects before writes and accepts idempotently before dispatch', () => {
    const f = fixture();
    const s = f.request();
    expect(fs.readdirSync(f.directory)).toEqual([]);
    expect(f.store.accept(s).phase).toBe('accepted');
    expect(f.store.accept(s).id).toBe(s.request_id);
    expect(f.store.list()).toHaveLength(1);
    expect(() => f.store.accept({ ...s, text: 'changed' })).toThrow('different content');
    f.store.dispatch(s.request_id);
    expect(() => f.store.dispatch(s.request_id)).toThrow('already');
  });
  it('refuses writes outside listener ownership', () => {
    const f = fixture();
    f.stopWriting();
    expect(() => f.store.accept(f.request())).toThrow('not owner');
    expect(fs.readdirSync(f.directory)).toEqual([]);
  });
  it('recovers accepted as failure, dispatch uncertainty as unknown and never invokes a runtime', () => {
    const f = fixture();
    const a = f.request();
    const b = f.request();
    f.store.accept(a);
    f.store.accept(b);
    f.store.dispatch(b.request_id);
    f.store.recover(() => false);
    expect(f.store.get(a.request_id)?.text).toBe(
      'Receiver restarted before dispatch; no task was started.',
    );
    expect(f.store.get(b.request_id)?.phase).toBe('unknown');
    expect(f.store.accept(b).phase).toBe('unknown');
  });
  it('does not take over a live owner or overwrite its pending result', () => {
    const f = fixture();
    const s = f.request();
    f.store.accept(s);
    f.store.dispatch(s.request_id);
    f.store.recover(() => true);
    expect(f.store.get(s.request_id)?.phase).toBe('dispatching');
  });
  it('persists full UTF8 pages before ack and atomically tombstones without resurrecting result', () => {
    const f = fixture();
    const s = f.request();
    f.store.accept(s);
    f.store.dispatch(s.request_id);
    const text = 'αβγ🙂'.repeat(6000);
    f.store.finish(s.request_id, 'completed', text);
    const first = f.store.page(s.request_id);
    const second = f.store.page(s.request_id, 32768);
    expect(
      Buffer.concat([
        Buffer.from(first.data as string, 'base64'),
        Buffer.from(second.data as string, 'base64'),
      ]).toString(),
    ).toBe(text);
    expect(() => f.store.acknowledge(s.request_id, bridgeHash('different'))).toThrow('matching');
    f.store.acknowledge(s.request_id, bridgeHash(text));
    f.store.acknowledge(s.request_id, bridgeHash(text));
    expect(f.store.get(s.request_id)?.text).toBeUndefined();
    expect(f.store.finish(s.request_id, 'completed', text).phase).toBe('acked');
  });
  it('retains recent acknowledgement timestamps for restart rate limiting', () => {
    const f = fixture();
    for (let i = 0; i < 10; i++) {
      const s = f.request();
      f.store.accept(s);
      f.store.finish(s.request_id, 'completed', 'ok');
      f.store.acknowledge(s.request_id, bridgeHash('ok'));
    }
    expect(() => f.store.accept(f.request())).toThrow('rate limit');
  });
  it('refuses corrupted or filename-mismatched durable state rather than silently starting empty', () => {
    const f = fixture();
    const s = f.request();
    f.store.accept(s);
    const file = path.join(
      f.directory,
      'agent-bridge',
      f.pair.pair_id,
      'records',
      `${s.request_id}.json`,
    );
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    value.id = randomUUID();
    fs.writeFileSync(file, JSON.stringify(value));
    expect(() => f.store.get(s.request_id)).toThrow();
  });
  it('authorizes outgoing results by complete source and requires result custody before ack states', () => {
    const f = fixture();
    const s = f.request();
    f.store.prepare(s, f.source);
    expect(() => f.store.outgoing(s.request_id, { ...f.source, id: randomUUID() })).toThrow(
      'source',
    );
    expect(() => f.store.updateOutgoing(s.request_id, f.source, 'ack_pending')).toThrow('custody');
    f.store.updateOutgoing(s.request_id, f.source, 'finished', {
      text: 'answer',
      digest: bridgeHash('answer'),
    });
    f.store.recover(() => false);
    expect(f.store.outgoing(s.request_id, f.source).text).toBe('answer');
  });
});

describe('bounded admission and source-derived dispatch', () => {
  function dispatch(f: ReturnType<typeof fixture>, runtime: BridgeRuntime, wait = 5) {
    return new AgentBridgeDispatch({
      config: () => f.config,
      pairing: () => f.pair,
      store: f.store,
      runtime,
      assertActive: () => undefined,
      reportError: (error) => {
        throw error;
      },
      admissionWaitMs: wait,
      now: () => f.now.value,
    });
  }
  it('records dispatch BEFORE executing and returns actual admission, never reruns duplicate', async () => {
    const f = fixture();
    const s = f.request();
    const execute = vi.fn(async (_record, execution) => {
      expect(f.store.get(s.request_id)?.phase).toBe('dispatching');
      execution.admission({ kind: 'admitted' });
      return { outcome: 'completed' as const, text: 'done' };
    });
    const d = dispatch(f, { preflight: async () => undefined, execute });
    expect((await d.receive(s)).admission.kind).toBe('admitted');
    expect((await d.receive(s)).exchange_id).toBe(s.request_id);
    expect(execute).toHaveBeenCalledTimes(1);
    d.dispose();
  });
  it('returns accepted refusal with exact reason after startup throw and retains failed verdict', async () => {
    const f = fixture();
    const s = f.request();
    const d = dispatch(f, {
      preflight: async () => undefined,
      execute: async () => {
        throw new Error('Multi is serving another chat');
      },
    });
    expect((await d.receive(s)).admission).toEqual({
      kind: 'refused',
      error: 'Multi is serving another chat',
    });
    expect(f.store.get(s.request_id)?.phase).toBe('finished');
    d.dispose();
  });
  it('pending/disconnect does not cancel accepted work; owner dispose does', async () => {
    const f = fixture();
    const s = f.request();
    let taskSignal: AbortSignal | undefined;
    const d = dispatch(f, {
      preflight: async () => undefined,
      execute: async (_r, execution) => {
        taskSignal = execution.signal;
        return new Promise((resolve) =>
          execution.signal.addEventListener(
            'abort',
            () => resolve({ outcome: 'cancelled', text: '' }),
            { once: true },
          ),
        );
      },
    });
    const controller = new AbortController();
    const response = d.receive(s, controller.signal);
    await vi.waitFor(() => expect(taskSignal).toBeDefined());
    controller.abort();
    expect((await response).admission.kind).toBe('pending');
    expect(taskSignal?.aborted).toBe(false);
    d.dispose();
    expect(taskSignal?.aborted).toBe(true);
    expect(f.store.get(s.request_id)?.phase).toBe('unknown');
  });
  it('preserves old local source lineage on a follow-up, rejects caller proofs and unknown provenance', () => {
    const f = fixture();
    const config = {
      ...f.config,
      machine: 'desktop' as const,
      peer: { machine: 'laptop' as const, url: 'http://100.64.0.3:8796' },
      workspace: { id: f.pair.desktop_workspace, root: f.directory },
    };
    const options = {
      context: () => ({ config, pairing: f.pair }),
      custody: () => ({ kind: 'local' as const }),
      label: () => 'Synthetic source',
      store: f.store,
      assertActive: () => undefined,
      now: () => f.now.value,
    };
    const first = createSourceBridgeSend(options, { target: 'forge', text: 'one' }, f.source);
    const id = randomUUID();
    f.store.prepare(first, f.source);
    f.store.acceptedOutgoing(first.request_id, f.source, id);
    const second = createSourceBridgeSend(
      options,
      { target: 'forge', text: 'two', conversation_id: id },
      f.source,
    );
    expect(second.thread.node.thread_id).toBe(first.thread.node.thread_id);
    expect(() =>
      createSourceBridgeSend(
        { ...options, custody: () => ({ kind: 'unknown' }) },
        { target: 'forge', text: 'bad' },
        f.source,
      ),
    ).toThrow('unknown');
  });
  it('blocks sanctioned owner routes on marked work while keeping native readonly operations allowed', () => {
    const f = fixture();
    const marker = markerFor(f.request());
    expect(() => refuseBridgeOwnerAccess(marker, 'notify_user')).toThrow(
      'Bridged work cannot notify',
    );
    expect(() => refuseBridgeOwnerAccess(marker, 'read_file')).not.toThrow();
    expect(() => refuseBridgeOwnerAccess(undefined, 'notify_user')).not.toThrow();
  });
});
