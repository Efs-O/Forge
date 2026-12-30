import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AntigravityDiscovery } from '../../src/agentMesh/state/antigravityDiscovery';
import { fakeCliChild, type FakeCliChildBehaviour } from '../support/fakeCli';

const fake = vi.hoisted(() => ({
  behaviour: undefined as FakeCliChildBehaviour | undefined,
  responder: undefined as ((method: string, id: number) => unknown) | undefined,
  terminateDelayMs: 0,
  terminated: false,
  spawnedArgs: [] as string[][],
  /** Runs inside the spawn call, before its child is handed back. */
  onSpawn: undefined as (() => void) | undefined,
}));

function makeResponsiveChild(): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(child, {
    stdin,
    stdout,
    stderr,
    killed: false,
    pid: 99999,
    kill: () => {
      (child as { killed: boolean }).killed = true;
      stdout.end();
      stderr.end();
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
      return true;
    },
  });
  let buf = '';
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const req = JSON.parse(line) as { id?: number; method: string };
      if (req.id === undefined) continue;
      const payload = fake.responder?.(req.method, req.id);
      if (payload !== undefined) {
        stdout.write(`${JSON.stringify(payload)}\n`);
      }
    }
  });
  return child;
}

vi.mock('../../src/cliAgents/cliProcess', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/cliAgents/cliProcess')>();
  return {
    ...real,
    spawnCliProcess: (options: Parameters<typeof real.spawnCliProcess>[0]) => {
      fake.spawnedArgs.push([...options.args]);
      fake.onSpawn?.();
      if (fake.behaviour) return fakeCliChild(options.executable, fake.behaviour).child;
      return makeResponsiveChild();
    },
    terminateProcessTree: async (child: Parameters<typeof real.terminateProcessTree>[0]) => {
      if (fake.terminateDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, fake.terminateDelayMs));
      }
      child.kill();
      fake.terminated = true;
    },
  };
});

beforeEach(() => {
  fake.behaviour = undefined;
  fake.responder = undefined;
  fake.terminateDelayMs = 0;
  fake.terminated = false;
  fake.spawnedArgs = [];
});

describe('AntigravityDiscovery (agy acp session/list)', () => {
  it('performs initialize then session/list and parses sessions', async () => {
    fake.responder = (method, id) => {
      if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: 1 } };
      if (method === 'session/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            sessions: [
              {
                sessionId: '11111111-1111-4111-8111-111111111111',
                cwd: 'N:\\vs code apps\\Forge',
                title: 'First task',
                updatedAt: '2026-12-18T07:00:00Z',
              },
              {
                sessionId: '22222222-2222-4222-8222-222222222222',
                title: '',
              },
            ],
          },
        };
      }
      return undefined;
    };

    const d = new AntigravityDiscovery({ executable: 'agy', cwd: process.cwd(), timeoutMs: 5000 });
    const sessions = await d.discoverSessions();
    expect(sessions).toEqual([
      {
        sessionId: '11111111-1111-4111-8111-111111111111',
        cwd: 'N:\\vs code apps\\Forge',
        title: 'First task',
        updatedAt: '2026-12-18T07:00:00Z',
      },
      {
        sessionId: '22222222-2222-4222-8222-222222222222',
        title: '22222222-2222-4222-8222-222222222222',
      },
    ]);
  });

  it('rejects when session/list returns an error or unexpected payload', async () => {
    fake.responder = (method, id) => {
      if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: 1 } };
      if (method === 'session/list') {
        return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
      }
      return undefined;
    };
    const d = new AntigravityDiscovery({ executable: 'agy', cwd: process.cwd(), timeoutMs: 5000 });
    await expect(d.discoverSessions()).rejects.toThrow('session/list failed');

    fake.responder = (method, id) => {
      if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: 1 } };
      return { jsonrpc: '2.0', id, result: { wrong: true } };
    };
    await expect(d.discoverSessions()).rejects.toThrow('unexpected payload');
  });

  it('surfaces child exit stderr and enforces timeout and abort', async () => {
    fake.behaviour = {
      stderrText: 'agy binary crashed',
      exit: { code: 1 },
    };
    const d1 = new AntigravityDiscovery({ executable: 'agy', cwd: process.cwd(), timeoutMs: 5000 });
    await expect(d1.discoverSessions()).rejects.toThrow('agy binary crashed');

    fake.behaviour = undefined;
    fake.responder = () => undefined; // never replies
    const d2 = new AntigravityDiscovery({ executable: 'agy', cwd: process.cwd(), timeoutMs: 30 });
    await expect(d2.discoverSessions()).rejects.toThrow('timed out');

    const controller = new AbortController();
    const d3 = new AntigravityDiscovery({
      executable: 'agy',
      cwd: process.cwd(),
      signal: controller.signal,
      timeoutMs: 5000,
    });
    const promise = d3.discoverSessions();
    controller.abort();
    await expect(promise).rejects.toThrow('disposed');
  });

  it('honours an abort that lands between the spawn and the abort listener', async () => {
    // The abort fires inside the spawn call, before the listener is attached.
    // The child answers nothing (no responder), so a missed abort hangs until
    // the 5 s timeout and the rejection is the timeout, not 'disposed'.
    const controller = new AbortController();
    fake.onSpawn = () => controller.abort();
    try {
      const d = new AntigravityDiscovery({
        executable: 'agy',
        cwd: process.cwd(),
        signal: controller.signal,
        timeoutMs: 5000,
      });
      await expect(d.discoverSessions()).rejects.toThrow('disposed');
    } finally {
      fake.onSpawn = undefined;
    }
  });

  it('waits for terminateProcessTree to settle before discoverSessions rejects on timeout', async () => {
    fake.responder = () => undefined;
    fake.terminateDelayMs = 40;
    const d = new AntigravityDiscovery({ executable: 'agy', cwd: process.cwd(), timeoutMs: 15 });
    await expect(d.discoverSessions()).rejects.toThrow('timed out');
    expect(fake.terminated).toBe(true);
  });

  it('passes --app_data_dir before acp only when appDataDir is set', async () => {
    fake.responder = (method, id) => {
      if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: 1 } };
      return { jsonrpc: '2.0', id, result: { sessions: [] } };
    };

    const cli = new AntigravityDiscovery({
      executable: 'agy',
      cwd: process.cwd(),
      argsPrefix: ['--flag'],
      timeoutMs: 5000,
    });
    await cli.discoverSessions();

    const ide = new AntigravityDiscovery({
      executable: 'agy',
      cwd: process.cwd(),
      argsPrefix: ['--flag'],
      appDataDir: 'antigravity',
      timeoutMs: 5000,
    });
    await ide.discoverSessions();

    expect(fake.spawnedArgs).toEqual([
      ['--flag', 'acp'],
      ['--flag', '--app_data_dir', 'antigravity', 'acp'],
    ]);
  });
});
