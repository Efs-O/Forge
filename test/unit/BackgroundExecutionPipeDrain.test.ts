import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackgroundExecutionManager } from '../../src/tools/BackgroundExecutionManager';

// The parent process the command runs: it starts a child that inherits the
// output pipes and never exits, prints the child's pid, and exits 0 — the
// leftover-child shape 1b136ec1 fixed for the foreground runner. BL-111 is the
// background twin: the manager keyed completion on `close`, which waits for
// that child, so with no named timer the job stayed 'running' for good.
const PARENT = [
  "const { spawn } = require('child_process');",
  "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit', detached: true, windowsHide: true });",
  "console.log('child=' + child.pid);",
  'child.unref();',
  'process.exit(0);',
].join('\n');

describe('background execution pipe drain', () => {
  let manager: BackgroundExecutionManager;
  let childPid: number | undefined;

  beforeEach(() => {
    manager = new BackgroundExecutionManager();
    childPid = undefined;
  });

  afterEach(async () => {
    if (childPid !== undefined) {
      try {
        process.kill(childPid);
      } catch {
        // already gone
      }
    }
    await manager.dispose();
  });

  /** Start the leftover-child command and capture the child's pid from stdout. */
  async function startLeftover(timeoutMs?: number): Promise<string> {
    const start = await manager.start({
      command: process.execPath,
      args: ['-e', PARENT],
      cwd: process.cwd(),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    const observed = await manager.observe(start.id, 2_000, 0, 0);
    childPid = Number(/child=(\d+)/u.exec(observed.stdout)?.[1]);
    return start.id;
  }

  it('completes when the shell exits even though a child it left holds the pipes', async () => {
    const id = await startLeftover();
    await vi.waitFor(
      () => {
        expect(manager.list().find((item) => item.id === id)?.status).toBe('completed');
      },
      { timeout: 10_000 },
    );
    expect(childPid).toBeGreaterThan(0);
    // Still alive: the job finished without killing the tree.
    expect(() => process.kill(childPid ?? 0, 0)).not.toThrow();
  }, 30_000);

  it('completes rather than times out when a named timer fires after the shell exited', async () => {
    // The drain finishes the job about 1 s after the shell's exit, long before
    // the 3 s timer, so the report is the shell's own outcome (BL-111: on
    // Windows the timer's kill could not reach the orphaned child either).
    const id = await startLeftover(3_000);
    await vi.waitFor(
      () => {
        expect(manager.list().find((item) => item.id === id)?.status).toBe('completed');
      },
      { timeout: 10_000 },
    );
    const observation = await manager.observe(id, 0, 0, 0);
    expect(observation.exitCode).toBe(0);
    expect(observation.error).toBeUndefined();
  }, 30_000);

  it('reports terminated with the timeout error when the timer fires while the command runs', async () => {
    const start = await manager.start({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: process.cwd(),
      timeoutMs: 2_000,
    });
    await vi.waitFor(
      () => {
        expect(manager.list().find((item) => item.id === start.id)?.status).toBe('terminated');
      },
      { timeout: 10_000 },
    );
    const observation = await manager.observe(start.id, 0, 0, 0);
    expect(observation.error).toContain('execution timed out');
  }, 30_000);
});
