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
  quoteArg,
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
    // A folder whose NAME holds spaces: the probe path then proves ci-lock's
    // quoting end to end, and the probe arrives as its own argv entry, the way
    // a real shell hands arguments over.
    const spacedDir = mkdtempSync(join(tmpdir(), 'ci lock tree-'));
    const gitIn = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    try {
      gitIn(['init', '-q', '-b', 'main']);
      gitIn(['config', 'user.name', 'Forge Test']);
      gitIn(['config', 'user.email', 'forge@test.invalid']);
      writeFileSync(join(repo, 'a.txt'), 'one\n');
      gitIn(['add', 'a.txt']);
      gitIn(['commit', '-q', '-m', 'chore: base']);
      const probe = join(spacedDir, 'print-start-tree.mjs');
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
      const run = spawnSync(process.execPath, [ciLock, 'node', probe], {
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
      rmSync(spacedDir, { recursive: true, force: true });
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

describe('quoteArg — each argv entry survives the shell whole', () => {
  // The defect this pins: `main` joined the entries and let the shell split
  // them again, so `-t "keeps a file saved"` ran the whole suite with "a",
  // "file" and "saved" as file filters. Each entry is now quoted for the shell
  // `shell: true` runs, so the child receives exactly the entries it got.
  it('keeps the everyday words bare on both platforms', () => {
    for (const word of ['npm', 'run', 'ci:steps', 'vitest', 'test/unit/CiLock.test.ts']) {
      expect(quoteArg(word, 'win32')).toBe(word);
      expect(quoteArg(word, 'posix')).toBe(word);
    }
  });

  it('wraps an argument that holds spaces so it arrives as one entry', () => {
    expect(quoteArg('keeps a file saved', 'win32')).toBe('"keeps a file saved"');
    expect(quoteArg('keeps a file saved', 'posix')).toBe("'keeps a file saved'");
    expect(quoteArg('', 'win32')).toBe('""');
    expect(quoteArg('', 'posix')).toBe("''");
  });

  it('quotes what each shell would otherwise act on', () => {
    // cmd: whitespace splits and & | < > ^ are its operators. sh additionally
    // globs and expands $, so those wait behind the quote there.
    expect(quoteArg('a & b', 'win32')).toBe('"a & b"');
    expect(quoteArg('a^b', 'win32')).toBe('"a^b"');
    expect(quoteArg('a*b', 'win32')).toBe('a*b');
    expect(quoteArg('a*b', 'posix')).toBe("'a*b'");
    expect(quoteArg('a$b', 'posix')).toBe("'a$b'");
    expect(quoteArg('a b', 'linux')).toBe("'a b'");
  });

  it('escapes what the child parser reads back, per platform', () => {
    // win32: a backslash run doubles only before a quote, so a path with
    // spaces keeps its single slashes; \" is one quote; and a cmd operator
    // outside cmd's own quote state is caret-escaped so it cannot split.
    expect(quoteArg('say "hi" now', 'win32')).toBe('"say \\"hi\\" now"');
    expect(quoteArg('N:\\vs code apps\\a.ts', 'win32')).toBe('"N:\\vs code apps\\a.ts"');
    // A lone backslash is nothing to cmd, so the word stays bare; one that
    // rides along with a trigger doubles before the closing quote.
    expect(quoteArg('a\\', 'win32')).toBe('a\\');
    expect(quoteArg('a\\', 'posix')).toBe("'a\\'");
    expect(quoteArg('a b\\', 'win32')).toBe('"a b\\\\"');
    expect(quoteArg('a"b & c', 'win32')).toBe('"a\\"b ^& c"');
    // posix: close the quote, write an escaped one, reopen.
    expect(quoteArg("it's here", 'posix')).toBe("'it'\\''s here'");
  });

  it('hands an argument with spaces to the child as one argv entry, real shell', () => {
    const script = 'console.log(JSON.stringify(process.argv.slice(1)))';
    const command = ['node', '-e', script, 'an argument with spaces', 'say "quoted"']
      .map((arg) => quoteArg(arg))
      .join(' ');
    const run = spawnSync(command, { shell: true, encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(['an argument with spaces', 'say "quoted"']);
  }, 20_000);

  it('refuses win32 arguments with % or newlines before taking any lock', () => {
    for (const bad of ['%PATH%', '100%', 'line1\nline2', 'line1\rline2']) {
      expect(() => quoteArg(bad, 'win32')).toThrow(
        /cmd expands %VAR% \/ splits at newlines; pass it through an env var or a file instead/,
      );
      expect(() => quoteArg(bad, 'win32')).toThrow(JSON.stringify(bad));
    }
    // posix handles both safely via bare word (%) or single-quoting (\n, \r).
    expect(quoteArg('100%', 'posix')).toBe('100%');
    expect(quoteArg('a\nb', 'posix')).toBe("'a\nb'");

    if (process.platform === 'win32') {
      const ciLock = join(__dirname, '..', '..', 'scripts', 'ci-lock.mjs');
      const env = { ...process.env, FORGE_CI_LOCK_PATH: path } as Record<
        string,
        string | undefined
      >;
      delete env.FORGE_CI_LOCK_HELD;
      delete env.GITHUB_ACTIONS;
      const run = spawnSync(process.execPath, [ciLock, 'node', '-e', '100%'], {
        encoding: 'utf8',
        env,
      });
      expect(run.status).toBe(2);
      expect(run.stderr).toContain('"100%"');
      expect(run.stderr).toContain('cmd expands %VAR% / splits at newlines');
      expect(existsSync(path)).toBe(false);
    }
  });

  it('runs the command below normal priority, so a full run leaves the desktop usable', () => {
    // A full run at normal priority froze the PC on 2026-12-24. A child inherits
    // the priority class, so the probe sees what every CI step gets.
    const ciLock = join(__dirname, '..', '..', 'scripts', 'ci-lock.mjs');
    const probe = join(dir, 'priority.cjs');
    writeFileSync(probe, "console.log('PRIORITY=' + require('os').getPriority());\n");
    const env = { ...process.env, FORGE_CI_LOCK_HELD: 'parent-test' } as Record<
      string,
      string | undefined
    >;
    const run = spawnSync(process.execPath, [ciLock, 'node', probe], { encoding: 'utf8', env });
    expect(run.status).toBe(0);
    const priority = Number(/PRIORITY=(-?\d+)/u.exec(run.stdout)?.[1]);
    // PRIORITY_BELOW_NORMAL is 10; a run already lower than that keeps its own.
    expect(priority).toBeGreaterThanOrEqual(10);
  });
});
