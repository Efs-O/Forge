import * as fs from 'fs';
import * as path from 'path';
import type { ChildProcess } from 'child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackgroundExecutionManager } from '../../src/tools/BackgroundExecutionManager';
import { ExecutionLedger } from '../../src/tools/backgroundExecutionLedger';
import {
  BackgroundRegistry,
  type BackgroundRegistryDeps,
} from '../../src/tools/backgroundRegistry';

/**
 * 2026-12-12, found while fixing the music run folders: `BackgroundExecutionManager.start`
 * can throw AFTER the child exists — the job keeper refusing it, a handler that refuses
 * it. The media render path caught that error, released its GPU lease and rethrew, so
 * the child kept running with its VRAM while the next render believed the cards were
 * free. The record it left behind was worse: `pruneFinished` and `removeOldestFinished`
 * only ever take finished jobs, so a `'running'` entry that nobody can finish holds one
 * of the 32 slots for the life of the window.
 *
 * These tests pin the three claims of the fix: the child is really gone, the manager is
 * left exactly as it was before the call, and the caller is told a child existed before
 * anything could throw.
 *
 * The throw is driven through `protectProcessTree`, the injected third step of `start`,
 * because that is the one thing between the spawn and a finished record production can
 * refuse. The registry write cannot stand in for it: `registerExecutionPid` hands
 * `registry.register` to `logDetachedRejection`, so a rejection there is logged and the
 * start still succeeds — a sync-throwing registry override would be testing a call site
 * that does not exist.
 */

const root = path.join(process.cwd(), '.test-tmp', 'background-start-failure');
const ledgerDir = path.join(root, 'ledger');

function registryDeps(): BackgroundRegistryDeps {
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

/** The registry seam `abandonFailedStart` drives; this one records what it dropped. */
class RecordingRegistry extends BackgroundRegistry {
  readonly removedIds: string[] = [];

  override remove(entry: { id: string; ownerPid: number }): void {
    this.removedIds.push(entry.id);
  }
}

/** Alive means the OS can still open it: signal 0 asks without disturbing it. */
function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A child that sits there until something kills it. */
const SLEEP_SCRIPT = 'setInterval(() => {}, 9000);';

/** Restored in `afterEach`, so a failing assertion cannot leave the globals patched. */
const restores: Array<() => void> = [];

/** A manager whose job-keeper step refuses the child, and nothing else. */
function managerRefusingTheKeeper(
  registry: RecordingRegistry,
  onRefused: (proc: ChildProcess) => void,
): BackgroundExecutionManager {
  return new BackgroundExecutionManager(
    registry,
    // A ledger of its own, pointed inside the temp folder: production writes
    // `~/.forge/executions/`, and a test that never passes one would leave a
    // record of a job that was never real in the owner's home folder.
    new ExecutionLedger({ directory: ledgerDir }),
    (child) => {
      onRefused(child);
      throw new Error('the job keeper refused the child');
    },
  );
}

describe('background start that throws after the spawn', () => {
  afterEach(() => {
    for (const restore of restores.splice(0)) restore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('kills the child, drops the record, and arms no timer over it', async () => {
    fs.mkdirSync(root, { recursive: true });
    const registry = new RecordingRegistry(root, registryDeps());
    let refusedPid: number | undefined;
    const manager = managerRefusingTheKeeper(registry, (child) => {
      refusedPid = child.pid;
    });
    const before = manager.list().length;
    const armed = vi.spyOn(globalThis, 'setTimeout');
    const cleared = vi.spyOn(globalThis, 'clearTimeout');
    restores.push(
      () => armed.mockRestore(),
      () => cleared.mockRestore(),
    );
    // The pid comes from the manager's own spawn, through the hook it gives the
    // caller, not from a file the child writes: the kill can land first, and then
    // the file never appears and the wait times out on a missing file.
    let spawnedPid: number | undefined;

    await expect(
      manager.start({
        command: process.execPath,
        args: ['-e', SLEEP_SCRIPT],
        cwd: process.cwd(),
        timeoutMs: 60_000,
        onSpawned: (pid) => {
          spawnedPid = pid;
        },
      }),
    ).rejects.toThrow(/the job keeper refused the child/);

    // The hand-off hook runs before the step that can refuse the child, so a caller
    // that owns a folder the child may write into learns a process exists even when
    // the start fails. That is what keeps it from deleting the folder under it.
    expect(spawnedPid, 'the caller was never told a child existed').toBe(refusedPid);
    expect(spawnedPid).toBeTypeOf('number');
    // The timeout belongs to the handlers attached after the keeper step, so this
    // start armed none, and nothing is left to fire over a child already being killed.
    expect(armed.mock.calls.some((call) => call[1] === 60_000)).toBe(false);
    expect(cleared.mock.calls).toHaveLength(0);
    expect(manager.list()).toHaveLength(before);
    expect(registry.removedIds).toHaveLength(1);

    await vi.waitFor(
      () =>
        expect(
          alive(spawnedPid),
          `the child (pid ${String(spawnedPid)}) survived a failed start`,
        ).toBe(false),
      { timeout: 10_000 },
    );
  }, 30_000);

  it('writes no ledger record, since the record is written last', async () => {
    fs.mkdirSync(root, { recursive: true });
    const registry = new RecordingRegistry(root, registryDeps());
    let spawnedPid: number | undefined;
    const manager = managerRefusingTheKeeper(registry, () => undefined);

    await expect(
      manager.start({
        command: process.execPath,
        args: ['-e', SLEEP_SCRIPT],
        cwd: process.cwd(),
        onSpawned: (pid) => {
          spawnedPid = pid;
        },
      }),
    ).rejects.toThrow(/the job keeper refused the child/);

    // Nothing was written, so nothing was removed either: the ledger folder was never
    // created. `registry.remove` still runs, and this records that it did — defensive
    // bookkeeping, since `registerExecutionPid` has not written a registry entry yet
    // when the keeper step refuses, so there is nothing there for it to take away.
    expect(registry.removedIds).toHaveLength(1);
    expect(fs.existsSync(ledgerDir)).toBe(false);
    await vi.waitFor(() => expect(alive(spawnedPid)).toBe(false), { timeout: 10_000 });
  }, 30_000);

  it('takes the child down when the onSpawned hook itself throws', async () => {
    fs.mkdirSync(root, { recursive: true });
    const registry = new RecordingRegistry(root, registryDeps());
    const manager = managerRefusingTheKeeper(registry, () => undefined);
    const before = manager.list().length;
    // This is the post-spawn throw production can reach with nothing injected at all:
    // the hook is caller code, and it runs before the keeper step. The pid arrives as
    // the hook's own argument, so the child is known even though the hook threw.
    let spawnedPid: number | undefined;

    await expect(
      manager.start({
        command: process.execPath,
        args: ['-e', SLEEP_SCRIPT],
        cwd: process.cwd(),
        timeoutMs: 60_000,
        onSpawned: (pid) => {
          spawnedPid = pid;
          throw new Error('the caller refused the child it was handed');
        },
      }),
    ).rejects.toThrow(/the caller refused the child it was handed/);

    // The same cleanup as any other throw after the spawn: the child killed, no record
    // left, the slot given back, and the caller's own error rethrown rather than a
    // half-started job reported as running.
    expect(manager.list()).toHaveLength(before);
    expect(registry.removedIds).toHaveLength(1);
    expect(fs.existsSync(ledgerDir)).toBe(false);
    await vi.waitFor(
      () =>
        expect(
          alive(spawnedPid),
          `the child (pid ${String(spawnedPid)}) survived a hook that threw`,
        ).toBe(false),
      { timeout: 10_000 },
    );
  }, 30_000);
});
