import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackgroundExecutionManager } from '../../src/tools/BackgroundExecutionManager';
import {
  BackgroundRegistry,
  type BackgroundRegistryDeps,
} from '../../src/tools/backgroundRegistry';

/**
 * 2026-12-12, found while fixing the music run folders: `BackgroundExecutionManager.start`
 * can throw AFTER the child exists — the job keeper refusing it, a registry or handler
 * that refuses it. The media render path caught that error, released its GPU lease and
 * rethrew, so the child kept running with its VRAM while the next render believed the
 * cards were free. The record it left behind was worse: `pruneFinished` and
 * `removeOldestFinished` only ever take finished jobs, so a `'running'` entry that
 * nobody can finish holds one of the 32 slots for the life of the window.
 *
 * These tests pin the two claims of the fix: the child is really gone, and the manager
 * is left exactly as it was before the call.
 */

const root = path.join(process.cwd(), '.test-tmp', 'background-start-failure');

function deps(): BackgroundRegistryDeps {
  return {
    isAlive: () => true,
    processStartMsAsync: async () => 1234,
    killTree: async () => {},
    owner: { pid: process.pid, startedAt: 1234 },
    error: () => undefined,
    warn: () => undefined,
    info: () => undefined,
  };
}

/** The registry seam `registerExecutionPid` drives; this one refuses every write. */
class RejectingRegistry extends BackgroundRegistry {
  readonly removedIds: string[] = [];

  override register(): Promise<void> {
    throw new Error('registry write failed');
  }

  override remove(entry: { id: string; ownerPid: number }): void {
    this.removedIds.push(entry.id);
  }
}

/** Alive means the OS can still open it: signal 0 asks without disturbing it. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A child that records its own pid and then sits there until something kills it. */
const SLEEP_SCRIPT = [
  'require("fs").writeFileSync(process.env.FORGE_TEST_PIDFILE, String(process.pid));',
  'setInterval(() => {}, 9000);',
].join('\n');

describe('background start that throws after the spawn', () => {
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('kills the child and restores the execution count', async () => {
    fs.mkdirSync(root, { recursive: true });
    const pidFile = path.join(root, 'child.pid');
    const registry = new RejectingRegistry(root, deps());
    const manager = new BackgroundExecutionManager(registry);
    const before = manager.list().length;
    const armed = vi.spyOn(globalThis, 'setTimeout');
    const cleared = vi.spyOn(globalThis, 'clearTimeout');

    expect(() =>
      manager.start({
        command: process.execPath,
        args: ['-e', SLEEP_SCRIPT],
        cwd: process.cwd(),
        env: { FORGE_TEST_PIDFILE: pidFile },
        timeoutMs: 60_000,
      }),
    ).toThrow(/registry write failed/);

    // The timeout armed before the throw is cleared with the record, not left to
    // fire over a child that is already being killed.
    const armedIndex = armed.mock.calls.findIndex((call) => call[1] === 60_000);
    expect(armedIndex).toBeGreaterThanOrEqual(0);
    const armedTimer = armed.mock.results[armedIndex]?.value;
    expect(cleared.mock.calls.some((call) => call[0] === armedTimer)).toBe(true);
    expect(manager.list()).toHaveLength(before);
    expect(registry.removedIds).toHaveLength(1);

    await vi.waitFor(
      () => {
        const pid = Number(fs.readFileSync(pidFile, 'utf8'));
        expect(alive(pid), `the child (pid ${pid}) survived a failed start`).toBe(false);
      },
      { timeout: 10_000 },
    );
    cleared.mockRestore();
    armed.mockRestore();
  }, 30_000);

  it('leaves the ledger untouched, since the record is written last', async () => {
    fs.mkdirSync(root, { recursive: true });
    const pidFile = path.join(root, 'second-child.pid');
    const registry = new RejectingRegistry(root, deps());
    const manager = new BackgroundExecutionManager(registry);
    expect(() =>
      manager.start({
        command: process.execPath,
        args: ['-e', SLEEP_SCRIPT],
        cwd: process.cwd(),
        env: { FORGE_TEST_PIDFILE: pidFile },
      }),
    ).toThrow(/registry write failed/);
    // Nothing was written, so nothing was removed either: the only durable trace a
    // failed start may leave is the registry entry, and that one is dropped.
    expect(registry.removedIds).toHaveLength(1);
    expect(fs.readdirSync(root).filter((name) => name.endsWith('.json'))).toEqual([]);
    await vi.waitFor(() => expect(alive(Number(fs.readFileSync(pidFile, 'utf8')))).toBe(false), {
      timeout: 10_000,
    });
  }, 30_000);
});
