import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquire,
  lockPath,
  MAX_AGE_MS,
  parseDarwinStartMs,
  readLock,
  release,
  skipReason,
  staleReason,
  tryAcquire,
} from '../../scripts/ci-lock.mjs';
import { treeHashOfWorkingTree } from '../../scripts/record-ci-pass.mjs';

let dir: string;
let path: string;

function record(token: string, pid = process.pid) {
  return {
    pid,
    childPid: null,
    token,
    cwd: 'N:/x',
    command: 'npm run ci:steps',
    started: new Date().toISOString(),
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ci-lock-test-'));
  path = join(dir, 'forge-ci.lock');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('ci-lock', () => {
  it('lets one run in and makes the second wait until the first releases', async () => {
    expect(tryAcquire(path, record('a'))).toBeNull();
    expect(tryAcquire(path, record('b'))).toMatchObject({ token: 'a' });

    const logs: string[] = [];
    let polls = 0;
    const held = await acquire(path, record('b'), {
      log: (line: string) => logs.push(line),
      sleep: async () => {
        polls += 1;
        if (polls === 2) release(path, 'a');
      },
    });
    expect(held).toBe(true);
    expect(readLock(path)).toMatchObject({ token: 'b' });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('waiting for the CI run in N:/x');
  });

  it('takes over a lock whose processes have exited, but not one held by a live process', () => {
    const now = Date.now();
    const dead = { ...record('a', 999_999), childPid: 999_998 };
    expect(staleReason(dead, { now, alive: () => false, mtimeMs: now })).toContain('have exited');
    expect(
      staleReason(record('a'), { now, alive: (pid: number) => pid === process.pid, mtimeMs: now }),
    ).toBeNull();
    // The child still running keeps the lock even when the wrapper died.
    expect(
      staleReason(
        { ...dead, childPid: 5 },
        { now, alive: (pid: number) => pid === 5, mtimeMs: now },
      ),
    ).toBeNull();
  });

  it('treats a live pid whose start time no longer matches as recycled and stale', () => {
    const now = Date.now();
    const rec = { ...record('a'), startedAt: now - 10 * 60_000 };
    expect(
      staleReason(rec, {
        now,
        alive: (pid) => pid === rec.pid,
        mtimeMs: now,
        processStart: () => now - 5_000,
      }),
    ).toContain('recycled');
    // A recycled writer whose CHILD is still running keeps the lock. Taking it
    // over then runs two suites at once — the out-of-memory this lock exists to
    // prevent — and `shellCiWait.ts` answers the same record the same way.
    const withChild = { ...rec, childPid: 4242 };
    expect(
      staleReason(withChild, {
        now,
        alive: (pid) => pid === 4242,
        mtimeMs: now,
        processStart: () => now - 5_000,
      }),
    ).toBeNull();
    // A start time inside the tolerance is the same process, not a recycle.
    expect(
      staleReason(rec, {
        now,
        alive: () => true,
        mtimeMs: now,
        processStart: () => rec.startedAt + 500,
      }),
    ).toBeNull();
    // An unreadable start time is unprovable and keeps the lock alive.
    expect(
      staleReason(rec, {
        now,
        alive: () => true,
        mtimeMs: now,
        processStart: () => undefined,
      }),
    ).toBeNull();
    // 2026-12-14: the writer had exited and its childPid now belonged to the
    // shell of the NEXT run, which waited on itself and never started. A child
    // whose start time no longer matches `childStartedAt` is not the run.
    const recycledChild = {
      ...record('a', 999_999),
      childPid: 4242,
      childStartedAt: now - 60 * 60_000,
    };
    const childOnly = (pid: number) => pid === 4242;
    expect(
      staleReason(recycledChild, {
        now,
        alive: childOnly,
        mtimeMs: now,
        processStart: () => now - 5_000,
      }),
    ).toContain('have exited');
    // The same child, inside the tolerance, or with an unreadable start time, holds it.
    for (const start of [recycledChild.childStartedAt + 500, undefined]) {
      expect(
        staleReason(recycledChild, {
          now,
          alive: childOnly,
          mtimeMs: now,
          processStart: () => start,
        }),
      ).toBeNull();
    }
    // A recycled writer AND a recycled child: nothing of the run is left.
    expect(
      staleReason(
        { ...recycledChild, pid: 77, startedAt: now - 60 * 60_000 },
        { now, alive: () => true, mtimeMs: now, processStart: () => now - 5_000 },
      ),
    ).toContain('recycled');
    // A record with no startedAt (older build) is judged by liveness alone.
    expect(
      staleReason(record('a'), {
        now,
        alive: (pid: number) => pid === process.pid,
        mtimeMs: now,
        processStart: () => now - 10 * 60_000,
      }),
    ).toBeNull();
  });

  it('expires a lock older than the age limit and an unreadable one past the grace', () => {
    const now = Date.now();
    const old = { ...record('a'), started: new Date(now - MAX_AGE_MS - 1).toISOString() };
    expect(staleReason(old, { now, alive: () => true, mtimeMs: now })).toContain('older than');
    expect(staleReason('unreadable', { now, alive: () => true, mtimeMs: now - 1_000 })).toBeNull();
    expect(staleReason('unreadable', { now, alive: () => true, mtimeMs: now - 60_000 })).toContain(
      'unreadable',
    );
  });

  it('acquire replaces a stale lock and says why', async () => {
    writeFileSync(path, JSON.stringify({ ...record('old', 999_999), childPid: 999_998 }));
    const logs: string[] = [];
    const held = await acquire(path, record('new'), {
      log: (l: string) => logs.push(l),
      alive: () => false,
    });
    expect(held).toBe(true);
    expect(readLock(path)).toMatchObject({ token: 'new' });
    expect(logs[0]).toContain('taking over a stale lock');
  });

  it('gives up after the wait limit and names the holder', async () => {
    tryAcquire(path, record('a'));
    let clock = 0;
    const logs: string[] = [];
    const held = await acquire(path, record('b'), {
      now: () => clock,
      sleep: async () => {
        clock += 60_000;
      },
      waitLimitMs: 120_000,
      log: (l: string) => logs.push(l),
      alive: () => true,
    });
    expect(held).toBe(false);
    expect(logs.at(-1)).toContain('gave up after 2 min');
    expect(readLock(path)).toMatchObject({ token: 'a' });
  });

  it('release leaves another run’s lock alone', () => {
    tryAcquire(path, record('a'));
    release(path, 'b');
    expect(existsSync(path)).toBe(true);
    release(path, 'a');
    expect(existsSync(path)).toBe(false);
  });

  it('skips the lock on GitHub Actions and in a nested run, but not for a bare CI variable', () => {
    expect(skipReason({ GITHUB_ACTIONS: 'true' })).toContain('GitHub');
    expect(skipReason({ FORGE_CI_LOCK_HELD: 'tok' })).toContain('parent');
    expect(skipReason({ CI: 'true' })).toBeNull();
    expect(lockPath({ FORGE_CI_LOCK_PATH: path })).toBe(path);
  });

  it('writes valid JSON with the run details', () => {
    tryAcquire(path, record('a'));
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ pid: process.pid, token: 'a' });
  });

  // The proof the run leaves behind has to name the tree the suite READ, and the
  // suite starts minutes before it ends. `ci-lock` is the one place that knows when
  // the run began, so it hashes the working tree there and hands the hash down.
  it('hands the child the working tree as FORGE_CI_START_TREE once it holds the lock', () => {
    const repo = mkdtempSync(join(tmpdir(), 'ci-lock-tree-'));
    const gitIn = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    try {
      gitIn(['init', '-q', '-b', 'main']);
      gitIn(['config', 'user.name', 'Forge Test']);
      gitIn(['config', 'user.email', 'forge@test.invalid']);
      writeFileSync(join(repo, 'a.txt'), 'one\n');
      gitIn(['add', 'a.txt']);
      gitIn(['commit', '-q', '-m', 'chore: base']);
      const probe = join(dir, 'print-start-tree.mjs');
      writeFileSync(
        probe,
        "process.stdout.write('START_TREE=' + (process.env.FORGE_CI_START_TREE || 'unset') + '\\n');\n",
      );
      const expected = treeHashOfWorkingTree(repo);
      const env = { ...process.env } as Record<string, string | undefined>;
      delete env.FORGE_CI_LOCK_HELD;
      delete env.GITHUB_ACTIONS;
      env.FORGE_CI_LOCK_PATH = path;
      const ciLock = join(__dirname, '..', '..', 'scripts', 'ci-lock.mjs');
      const run = spawnSync(process.execPath, [ciLock, `node "${probe}"`], {
        cwd: repo,
        encoding: 'utf8',
        env,
      });
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);
      expect(run.stdout).toContain(`START_TREE=${expected}`);
      // The lock belongs to the run that is over: it is released on the way out.
      expect(existsSync(path)).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
    // Five `git` spawns plus a node child, all synchronous. Measured over the
    // 5 s default in three full-suite runs on a loaded machine (the same runs
    // pass in isolation in 2 s), so the ceiling is this test's own.
  }, 30_000);
});

describe('parseDarwinStartMs (the macOS `ps -o lstart=` parse, BL-102)', () => {
  // These are the bytes `ps -p <pid> -o lstart=` writes under LC_ALL=C, so the
  // macOS branch of `processStartMs` is pinned on every platform, not only the
  // one that can run `ps`. Without a probe here a recycled holder pid read as
  // alive and the lock stayed taken for the whole 45-minute bound.
  it('reads a full date line, trailing newline included', () => {
    const ms = parseDarwinStartMs('Sun Dec 13 23:14:15 2026\n');
    expect(ms).toBe(Date.parse('Sun Dec 13 23:14:15 2026'));
    expect(ms).toBeGreaterThan(0);
  });

  it('reads a single-digit day, where ps pads the date with a second space', () => {
    const ms = parseDarwinStartMs('Mon Dec  7 09:05:01 2026\n');
    expect(ms).toBe(Date.parse('Mon Dec  7 09:05:01 2026'));
    expect(ms).toBeGreaterThan(0);
  });

  it('reports nothing for a gone pid or text that is not a date', () => {
    expect(parseDarwinStartMs('')).toBeUndefined();
    expect(parseDarwinStartMs('\n')).toBeUndefined();
    expect(parseDarwinStartMs('   \n')).toBeUndefined();
    expect(parseDarwinStartMs('ps: unknown process id\n')).toBeUndefined();
    expect(parseDarwinStartMs('not a date at all')).toBeUndefined();
  });
});
