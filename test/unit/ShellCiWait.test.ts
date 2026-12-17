import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyCiWait,
  buildCiWaitSpawn,
  ciLockHolderIsLive,
  ciWaitNote,
  isHeavyShellCommand,
  readCiLockFile,
  shouldWaitForCiLock,
  waitForCiLock,
  type CiLockProbe,
} from '../../src/tools/shellCiWait';
import { CI_WAIT_WRAPPER_SOURCE } from '../../src/tools/ciWaitWrapperSource';
import { osProcessStartMs } from '../../src/agentMesh/state/hostIdentity';

let dir: string;
let lockPath: string;

/**
 * This process's real start time, read ONCE. `osProcessStartMs` shells out to
 * PowerShell, and the liveness probe calls it on every lock poll: measured under
 * a loaded full-suite run that cost seconds per poll and put four tests in this
 * file over the 5 s cap. The value cannot change while the test process lives, so
 * reading it at collection is the same answer for less machine cost.
 */
const SELF_START_MS = osProcessStartMs(process.pid);

function writeLock(record: Record<string, unknown>): void {
  writeFileSync(lockPath, JSON.stringify(record));
}

function liveLock(command = 'npm run ci'): Record<string, unknown> {
  return {
    pid: process.pid,
    childPid: null,
    token: 'tok',
    cwd: 'N:/x',
    command,
    started: new Date().toISOString(),
    // The holder is this test process, so the record carries its REAL start
    // time, as `ci-lock.mjs` writes it — not the lock-acquisition time, which
    // would look like a recycled pid once the worker has run past the
    // 2-second tolerance.
    startedAt: SELF_START_MS ?? Date.now(),
  };
}

/** Run the background wrapper and resolve with its exit code and output. */

/** The bytes `ps -p <pid> -o lstart=` writes under LC_ALL=C, handed to the
 *  wrapper in place of the real probe so its macOS branch runs on every
 *  platform (BL-102). */
const PS_START_LINE = 'Sun Dec 13 23:14:15 2026\n';

/** Run the wait wrapper as `shellCiWait.ts` runs it, with `process.platform`
 *  pinned to darwin and `execFileSync` answering `ps` with `PS_START_LINE`. */
function runDarwinWrapper(record: Record<string, unknown>): {
  status: number | null;
  stdout: string;
} {
  writeLock(record);
  const prelude =
    "Object.defineProperty(process, 'platform', { value: 'darwin' });" +
    'const __cp = require("child_process");' +
    '__cp.execFileSync = function () { return process.env.FORGE_FAKE_PS_START; };';
  const source = CI_WAIT_WRAPPER_SOURCE.replace("'use strict';", "'use strict';" + prelude);
  return spawnSync(process.execPath, ['-e', source], {
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      FORGE_CI_LOCK_PATH: lockPath,
      FORGE_FAKE_PS_START: PS_START_LINE,
      FORGE_CI_WAIT_PAYLOAD: JSON.stringify({
        command: process.execPath,
        args: ['-e', 'console.log("CHILD RAN")'],
        limitMs: 2_000,
        pollMs: 200,
      }),
    },
  }) as { status: number | null; stdout: string };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ci-wait-test-'));
  lockPath = join(dir, 'forge-ci.lock');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the wait wrapper on macOS (BL-102)', () => {
  it('takes over a lock whose holder pid was recycled, instead of waiting the limit', () => {
    // The record says the holder started long before `ps` says this pid did, so
    // the run that wrote the lock is gone. Without a macOS probe the start time
    // read as unknown, "unknown" meant "not recycled", and the job waited the
    // whole bound while the in-window reader freed the same lock at once.
    const run = runDarwinWrapper({
      ...liveLock(),
      startedAt: Date.parse('Mon Dec  7 09:05:01 2026'),
    });
    expect(run.stdout).toContain('CHILD RAN');
    expect(run.status).toBe(0);
  });

  it('still waits when the start time `ps` reports matches the record', () => {
    const run = runDarwinWrapper({ ...liveLock(), startedAt: Date.parse(PS_START_LINE) });
    expect(run.stdout).toContain('ci-wait refused');
    expect(run.status).toBe(75);
  });
});

describe('isHeavyShellCommand — whole-token match, decided before running', () => {
  it('classifies vitest, tsc, eslint and the npm run gates heavy', () => {
    for (const command of [
      'npx vitest run test/unit/x.test.ts',
      'vitest',
      'npx tsc --noEmit',
      'npx eslint src/a.ts',
      'npm run test',
      'npm run lint',
      'npm run type-check',
      'npm run check:changed',
    ]) {
      expect(isHeavyShellCommand(command), command).toBe(true);
    }
  });

  it('excludes check:push — it reads git and the CI proof, so it waits no suite', () => {
    // The owner's own push gate never waited on the lock in their terminal
    // (`.githooks/pre-push` -> `check-push.mjs`), and queueing it behind a
    // 20-minute suite only delays the push. Every other check:* stays heavy.
    expect(isHeavyShellCommand('npm run check:push')).toBe(false);
    expect(isHeavyShellCommand('npm check:push')).toBe(false);
    expect(shouldWaitForCiLock('npm run check:push', {})).toBe(false);
    for (const command of ['npm run check:changed', 'npm run check:owners', 'npm test']) {
      expect(isHeavyShellCommand(command), command).toBe(true);
    }
    // A chain that also carries a heavy token is still heavy.
    expect(isHeavyShellCommand('npm run check:push && npx vitest run')).toBe(true);
  });

  it('excludes npm run ci — ci-lock.mjs already waits for it', () => {
    expect(isHeavyShellCommand('npm run ci')).toBe(false);
    // A chain that also carries a heavy token is still heavy.
    expect(isHeavyShellCommand('npm run ci && npx vitest run')).toBe(true);
  });

  it('does not unwrap the ci-lock.mjs wrapper — it already waited for the lock', () => {
    // `segmentPrograms()` feeds the heavy check; a command wrapped in the lock
    // script holds the lock itself, and unwrapping here would queue the lane
    // behind a second wait. GATE MATCHING unwraps the wrapper
    // (`shellProgramPosition.ts`); the heavy check must not.
    expect(isHeavyShellCommand('node scripts/ci-lock.mjs npx vitest run')).toBe(false);
    expect(isHeavyShellCommand('node scripts/ci-lock.mjs npm run type-check')).toBe(false);
    expect(isHeavyShellCommand('./scripts/ci-lock.mjs npm run ci')).toBe(false);
    // A chain that also carries a heavy token OUTSIDE the wrapper is heavy.
    expect(isHeavyShellCommand('node scripts/ci-lock.mjs npm run ci && npx vitest run')).toBe(true);
  });

  it('never marks a command that only names a gate program in its arguments', () => {
    // The false positive this answers: `rg -n vitest src` runs no gate, and a
    // read-only search that waits on someone else's build lock is worse than
    // the clash the wait prevents. Only the PROGRAM of a segment counts.
    for (const command of [
      'rg -n vitest src',
      'grep -rn eslint test',
      'git commit -m "run vitest first"',
      'cat docs/plans/vitest-notes.md',
      'npm run ci',
      'npm ci',
      'ls -la',
      // BL-099: an alternation inside quotes is part of the pattern. Splitting
      // on the `|` there left `tsc` as a segment program and this search waited
      // on another lane's build lock for up to 45 minutes.
      'rg -n "vitest|tsc" src',
      "rg -n 'vitest|tsc' test",
      'rg -n "check:changed|vitest" docs',
      'grep -rn "eslint|prettier" src',
      'rg -n "a; b" src',
      'rg -n "&& tsc" src',
    ]) {
      expect(isHeavyShellCommand(command), command).toBe(false);
    }
  });

  it('still sees a heavy program that follows a quoted pattern', () => {
    // The quote must not swallow the real operator after it.
    expect(isHeavyShellCommand('rg -n "vitest|tsc" src && npx tsc --noEmit')).toBe(true);
    expect(isHeavyShellCommand('rg -n "vitest|tsc" src; npx vitest run')).toBe(true);
    expect(isHeavyShellCommand('rg -n "vitest|tsc" src | wc -l')).toBe(false);
  });

  it('finds the gate program behind an introducer, a flag, or a chain', () => {
    for (const command of [
      'npx --no-install vitest run',
      'time npx tsc --noEmit',
      'cd "/n/vs code apps/Forge" && npx vitest run',
      'npm test',
      // An environment setting for one run is not the program.
      'FOO=1 npx vitest run',
      'env FOO=1 vitest run',
      // A Windows path separator is not an escape: the basename still counts.
      '.\\node_modules\\.bin\\vitest run',
      'V:\\tools\\tsc --noEmit',
    ]) {
      expect(isHeavyShellCommand(command), command).toBe(true);
    }
  });

  it('treats an escaped operator as part of the word, not as a split', () => {
    // `vitest\|tsc` is one argument to rg; `"...\"..."` continues the pattern.
    expect(isHeavyShellCommand('rg -n vitest\\|tsc src')).toBe(false);
    expect(isHeavyShellCommand('rg -n "foo\\"|tsc" src')).toBe(false);
    // An escaped space makes one oddball token; it still runs no gate.
    expect(isHeavyShellCommand('rg\\ -n vitest src')).toBe(false);
  });

  it('never marks a plain ls, and the undeclared skip stays on the command text', () => {
    expect(isHeavyShellCommand('ls -la')).toBe(false);
    expect(isHeavyShellCommand('git status')).toBe(false);
    expect(shouldWaitForCiLock('ls -la', {})).toBe(false);
  });

  it('does not wait inside a lock-holding parent or on GitHub Actions', () => {
    expect(shouldWaitForCiLock('npx vitest run', { FORGE_CI_LOCK_HELD: 'tok' })).toBe(false);
    expect(shouldWaitForCiLock('npx vitest run', { GITHUB_ACTIONS: 'true' })).toBe(false);
    expect(shouldWaitForCiLock('npx vitest run', {})).toBe(true);
  });
});

describe('readCiLockFile', () => {
  it('reads a record, null for no file, unreadable for garbage', () => {
    expect(readCiLockFile(join(dir, 'missing.lock'))).toBeNull();
    writeLock(liveLock());
    expect(readCiLockFile(lockPath)).toMatchObject({ token: 'tok' });
    writeFileSync(lockPath, '{{{ not json');
    expect(readCiLockFile(lockPath)).toBe('unreadable');
  });
});

describe('ciLockHolderIsLive — dead and recycled holders are free', () => {
  it('treats a gone holder pid as free', async () => {
    const lock = { ...liveLock(), pid: 999_999, childPid: 999_998 };
    expect(await ciLockHolderIsLive(lock, { isAlive: () => false })).toBe(false);
  });

  it('treats a live pid whose recorded start time no longer matches as recycled', async () => {
    const lock = { ...liveLock(), startedAt: Date.now() - 3_600_000 };
    // The pid is alive, but the OS says it started minutes ago, not an hour ago.
    expect(
      await ciLockHolderIsLive(lock, {
        isAlive: () => true,
        processStartMsAsync: async () => Date.now() - 1_000,
      }),
    ).toBe(false);
    // A still-running child keeps the lock even when the wrapper was recycled.
    expect(
      await ciLockHolderIsLive(
        { ...lock, childPid: 4242 },
        {
          isAlive: (pid: number) => pid === 4242,
          processStartMsAsync: async () => Date.now() - 1_000,
        },
      ),
    ).toBe(true);
  });

  it('treats a live child whose recorded start time no longer matches as recycled', async () => {
    // 2026-12-14: the dead run's childPid belonged to the next run's own shell,
    // so that run waited on itself. The writer is gone; the child number lives on
    // in a process that started long after the record was written.
    const lock = {
      ...liveLock(),
      pid: 999_999,
      childPid: 4242,
      childStartedAt: Date.now() - 3_600_000,
    };
    const probe = (childStart: number | undefined) => ({
      isAlive: (pid: number) => pid === 4242,
      processStartMsAsync: async () => childStart,
    });
    expect(await ciLockHolderIsLive(lock, probe(Date.now() - 1_000))).toBe(false);
    // The same child, inside the tolerance, still holds the lock.
    expect(await ciLockHolderIsLive(lock, probe(lock.childStartedAt + 500))).toBe(true);
    // An unreadable start time is unprovable and keeps it.
    expect(await ciLockHolderIsLive(lock, probe(undefined))).toBe(true);
  });

  it('keeps a holder whose start time cannot be read (unprovable death)', async () => {
    const lock = { ...liveLock(), startedAt: Date.now() - 3_600_000 };
    expect(
      await ciLockHolderIsLive(lock, {
        isAlive: () => true,
        processStartMsAsync: async () => undefined,
      }),
    ).toBe(true);
  });
});

describe('waitForCiLock — the foreground wait', () => {
  /** The seams every case here fakes. The holder is this test process, so the
   *  liveness answer is fixed, and the notice is swallowed unless the case
   *  reads it. Options and probe are separate arguments on purpose: a caller
   *  configures the wait, and only a test injects the seams. */
  const probe = (log?: (line: string) => void): CiLockProbe => ({
    isAlive: () => true,
    processStartMsAsync: async () => SELF_START_MS,
    log: log ?? (() => undefined),
  });

  it('waits while a live holder holds the lock and returns when it frees', async () => {
    writeLock(liveLock());
    const waited = waitForCiLock({ lockPath, pollMs: 5 }, probe());
    // Free the lock a few polls later, as the holder's exit would.
    setTimeout(() => rmSync(lockPath, { force: true }), 30);
    const result = await waited;
    expect(result.waitedMs).toBeGreaterThanOrEqual(0);
    expect(result.waited).toBe(true);
  });

  it('says nothing was waited for when no one holds the lock', async () => {
    // BL-101: the note in the tool result hangs off this flag. Measuring
    // `waitedMs` alone cannot tell "sat behind a build" from "read a missing
    // file", and 47 of 48 calls on 2026-12-14 printed "waited 0 s".
    const result = await waitForCiLock({ lockPath, pollMs: 5 }, probe());
    expect(result.waited).toBe(false);
  });

  it('says nothing was waited for when the recorded holder is gone', async () => {
    writeLock({ ...liveLock(), pid: 999_999, childPid: null });
    const result = await waitForCiLock(
      { lockPath, pollMs: 5 },
      { ...probe(), isAlive: () => false },
    );
    expect(result.waited).toBe(false);
  });

  it('a chat that started npm run ci in the background then runs vitest in the foreground WAITS — that is the serialisation working', async () => {
    writeLock(liveLock('npm run ci'));
    const logs: string[] = [];
    const waited = waitForCiLock(
      { lockPath, pollMs: 5 },
      probe((line) => logs.push(line)),
    );
    setTimeout(() => rmSync(lockPath, { force: true }), 30);
    await waited;
    expect(logs.join('\n')).toContain('waiting for the CI lock');
    expect(logs.join('\n')).toContain('npm run ci');
  });

  it('refuses at the wait limit naming wait-ci-free.mjs and the holder pid and command', async () => {
    writeLock(liveLock('npm run ci:steps'));
    await expect(waitForCiLock({ lockPath, pollMs: 5, waitLimitMs: 10 }, probe())).rejects.toThrow(
      /wait-ci-free\.mjs/,
    );
    try {
      await waitForCiLock({ lockPath, pollMs: 5, waitLimitMs: 10 }, probe());
    } catch (err) {
      const message = String((err as Error).message);
      expect(message).toContain(`pid ${process.pid}`);
      expect(message).toContain('npm run ci:steps');
    }
  });

  it('proceeds with one line when the lock file is unreadable', async () => {
    writeFileSync(lockPath, '{{{ not json');
    const logs: string[] = [];
    const result = await waitForCiLock(
      { lockPath, pollMs: 5 },
      probe((line) => logs.push(line)),
    );
    expect(result.waitedMs).toBeGreaterThanOrEqual(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('unreadable');
  });

  it('throws when the turn aborts mid-wait, and nothing ran', async () => {
    writeLock(liveLock());
    const controller = new AbortController();
    const waited = waitForCiLock({ lockPath, pollMs: 5, signal: controller.signal }, probe());
    setTimeout(() => controller.abort(), 20);
    await expect(waited).rejects.toThrow(/cancelled while waiting for the CI lock/);
  });
});

describe('applyCiWait — what the tool result says about the wait', () => {
  /** A clock that always reports a few more milliseconds than the last call.
   *  BL-101 turns on the difference between "spent a millisecond READING the
   *  lock file" and "sat behind a live holder", so the test must be able to
   *  make the first one cost something. */
  const ticking = () => {
    let t = 1_000;
    return { now: () => (t += 5) };
  };
  const params = (command: string) => ({
    command,
    background: false,
    resolved: { command: 'bash', args: ['--noprofile', '--norc', '-c', command] },
    timeoutNamed: false,
    ciEnv: { FORGE_CI_LOCK_PATH: lockPath },
  });

  it('adds no CI-lock line to a heavy command that met no holder', async () => {
    // The normal case, no lock file. The note used to key on `waitedMs > 0`,
    // so every heavy call opened with "waited 0 s for the CI lock."
    const plan = await applyCiWait({ ...params('npx vitest run'), probe: ticking() });
    expect(plan.needsCiWait).toBe(true);
    expect(plan.waitNote).toBeUndefined();
  });

  it('says the same when the recorded holder is dead', async () => {
    writeLock({ ...liveLock(), pid: 999_999, childPid: null });
    const plan = await applyCiWait({
      ...params('npx vitest run'),
      wait: { pollMs: 5 },
      probe: { ...ticking(), isAlive: () => false },
    });
    expect(plan.waitNote).toBeUndefined();
  });

  it('names the wait when a live holder held the lock, and never as "0 s"', async () => {
    writeLock(liveLock());
    const waited = applyCiWait({
      ...params('npx vitest run'),
      wait: { pollMs: 5 },
      probe: {
        ...ticking(),
        isAlive: () => true,
        processStartMsAsync: async () => SELF_START_MS,
      },
    });
    setTimeout(() => rmSync(lockPath, { force: true }), 30);
    const plan = await waited;
    expect(plan.waitNote).toMatch(/^waited \d+ s for the CI lock\.$/);
    expect(plan.waitNote).not.toBe('waited 0 s for the CI lock.');
  });

  it('rounds a sub-second wait up, not down', () => {
    expect(ciWaitNote(0)).toBe('waited 1 s for the CI lock.');
    expect(ciWaitNote(103_400)).toBe('waited 103 s for the CI lock.');
  });
});

describe('the background wrapper — the job owns the wait', () => {
  const WRITER = `require('fs').writeFileSync(process.env.MARKER, 'ran')`;

  function wrapperEnv(payload: Record<string, unknown>, extra: Record<string, string> = {}) {
    const plan = buildCiWaitSpawn(payload as never);
    return {
      ...process.env,
      FORGE_CI_LOCK_PATH: lockPath,
      ...plan.env,
      ...extra,
    };
  }

  function wrapperArgs(payload: Record<string, unknown>): string[] {
    return buildCiWaitSpawn(payload as never).args;
  }

  it('names the flag that makes the host binary run the wrapper as node', () => {
    // In the extension host `process.execPath` is Electron, and `-e` only runs
    // under it with ELECTRON_RUN_AS_NODE set. The tests run under plain node, so
    // nothing else would notice it missing.
    expect(buildCiWaitSpawn({ command: 'node', args: [] }).env.ELECTRON_RUN_AS_NODE).toBe('1');
  });

  it('waits inside the job, then spawns the command once the lock frees', async () => {
    writeLock(liveLock());
    const marker = join(dir, 'ran.txt');
    const payload = {
      command: process.execPath,
      args: ['-e', WRITER],
      pollMs: 10,
      limitMs: 60_000,
    };
    const waited = runWithEnv(payload, { MARKER: marker });
    setTimeout(() => rmSync(lockPath, { force: true }), 60);
    const { code } = await waited;
    expect(code).toBe(0);
    expect(readFileSync(marker, 'utf8')).toBe('ran');
  });

  it('stops before it spawned: killing the waiting job runs nothing', async () => {
    writeLock(liveLock());
    const marker = join(dir, 'never.txt');
    const payload = {
      command: process.execPath,
      args: ['-e', WRITER],
      pollMs: 10,
      limitMs: 60_000,
    };
    const child = spawn(buildCiWaitSpawn(payload as never).command, wrapperArgs(payload), {
      shell: false,
      env: wrapperEnv(payload, { MARKER: marker }),
      stdio: 'ignore',
      windowsHide: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    child.kill('SIGKILL');
    await new Promise((resolve) => child.on('exit', resolve));
    expect(existsSync(join(dir, 'never.txt'))).toBe(false);
  });

  it('refuses at the wait limit with exit 75, naming the holder', async () => {
    writeLock(liveLock('npm run ci'));
    const payload = {
      command: process.execPath,
      args: ['-e', WRITER],
      pollMs: 10,
      limitMs: 30,
    };
    const { code, out } = await runWithEnv(payload, { MARKER: join(dir, 'never.txt') });
    expect(code).toBe(75);
    expect(out).toContain('wait-ci-free.mjs');
    expect(out).toContain('npm run ci');
  });

  it('enforces the command timeout AFTER the wait, so waiting never eats into it', async () => {
    writeLock(liveLock());
    const payload = {
      command: process.execPath,
      args: ['-e', `setTimeout(() => {}, 5000)`],
      timeoutMs: 150,
      pollMs: 10,
      limitMs: 60_000,
    };
    const waited = runWithEnv(payload, {});
    // The wait lasts ~60 ms; the command's own 150 ms timer starts only then.
    setTimeout(() => rmSync(lockPath, { force: true }), 60);
    const { code, out } = await waited;
    expect(code).toBe(124);
    expect(out).toContain('timed out');
  });

  function runWithEnv(payload: Record<string, unknown>, extra: Record<string, string>) {
    const plan = buildCiWaitSpawn(payload as never);
    return new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(plan.command, plan.args, {
        shell: false,
        env: wrapperEnv(payload, extra),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.stderr.on('data', (d: Buffer) => (out += d.toString()));
      child.on('exit', (code) => resolve({ code, out }));
    });
  }
});
