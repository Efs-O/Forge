import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { signalWindowsTree } from '../../src/cliAgents/cliProcess';
import { BackgroundExecutionManager } from '../../src/tools/BackgroundExecutionManager';
import { BackgroundRegistry } from '../../src/tools/backgroundRegistry';
import {
  beginTreeStop,
  finishStoppedTree,
  keeperIsReady,
  protectProcessTree,
  protectedPids,
  releaseProtectedTree,
  shutdownJobKeeper,
  sweepProtectedTree,
  warmWindowsJobKeeper,
} from '../../src/util/windowsJobKeeper';
import { KEEPER_SCRIPT } from '../../src/util/windowsJobKeeperScript';
import { removeTreeWhenFree } from '../support/removeTempTree';

/**
 * The protocol that makes `execution` action "stop" take a command's whole tree on
 * Windows (lab BUG-27). The keeper itself is PowerShell speaking Win32, so the
 * OS half is proved in `WindowsJobObjectKill.test.ts`; what lives here is the
 * ordering the fix depends on, which has to hold on every OS.
 */

let keeperDir = '';
let keeperLog = '';

function keeperLines(): string[] {
  try {
    return fs.readFileSync(keeperLog, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

async function waitForLine(match: RegExp, timeoutMs = 5_000): Promise<string> {
  // real process: the keeper is a separate node process that appends to a real
  // log file, so its lines are read with a bounded poll.
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = keeperLines().find((line) => match.test(line));
    if (hit) return hit;
    if (Date.now() > deadline) {
      throw new Error(`no keeper line matching ${match}; got: ${JSON.stringify(keeperLines())}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A child that stays alive until the test ends it. */
function liveChild(): ChildProcess {
  return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' });
}

async function stopChild(child: ChildProcess): Promise<void> {
  const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill();
  await gone;
}

beforeAll(() => {
  keeperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-job-keeper-'));
  keeperLog = path.join(keeperDir, 'commands.log');
  process.env.FORGE_JOB_KEEPER_CMD = path.join(
    process.cwd(),
    'test',
    'support',
    'fakeJobKeeper.cjs',
  );
  process.env.FORGE_JOB_KEEPER_LOG = keeperLog;
});

afterAll(async () => {
  shutdownJobKeeper();
  delete process.env.FORGE_JOB_KEEPER_CMD;
  delete process.env.FORGE_JOB_KEEPER_LOG;
  // The keeper is a child process that had a file in this folder: Windows will
  // not remove the folder until it is gone, so poll rather than lose the race.
  await removeTreeWhenFree(keeperDir);
});

afterEach(async () => {
  for (const pid of protectedPids()) sweepProtectedTree(pid);
  fs.rmSync(keeperLog, { force: true });
});

describe('the job keeper protocol', () => {
  it('asks for a job the moment a child is protected', async () => {
    const child = liveChild();
    try {
      protectProcessTree(child);
      expect(protectedPids()).toContain(child.pid);
      expect(await tokenFor(child.pid!)).toMatch(/^\d+$/u);
    } finally {
      await stopChild(child);
    }
  }, 20_000);

  it('releases the job when the command exits on its own, so its children live', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60)'], { stdio: 'ignore' });
    protectProcessTree(child);
    const token = await tokenFor(child.pid!);
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    const released = await waitForLine(new RegExp(`^release ${token}$`, 'u'));
    expect(released).toBe(`release ${token}`);
    expect(keeperLines().some((line) => line === `kill ${token}`)).toBe(false);
  }, 20_000);

  it('sweeps with kill semantics, and a later exit does not undo it', async () => {
    const child = liveChild();
    try {
      protectProcessTree(child);
      const token = await tokenFor(child.pid!);
      expect(sweepProtectedTree(child.pid)).toBe(true);
      expect(await waitForLine(new RegExp(`^kill ${token}$`, 'u'))).toBe(`kill ${token}`);
      // The child's own exit event fires the release path; the token is already
      // spent, so nothing must arrive that would undo the kill.
      // absence: the keeper must stay silent after a spent token, and an
      // absence has no event to await — the window is the bound.
      await stopChild(child);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(keeperLines().some((line) => line === `release ${token}`)).toBe(false);
    } finally {
      if (!child.killed) child.kill();
    }
  }, 20_000);

  it('holds the job open between the begin and the finish, so the walk has a parent', async () => {
    const child = liveChild();
    try {
      protectProcessTree(child);
      const token = await tokenFor(child.pid!);
      expect(beginTreeStop(child.pid)).toBe(true);
      // Nothing is closed yet, so the keeper must not have been told to kill:
      // a kill here would take down the parent `taskkill /T` is about to walk.
      // absence: the keeper must say nothing while the stop is half-finished;
      // the window is the bound.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(keeperLines().some((line) => line === `kill ${token}`)).toBe(false);
      expect(protectedPids()).toContain(child.pid as number);
      expect(finishStoppedTree(child.pid)).toBe(true);
      expect(await waitForLine(new RegExp(`^kill ${token}$`, 'u'))).toBe(`kill ${token}`);
      expect(finishStoppedTree(child.pid)).toBe(false);
      // The child's own exit event still reaches the release path; the token is
      // spent, so it must not arrive and undo the kill.
      // absence: as above — silence from a spent token has no event to await.
      await stopChild(child);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(keeperLines().some((line) => line === `release ${token}`)).toBe(false);
    } finally {
      if (!child.killed) child.kill();
    }
  }, 20_000);

  it('releases nothing twice for the same pid', async () => {
    const child = liveChild();
    try {
      protectProcessTree(child);
      protectProcessTree(child);
      const token = await tokenFor(child.pid!);
      expect(keeperLines().filter((line) => line.startsWith('job '))).toHaveLength(1);
      releaseProtectedTree(child.pid);
      releaseProtectedTree(child.pid);
      await waitForLine(new RegExp(`^release ${token}$`, 'u'));
      expect(keeperLines().filter((line) => line === `release ${token}`)).toHaveLength(1);
    } finally {
      await stopChild(child);
    }
  }, 20_000);

  it('retires the keeper once nothing is left protected, so an idle window pays nothing', async () => {
    const savedIdle = process.env.FORGE_JOB_KEEPER_IDLE_MS;
    process.env.FORGE_JOB_KEEPER_IDLE_MS = '40';
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60)'], { stdio: 'ignore' });
    try {
      protectProcessTree(child);
      const token = await tokenFor(child.pid!);
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      await waitForLine(new RegExp(`^release ${token}$`, 'u'));
      expect(await waitForLine(/^quit$/u, 5_000)).toBe('quit');
      expect(protectedPids()).toHaveLength(0);
    } finally {
      if (savedIdle === undefined) delete process.env.FORGE_JOB_KEEPER_IDLE_MS;
      else process.env.FORGE_JOB_KEEPER_IDLE_MS = savedIdle;
      child.kill();
    }
  }, 20_000);

  it('does not retire the keeper while a stop is in flight', async () => {
    // The race the idle check used to lose: a release arms the timer, a later
    // command is protected without clearing it, a stop begins while it is still
    // counting down, and the timer fires mid-`taskkill`. `quit` there makes the
    // keeper release every job it holds with the kill flag cleared first, which
    // is how a stopped command's grandchildren escaped.
    const savedIdle = process.env.FORGE_JOB_KEEPER_IDLE_MS;
    process.env.FORGE_JOB_KEEPER_IDLE_MS = '60';
    const finished = liveChild();
    const stopping = liveChild();
    try {
      protectProcessTree(finished);
      await tokenFor(finished.pid!);
      // A command that ended on its own: this release arms the idle check.
      releaseProtectedTree(finished.pid);
      finished.kill();
      // The next command is protected, and its stop begins with no await in
      // between, so the idle window is still open when the stop starts.
      protectProcessTree(stopping);
      expect(beginTreeStop(stopping.pid)).toBe(true);
      const token = await tokenFor(stopping.pid!);
      // Well past the idle window, with the stop still half-finished.
      // absence: the idle window is a timer inside the separate keeper process,
      // so this test's clock cannot drive it; the window is the bound.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(keeperLines().some((line) => line === 'quit')).toBe(false);
      expect(keeperLines().some((line) => line === `kill ${token}`)).toBe(false);
      expect(finishStoppedTree(stopping.pid)).toBe(true);
      expect(await waitForLine(new RegExp(`^kill ${token}$`, 'u'))).toBe(`kill ${token}`);
      expect(await waitForLine(/^quit$/u, 5_000)).toBe('quit');
    } finally {
      if (savedIdle === undefined) delete process.env.FORGE_JOB_KEEPER_IDLE_MS;
      else process.env.FORGE_JOB_KEEPER_IDLE_MS = savedIdle;
      if (!finished.killed) finished.kill();
      if (!stopping.killed) stopping.kill();
    }
  }, 20_000);

  it('still retires a keeper whose idle check fired while a job was protected', async () => {
    // The idle check is the only timer, so firing it with a job still live used
    // to leave the keeper with no check at all: it held its ~75 MB for the whole
    // window however many commands came and went afterwards.
    const savedIdle = process.env.FORGE_JOB_KEEPER_IDLE_MS;
    process.env.FORGE_JOB_KEEPER_IDLE_MS = '40';
    const child = liveChild();
    try {
      protectProcessTree(child);
      const token = await tokenFor(child.pid!);
      // Well past the idle window, with the command still running.
      // absence: the keeper's idle timer lives in the keeper process, not this
      // one; the window is the bound that it did not quit.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(keeperLines().some((line) => line === 'quit')).toBe(false);
      expect(protectedPids()).toContain(child.pid as number);
      await stopChild(child);
      expect(await waitForLine(new RegExp(`^release ${token}$`, 'u'))).toBe(`release ${token}`);
      expect(await waitForLine(/^quit$/u, 5_000)).toBe('quit');
    } finally {
      if (savedIdle === undefined) delete process.env.FORGE_JOB_KEEPER_IDLE_MS;
      else process.env.FORGE_JOB_KEEPER_IDLE_MS = savedIdle;
      if (!child.killed) child.kill();
    }
  }, 20_000);

  it('forgets a job the keeper refused, so the stop reports there is nothing to close', async () => {
    // BL-104: AssignProcessToJobObject answering 5 leaves the token in the
    // host's bookkeeping, and the stop's second half then reports a job that
    // does not exist. The refusal line must drop the pid instead.
    const saved = process.env.FORGE_JOB_KEEPER_REFUSE_ASSIGN;
    shutdownJobKeeper();
    await vi.waitFor(() => expect(keeperIsReady()).toBe(false), { timeout: 5_000 });
    process.env.FORGE_JOB_KEEPER_REFUSE_ASSIGN = 'all';
    const child = liveChild();
    try {
      protectProcessTree(child);
      // The refusal lands after the job line; once the host has read it, the
      // pid is no longer protected and every stop call reports false.
      await vi.waitFor(() => expect(protectedPids()).not.toContain(child.pid as number), {
        timeout: 5_000,
      });
      expect(beginTreeStop(child.pid)).toBe(false);
      expect(finishStoppedTree(child.pid)).toBe(false);
      expect(sweepProtectedTree(child.pid)).toBe(false);
      expect(protectedPids()).not.toContain(child.pid as number);
    } finally {
      if (saved === undefined) delete process.env.FORGE_JOB_KEEPER_REFUSE_ASSIGN;
      else process.env.FORGE_JOB_KEEPER_REFUSE_ASSIGN = saved;
      await stopChild(child);
      shutdownJobKeeper();
      // Put the answering fake back before the next test needs a live keeper.
      await vi.waitFor(
        async () => {
          await warmWindowsJobKeeper();
          expect(keeperIsReady()).toBe(true);
        },
        { timeout: 15_000 },
      );
    }
  }, 30_000);

  it('retires the keeper after a refusal landed mid-stop, so nothing holds it for the window', async () => {
    // BL-104's leak half: `beginTreeStop` clears the idle timer, and a refusal
    // arriving between the two halves drops the token from `stopping`, so
    // `finishStoppedTree` finds nothing to re-arm. Without the re-arm the
    // keeper holds its ~75 MB for the whole window.
    const savedAssign = process.env.FORGE_JOB_KEEPER_REFUSE_ASSIGN;
    const savedDelay = process.env.FORGE_JOB_KEEPER_REFUSE_DELAY_MS;
    const savedIdle = process.env.FORGE_JOB_KEEPER_IDLE_MS;
    shutdownJobKeeper();
    await vi.waitFor(() => expect(keeperIsReady()).toBe(false), { timeout: 5_000 });
    // The opening shutdown sent `quit` to the keeper it retired, and the fake
    // logs every stdin line — clear the log so the `quit` this test waits for
    // can only be the retirement the re-armed idle check produces.
    fs.rmSync(keeperLog, { force: true });
    process.env.FORGE_JOB_KEEPER_REFUSE_ASSIGN = 'all';
    // The refusal is delayed, so the stop begins with the token still in `jobs`
    // and lands while the token sits in `stopping`.
    process.env.FORGE_JOB_KEEPER_REFUSE_DELAY_MS = '150';
    process.env.FORGE_JOB_KEEPER_IDLE_MS = '40';
    const child = liveChild();
    try {
      protectProcessTree(child);
      expect(beginTreeStop(child.pid)).toBe(true);
      // `protectedPids` covers `stopping` too, so this waits for exactly the
      // moment the delayed refusal is handled and the token leaves both maps.
      await vi.waitFor(() => expect(protectedPids()).not.toContain(child.pid as number), {
        timeout: 5_000,
      });
      expect(finishStoppedTree(child.pid)).toBe(false);
      // The re-armed check must have fired: with nothing held any more, the
      // keeper quits instead of living for the whole window.
      expect(await waitForLine(/^quit$/u, 5_000)).toBe('quit');
      expect(protectedPids()).toHaveLength(0);
    } finally {
      if (savedAssign === undefined) delete process.env.FORGE_JOB_KEEPER_REFUSE_ASSIGN;
      else process.env.FORGE_JOB_KEEPER_REFUSE_ASSIGN = savedAssign;
      if (savedDelay === undefined) delete process.env.FORGE_JOB_KEEPER_REFUSE_DELAY_MS;
      else process.env.FORGE_JOB_KEEPER_REFUSE_DELAY_MS = savedDelay;
      if (savedIdle === undefined) delete process.env.FORGE_JOB_KEEPER_IDLE_MS;
      else process.env.FORGE_JOB_KEEPER_IDLE_MS = savedIdle;
      if (!child.killed) child.kill();
      // No re-warm here: the next test warms its own keeper, and a keeper
      // pre-spawned with the default idle window would not retire inside that
      // test's 5 s wait for `quit`.
      shutdownJobKeeper();
    }
  }, 30_000);

  it('retires a keeper that was warmed and then never given a job', async () => {
    // `warmWindowsJobKeeper` runs before a spawn, so a command that never
    // arrives — or arrives minutes later — used to leave the keeper holding its
    // ~75 MB for the whole window: only a release or a stop armed the idle check.
    const savedIdle = process.env.FORGE_JOB_KEEPER_IDLE_MS;
    process.env.FORGE_JOB_KEEPER_IDLE_MS = '40';
    try {
      await warmWindowsJobKeeper();
      expect(keeperIsReady()).toBe(true);
      expect(await waitForLine(/^quit$/u, 5_000)).toBe('quit');
      expect(protectedPids()).toHaveLength(0);
    } finally {
      if (savedIdle === undefined) delete process.env.FORGE_JOB_KEEPER_IDLE_MS;
      else process.env.FORGE_JOB_KEEPER_IDLE_MS = savedIdle;
    }
  }, 20_000);

  it('skips a child whose pid is not there, instead of starting a keeper for it', () => {
    // A stubbed spawn reports a pid that never existed. Asking the keeper to
    // protect it costs a PowerShell and a Win32 error for nothing.
    const stub = { pid: 2_100_000, once: () => stub } as unknown as ChildProcess;
    protectProcessTree(stub);
    expect(protectedPids()).not.toContain(2_100_000);
  });

  it('leaves the pid unprotected when there is no keeper to talk to', () => {
    if (process.platform === 'win32') return; // Windows always has PowerShell.
    const saved = process.env.FORGE_JOB_KEEPER_CMD;
    delete process.env.FORGE_JOB_KEEPER_CMD;
    const child = liveChild();
    try {
      protectProcessTree(child);
      expect(protectedPids()).not.toContain(child.pid);
    } finally {
      if (saved !== undefined) process.env.FORGE_JOB_KEEPER_CMD = saved;
      child.kill();
    }
  });
});

/** A `taskkill` child that answers with this exit code on the next tick. */
function fakeTaskkill(exitCode: number): ChildProcess {
  return {
    once: (event: string, fn: (arg?: unknown) => void) => {
      if (event === 'exit') setTimeout(() => fn(exitCode), 0);
      return fakeTaskkill(exitCode) as unknown as ChildProcess;
    },
  } as unknown as ChildProcess;
}

describe('the warm-up a stoppable command waits for', () => {
  it('comes back once the keeper can create a job, without waiting its ceiling', async () => {
    const started = Date.now();
    await warmWindowsJobKeeper();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(keeperIsReady()).toBe(true);
    // And a command protected after the warm-up is in a job the keeper holds,
    // which is the whole point: the assignment lands before the first fork.
    const child = liveChild();
    try {
      protectProcessTree(child);
      expect(await tokenFor(child.pid!)).toMatch(/^\d+$/u);
    } finally {
      await stopChild(child);
    }
  });

  it('gives up rather than blocking a command when the keeper never answers', async () => {
    const saved = process.env.FORGE_JOB_KEEPER_CMD;
    const silent = path.join(process.cwd(), '.test-tmp', 'silent-keeper.cjs');
    fs.mkdirSync(path.dirname(silent), { recursive: true });
    // Silent: it never prints `ready`. It still quits when its stdin closes, so
    // `shutdownJobKeeper` can get rid of it and the next test gets a real fake.
    fs.writeFileSync(
      silent,
      'setInterval(() => {}, 500);\n' +
        'process.stdin.resume();\n' +
        "process.stdin.on('end', () => process.exit(0));\n" +
        "process.stdin.on('error', () => process.exit(0));\n",
    );
    shutdownJobKeeper();
    await vi.waitFor(() => expect(keeperIsReady()).toBe(false), { timeout: 5_000 });
    process.env.FORGE_JOB_KEEPER_CMD = silent;
    try {
      const started = Date.now();
      await warmWindowsJobKeeper();
      const waited = Date.now() - started;
      // The ceiling is 3 s: a broken keeper delays one command, it never hangs
      // one, and the stop keeps its taskkill fallback either way.
      expect(waited).toBeGreaterThanOrEqual(2_500);
      expect(waited).toBeLessThan(8_000);
    } finally {
      process.env.FORGE_JOB_KEEPER_CMD = saved;
      shutdownJobKeeper();
      fs.rmSync(silent, { force: true });
      // Put the logging keeper back before the next test in this file needs it:
      // the silent one is dying, and a keeper that answers is what the later
      // assertions read from the log.
      await vi.waitFor(
        async () => {
          await warmWindowsJobKeeper();
          expect(keeperIsReady()).toBe(true);
        },
        { timeout: 15_000 },
      );
    }
  }, 30_000);

  /**
   * The shape that made the warm-up above finish 2.5 s early in a full suite run
   * on 2026-11-15 (`expected 471 to be greater than or equal to 2500`): a keeper
   * that had been told to quit was still alive, its late `ready` line landed
   * after a replacement had been spawned, and it marked the replacement ready
   * before that one had compiled. The command that spawned next had no job to
   * join, which is the leak the warm-up exists to prevent.
   */
  it('ignores a ready line from a keeper it has already replaced', async () => {
    const saved = process.env.FORGE_JOB_KEEPER_READY_DELAY_MS;
    shutdownJobKeeper();
    await vi.waitFor(() => expect(keeperIsReady()).toBe(false), { timeout: 5_000 });
    const first = liveChild();
    const second = liveChild();
    try {
      // A answers late, so it is still writing when it is retired.
      process.env.FORGE_JOB_KEEPER_READY_DELAY_MS = '250';
      protectProcessTree(first);
      shutdownJobKeeper();
      await stopChild(first);
      // B is told never to answer within the test, so any `ready` from here on
      // can only have come from the retired keeper.
      process.env.FORGE_JOB_KEEPER_READY_DELAY_MS = '60000';
      protectProcessTree(second);
      // absence: B never answers, so any `ready` from here on can only have
      // come from the retired keeper — an absence, bounded by this window.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(keeperIsReady(), 'a retired keeper marked the fresh one ready').toBe(false);
      const started = Date.now();
      await warmWindowsJobKeeper();
      // It waited its ceiling for B, rather than believing A on its behalf.
      expect(Date.now() - started).toBeGreaterThanOrEqual(2_500);
    } finally {
      if (saved === undefined) delete process.env.FORGE_JOB_KEEPER_READY_DELAY_MS;
      else process.env.FORGE_JOB_KEEPER_READY_DELAY_MS = saved;
      await stopChild(second);
      shutdownJobKeeper();
      // The logging keeper answers at once, so the next test gets a live one.
      await vi.waitFor(
        async () => {
          await warmWindowsJobKeeper();
          expect(keeperIsReady()).toBe(true);
        },
        { timeout: 15_000 },
      );
    }
  }, 30_000);

  it('returns at once where there is no keeper to start', async () => {
    if (process.platform === 'win32') return; // Windows always has PowerShell.
    const saved = process.env.FORGE_JOB_KEEPER_CMD;
    delete process.env.FORGE_JOB_KEEPER_CMD;
    try {
      await expect(warmWindowsJobKeeper()).resolves.toBeUndefined();
    } finally {
      if (saved !== undefined) process.env.FORGE_JOB_KEEPER_CMD = saved;
    }
  });
});

describe('the Windows stop path', () => {
  it('spends the job before taskkill and closes it only after taskkill returns', () => {
    const order: string[] = [];
    const killer = fakeTaskkill(0);
    const proc = {
      pid: 4242,
      kill: () => {
        order.push('proc.kill');
        return true;
      },
    } as unknown as ChildProcess;

    signalWindowsTree(proc, () => order.push('done'), {
      beginStop: (pid) => {
        order.push(`begin ${String(pid)}`);
        return true;
      },
      finishStop: (pid) => {
        order.push(`kill ${String(pid)}`);
        return true;
      },
      spawnTaskkill: (pid) => {
        order.push(`taskkill ${String(pid)}`);
        return killer;
      },
      settle: (done) =>
        setTimeout(() => {
          order.push('settle');
          done();
        }, 0),
    });

    // Closing the job before the walk is the bug: the kernel takes the recorded
    // parent with it, and the MSYS2 grandchild whose forker had already exited
    // is unreachable by parent link (lab BUG-27, caught by StopExecutionTree).
    expect(order).toEqual(['begin 4242', 'taskkill 4242']);
    return new Promise<void>((resolve) =>
      setTimeout(() => {
        expect(order).toEqual(['begin 4242', 'taskkill 4242', 'kill 4242', 'settle', 'done']);
        resolve();
      }, 50),
    );
  });

  it('still closes the job when taskkill reports failure', async () => {
    const killed: string[] = [];
    const killer = fakeTaskkill(1);
    const proc = {
      pid: 7,
      kill: () => {
        killed.push('proc.kill');
        return true;
      },
    } as unknown as ChildProcess;

    await new Promise<void>((resolve) =>
      signalWindowsTree(proc, resolve, {
        beginStop: vi.fn(),
        finishStop: vi.fn(),
        spawnTaskkill: () => killer,
        settle: (done) => setTimeout(done, 0),
      }),
    );
    expect(killed).toEqual(['proc.kill']);
  });

  it('closes the job when taskkill cannot start at all', async () => {
    const closed: Array<number | undefined> = [];
    const killer = {
      once: (event: string, fn: (arg?: unknown) => void) => {
        if (event === 'error') setTimeout(() => fn(new Error('ENOENT')), 0);
        return killer as unknown as ChildProcess;
      },
    } as unknown as ChildProcess;
    const proc = { pid: 9, kill: () => true } as unknown as ChildProcess;

    await new Promise<void>((resolve) =>
      signalWindowsTree(proc, resolve, {
        beginStop: vi.fn(),
        finishStop: (pid) => {
          closed.push(pid);
          return true;
        },
        spawnTaskkill: () => killer,
        settle: (done) => setTimeout(done, 0),
      }),
    );
    expect(closed).toEqual([9]);
  });
});

// The keeper's `kill <token>` line is what a stop sends, and only a Windows stop
// sends it: `terminateProcessTree` runs the job-object half (`signalWindowsTree`,
// which is where `beginTreeStop`/`finishStoppedTree` live) behind
// `process.platform === 'win32'`. On POSIX the child's own exit event is what
// reaches the keeper, and it says `release`. The ordering this file exists to pin
// is still proved on every OS by the faked-deps tests above.
describe.skipIf(process.platform !== 'win32')('a background execution', () => {
  it('is protected while it runs and swept when it is stopped', async () => {
    const root = path.join(process.cwd(), '.test-tmp', 'job-guard');
    fs.mkdirSync(root, { recursive: true });
    const registry = new BackgroundRegistry(root, {
      isAlive: () => true,
      processStartMsAsync: async () => 1234,
      killTree: async () => {},
      owner: { pid: process.pid, startedAt: 1234 },
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
    });
    const manager = new BackgroundExecutionManager(registry);
    const started = await manager.start({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 30_000)'],
      cwd: process.cwd(),
    });
    try {
      expect(protectedPids()).toContain(started.pid);
      const token = await tokenFor(started.pid!);
      await manager.stop(started.id);
      expect(await waitForLine(new RegExp(`^kill ${token}$`, 'u'))).toBe(`kill ${token}`);
    } finally {
      await manager.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});

/** The token the module gave this pid, recovered from the recorded `job` line. */
async function tokenFor(pid: number): Promise<string> {
  // The first line of a test waits for a cold keeper process start, which a
  // loaded full CI can push past the 5 s default; the tests themselves allow 20 s.
  const line = await waitForLine(new RegExp(`^job \\d+ ${String(pid)}$`, 'u'), 15_000);
  return line.split(' ')[1]!;
}

/**
 * Two lines of the keeper script itself are load-bearing, and the OS-level arm
 * in `WindowsJobObjectKill.test.ts` can only show them by failing slowly:
 *
 *  - It warms the P/Invoke path before it says `ready`. Measured 2026-11-15: the
 *  first `job` line a fresh keeper ever handled lost the race with Git Bash's
 *  forker — 1 of 10 tries in isolation, 0 of 40 once the keeper creates and
 *  releases a job for its own pid first — so the first command a window protects
 *  still leaked its grandchild, which is what the warm-up exists to prevent.
 *  - The report line tests `$reply`. Written as a bare `reply`, PowerShell ran it
 *  as a command instead of testing the variable, so every `err …` report the
 *  script exists to emit was thrown away and a job that was never created stayed
 *  invisible: the one symptom the protocol was designed to report.
 */
describe('the keeper script itself', () => {
  it('warms its first job before it says ready', () => {
    const warm = KEEPER_SCRIPT.indexOf("[ForgeJobKeeper]::Handle('job warm ' + $PID)");
    const ready = KEEPER_SCRIPT.indexOf("[Console]::Out.WriteLine('ready')");
    expect(warm).toBeGreaterThan(-1);
    expect(ready).toBeGreaterThan(warm);
    expect(KEEPER_SCRIPT).toContain("[ForgeJobKeeper]::Handle('release warm')");
  });

  it('tests the reply variable, so a keeper report is not thrown away', () => {
    expect(KEEPER_SCRIPT).toContain('if ($reply) { [Console]::Out.WriteLine($reply) }');
  });
});
