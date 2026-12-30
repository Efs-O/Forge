/**
 * The recorded green run (`scripts/record-ci-pass.mjs`) is the one thing the push gate cannot
 * check for itself, so it is the thing that used to be faked: `check-push.mjs --record-ci`
 * wrote the marker without running anything, and on 2026-11-12 a pass was recorded over a red
 * suite. The proof now comes only from the lock holder, which records after `npm run ci:steps`
 * exited 0; a red, interrupted or hand-resumed chain records nothing.
 *
 * These tests pin what makes that proof mean something: it names the tree the run actually
 * read (working tree, uncommitted edits included), it is marked again under the tree a commit
 * could have when untracked files sit in the repo, a marker that cannot be read is never a
 * pass, and the directory stays bounded.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  KEEP_MARKERS,
  markerName,
  prune,
  readMarker,
  record,
  recordGreenRun,
  treeHashOfHead,
  treeHashOfTrackedTree,
  treeHashOfWorkingTree,
  untrackedPaths,
} from '../../scripts/record-ci-pass.mjs';

let dir: string;
let repo: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'forge-ci-pass-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (repo) rmSync(repo, { recursive: true, force: true });
  repo = undefined;
});

const TREE = 'a'.repeat(40);
const hex = (i: number) => i.toString(16).padStart(40, '0');

describe('the recorded CI pass', () => {
  it('names the tree it was recorded for, so the gate can match it', () => {
    const file = record({ dir, treeHash: TREE, at: '2026-11-12T00:00:00.000Z' });
    expect(file.endsWith(markerName(TREE))).toBe(true);
    expect(readMarker(dir, TREE)).toMatchObject({ tree: TREE, at: '2026-11-12T00:00:00.000Z' });
  });

  it('is absent — never a pass — when the marker is missing, malformed, or for another tree', () => {
    expect(readMarker(dir, TREE)).toBeUndefined();
    writeFileSync(join(dir, markerName(TREE)), '{"tree":"oth');
    expect(readMarker(dir, TREE)).toBeUndefined();
    writeFileSync(join(dir, markerName(TREE)), JSON.stringify({ tree: 'b'.repeat(40) }));
    expect(readMarker(dir, TREE)).toBeUndefined();
  });

  it('writes through a temporary name, so a half-written run leaves no marker', () => {
    writeFileSync(join(dir, `${markerName(TREE)}.writing`), '{"tree":"partial');
    expect(readMarker(dir, TREE)).toBeUndefined();
    expect(existsSync(join(dir, markerName(TREE)))).toBe(false);
  });

  it('keeps only the newest markers, so the directory does not grow forever', () => {
    const total = KEEP_MARKERS + 5;
    for (let i = 0; i < total; i++) {
      record({ dir, treeHash: hex(i), at: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() });
    }
    expect(prune(dir)).toHaveLength(5);
    expect(readdirSync(dir)).toHaveLength(KEEP_MARKERS);
    expect(readMarker(dir, hex(total - 1))).toBeDefined();
    expect(readMarker(dir, hex(0))).toBeUndefined();
  });

  it('survives a marker it cannot date, and never deletes the newest', () => {
    const undated = 'c'.repeat(40);
    writeFileSync(join(dir, markerName(undated)), JSON.stringify({ tree: undated }));
    const newest = 'd'.repeat(40);
    record({ dir, treeHash: newest, at: new Date(Date.now() + 60_000).toISOString() });
    expect(() => prune(dir, 1)).not.toThrow();
    expect(readMarker(dir, newest)).toBeDefined();
  });
});

/**
 * `npm run ci` tests the working tree, so a pass recorded under HEAD's tree while a file is
 * dirty certifies bytes the suite never read. The recorder therefore hashes the working tree in
 * a throw-away index — without touching the repository's real index, which other agents share.
 */
function gitIn(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function repoWithOneCommit(): string {
  repo = mkdtempSync(join(tmpdir(), 'forge-ci-tree-'));
  gitIn(repo, ['init', '-q', '-b', 'main']);
  gitIn(repo, ['config', 'user.name', 'Forge Test']);
  gitIn(repo, ['config', 'user.email', 'forge@test.invalid']);
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  gitIn(repo, ['add', 'a.txt']);
  gitIn(repo, ['commit', '-q', '-m', 'chore: base']);
  return repo;
}

describe('the tree a recorded pass is keyed by', () => {
  it("is HEAD's tree exactly when nothing is uncommitted", () => {
    const root = repoWithOneCommit();
    expect(treeHashOfWorkingTree(root)).toBe(treeHashOfHead(root));
  });

  it('names the working tree when a tracked file is edited and never committed', () => {
    const root = repoWithOneCommit();
    writeFileSync(join(root, 'a.txt'), 'edited, still uncommitted\n');
    const head = treeHashOfHead(root);
    const work = treeHashOfWorkingTree(root);
    expect(work).not.toBe(head);
    // Committing that same edit is what makes the recorded pass count for the push.
    gitIn(root, ['add', '-A']);
    gitIn(root, ['commit', '-q', '-m', 'fix: the edit']);
    expect(treeHashOfHead(root)).toBe(work);
  });

  it('includes an untracked file and leaves ignored files out', () => {
    const root = repoWithOneCommit();
    writeFileSync(join(root, 'notes.txt'), 'untracked\n');
    writeFileSync(join(root, 'skip.log'), 'ignored\n');
    writeFileSync(join(root, '.gitignore'), 'skip.log\n');
    gitIn(root, ['add', '.gitignore']);
    gitIn(root, ['commit', '-q', '-m', 'chore: ignore logs']);
    const work = treeHashOfWorkingTree(root);
    expect(work).not.toBe(treeHashOfHead(root));
    const entries = execFileSync('git', ['ls-tree', '-r', '--name-only', work], {
      cwd: root,
      encoding: 'utf8',
    })
      .trim()
      .split('\n');
    expect(entries).toContain('notes.txt');
    expect(entries).not.toContain('skip.log');
  });

  it("does not disturb the repository index, so another agent's staged change survives", () => {
    const root = repoWithOneCommit();
    writeFileSync(join(root, 'staged.txt'), 'staged by another agent\n');
    gitIn(root, ['add', 'staged.txt']);
    const before = gitIn(root, ['diff', '--cached', '--name-only']);
    writeFileSync(join(root, 'a.txt'), 'dirty but never staged\n');
    treeHashOfWorkingTree(root);
    expect(gitIn(root, ['diff', '--cached', '--name-only'])).toBe(before);
  });

  /**
   * A stray untracked folder used to void a green run entirely: on 2026-11-20 the 0.17.205
   * CI pass was recorded over a tree that held two `smoke-1xx/` folders, no commit could ever
   * have that tree, and `check-push.mjs` refused the push for want of proof. The tracked tree
   * is the one a commit can reach, so it is the one a push is matched against.
   */
  it("leaves an untracked file out, so the tracked tree is still exactly HEAD's", () => {
    const root = repoWithOneCommit();
    writeFileSync(join(root, 'smoke-1'), 'untracked\n');
    const head = treeHashOfHead(root);
    expect(treeHashOfTrackedTree(root)).toBe(head);
    expect(treeHashOfWorkingTree(root)).not.toBe(head);
  });

  it('carries a tracked edit into the tracked tree, and an ignored file into neither', () => {
    const root = repoWithOneCommit();
    writeFileSync(join(root, '.gitignore'), 'scratch.log\n');
    gitIn(root, ['add', '.gitignore']);
    gitIn(root, ['commit', '-q', '-m', 'chore: ignore scratch']);
    writeFileSync(join(root, 'a.txt'), 'edited, still uncommitted\n');
    const head = treeHashOfHead(root);
    const work = treeHashOfWorkingTree(root);
    const tracked = treeHashOfTrackedTree(root);
    expect(tracked).not.toBe(head);
    // Nothing is untracked here, so both trees describe the same files.
    expect(tracked).toBe(work);
    expect(gitIn(root, ['cat-file', 'blob', `${tracked}:a.txt`])).toBe('edited, still uncommitted');
    writeFileSync(join(root, 'scratch.log'), 'ignored by both trees\n');
    expect(treeHashOfTrackedTree(root)).toBe(tracked);
    expect(treeHashOfWorkingTree(root)).toBe(work);
  });

  it('names an untracked folder once, as the folder and not as the files inside it', () => {
    const root = repoWithOneCommit();
    mkdirSync(join(root, 'smoke-1'));
    writeFileSync(join(root, 'smoke-1', 'prompt.md'), 'the laptop test prompt\n');
    writeFileSync(join(root, 'loose.txt'), 'untracked\n');
    expect(untrackedPaths(root)).toEqual(['loose.txt', 'smoke-1/']);
  });

  it("does not disturb the index, so another agent's staged change survives the tracked tree", () => {
    const root = repoWithOneCommit();
    writeFileSync(join(root, 'staged.txt'), 'staged by another agent\n');
    gitIn(root, ['add', 'staged.txt']);
    const before = gitIn(root, ['diff', '--cached', '--name-only']);
    writeFileSync(join(root, 'a.txt'), 'dirty but never staged\n');
    treeHashOfTrackedTree(root);
    expect(gitIn(root, ['diff', '--cached', '--name-only'])).toBe(before);
  });
});

/**
 * Only the lock holder records a pass: `scripts/ci-lock.mjs --ci-pass`, in the process that took
 * the lock, after `npm run ci:steps` exited 0. The tree it certifies is the one standing when the
 * lock was taken, so a run during which another lane edited records nothing.
 */
const recorder = join(__dirname, '..', '..', 'scripts', 'record-ci-pass.mjs');
const ciLock = join(__dirname, '..', '..', 'scripts', 'ci-lock.mjs');
const CHAIN_NAME = 'ci-chain-fixture';
/** Each chain test spawns npm and git; the default 5 s is too tight on a loaded machine. */
const CHAIN_TIMEOUT = 60_000;

/** The environment a lock run sees: no outer lock, no stale start-tree variable, and a lock file
 *  of its own in the test's temp folder. */
function lockEnv(): Record<string, string | undefined> {
  const env = { ...process.env } as Record<string, string | undefined>;
  delete env.FORGE_CI_LOCK_HELD;
  delete env.GITHUB_ACTIONS;
  delete env.FORGE_CI_START_TREE;
  env.FORGE_CI_LOCK_PATH = join(dir, 'forge-ci.lock');
  return env;
}

/** Runs `ci-lock.mjs` with `args` in `root`, the way `npm run ci` starts it. */
function runCiLock(root: string, args: string[], env = lockEnv()) {
  return spawnSync(process.execPath, [ciLock, ...args], { cwd: root, encoding: 'utf8', env });
}

/** The full chain under the lock: what `npm run ci` runs. */
function runChain(root: string, env?: Record<string, string | undefined>) {
  return runCiLock(root, ['--ci-pass', 'npm', 'run', 'ci:steps'], env);
}

/** A repo whose `ci:steps` is `ciSteps`, with `files` committed beside it. */
function chainRepo(ciSteps: string, files: Record<string, string> = {}): string {
  const root = repoWithOneCommit();
  const manifest = { name: CHAIN_NAME, private: true, scripts: { 'ci:steps': ciSteps } };
  writeFileSync(join(root, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, name), body);
  gitIn(root, ['add', '-A']);
  gitIn(root, ['commit', '-q', '-m', 'chore: chain fixture']);
  return root;
}

const markerDirOf = (root: string) => join(root, '.forge', 'ci-pass');

describe('the pass the lock holder records once the full chain exits 0', () => {
  it(
    'is recorded for the tree the chain started on',
    () => {
      const root = chainRepo('node -e 0');
      const head = treeHashOfHead(root);
      const run = runChain(root);
      expect(run.status).toBe(0);
      expect(readMarker(markerDirOf(root), head)).toMatchObject({ tree: head });
      expect(readdirSync(markerDirOf(root))).toEqual([`${head}.json`]);
    },
    CHAIN_TIMEOUT,
  );

  it(
    'is marked under the tracked tree too, naming what it left out, when an untracked folder is present',
    () => {
      const root = chainRepo('node -e 0');
      mkdirSync(join(root, 'smoke-1'));
      writeFileSync(join(root, 'smoke-1', 'prompt.md'), 'the laptop test prompt\n');
      const work = treeHashOfWorkingTree(root);
      const head = treeHashOfHead(root);
      expect(work).not.toBe(head);
      const run = runChain(root);
      expect(run.status).toBe(0);
      expect(readMarker(markerDirOf(root), work)).toMatchObject({ tree: work });
      expect(readMarker(markerDirOf(root), head)).toMatchObject({ tree: head });
      expect(run.stdout).toContain(
        `ci-pass: also recorded tree ${head.slice(0, 12)}, the tracked files only ` +
          '(untracked left out: smoke-1/)',
      );
    },
    CHAIN_TIMEOUT,
  );

  it(
    'records nothing when the chain fails, so a red suite never leaves a marker',
    () => {
      const root = chainRepo('node -e "process.exit(1)"');
      const run = runChain(root);
      expect(run.status).toBe(1);
      expect(existsSync(markerDirOf(root))).toBe(false);
    },
    CHAIN_TIMEOUT,
  );

  it(
    'records nothing, and says so, when another lane edited while the chain ran',
    () => {
      const edit = "require('fs').writeFileSync('a.txt', 'edited while CI ran\\n');\n";
      const root = chainRepo('node edit.cjs', { 'edit.cjs': edit });
      const start = treeHashOfWorkingTree(root);
      const run = runChain(root);
      const end = treeHashOfWorkingTree(root);
      expect(end).not.toBe(start);
      // The suite passed, so the exit stays 0; only the proof is withheld.
      expect(run.status).toBe(0);
      expect(run.stdout).toContain(
        `ci-pass: the working tree changed while CI ran (started at ${start.slice(0, 12)}, ` +
          `ended at ${end.slice(0, 12)}); no CI pass recorded.`,
      );
      expect(existsSync(markerDirOf(root))).toBe(false);
    },
    CHAIN_TIMEOUT,
  );

  it(
    'records nothing when a parent run already holds the lock',
    () => {
      const root = chainRepo('node -e 0');
      const env = { ...lockEnv(), FORGE_CI_LOCK_HELD: 'parent-run' };
      const run = runChain(root, env);
      expect(run.status).toBe(0);
      expect(run.stdout).toContain('no CI pass is recorded');
      expect(existsSync(markerDirOf(root))).toBe(false);
    },
    CHAIN_TIMEOUT,
  );

  it('refuses --ci-pass for any command but the full chain, and runs nothing', () => {
    const root = repoWithOneCommit();
    const run = runCiLock(root, ['--ci-pass', 'node', '-e', '0']);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('records a pass only for `npm run ci:steps`');
    expect(existsSync(join(dir, 'forge-ci.lock'))).toBe(false);
    expect(existsSync(markerDirOf(root))).toBe(false);
  });
});

describe('the routes that record nothing', () => {
  it('a direct call of the recorder records nothing, even with a start tree handed over by hand', () => {
    const root = repoWithOneCommit();
    const env = { ...process.env, FORGE_CI_START_TREE: treeHashOfWorkingTree(root) };
    const run = spawnSync(process.execPath, [recorder], { cwd: root, encoding: 'utf8', env });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('refused, nothing recorded');
    expect(existsSync(markerDirOf(root))).toBe(false);
  });

  it(
    'running the chain by hand, outside the lock, records nothing',
    () => {
      const root = chainRepo('node -e 0');
      const run = spawnSync('npm run ci:steps', { cwd: root, encoding: 'utf8', shell: true });
      expect(run.status).toBe(0);
      expect(existsSync(markerDirOf(root))).toBe(false);
    },
    CHAIN_TIMEOUT,
  );

  it('refuses to record when no start tree was taken, rather than using the tree at the end', () => {
    const root = repoWithOneCommit();
    const lines: string[] = [];
    const recorded = recordGreenRun({ cwd: root, startTree: undefined, log: (l) => lines.push(l) });
    expect(recorded).toBe(false);
    expect(lines).toEqual([
      'ci-pass: no start tree was taken when the lock was taken; no CI pass recorded.',
    ]);
    expect(existsSync(markerDirOf(root))).toBe(false);
  });
});
