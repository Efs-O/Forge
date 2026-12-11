import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeGitReadTool } from '../../src/tools/gitReadTool';
import type { ForgeConfig } from '../../src/config/types';
import { removeTreeWhenFree } from '../support/removeTempTree';

const HOME = 'C:/Users/someone';
const win = { home: HOME, platform: 'win32' as const };
const tool = (config?: ForgeConfig) =>
  makeGitReadTool({ ...win, ...(config ? { getConfig: () => config } : {}) });

/**
 * `git show HEAD:.env` and a diff limited to `.env` print the file's contents,
 * so they are a read of it and get the same card as `read_file`. `git status`
 * and `git log` name paths without printing their contents, so they stay
 * ungated — a gate that asks on `git status` is a gate that gets switched off.
 */
describe('git_read asks for a secret path it would print', () => {
  const cases: Array<[args: Record<string, unknown>, pattern: string]> = [
    [{ operation: 'show', ref: 'HEAD:.env' }, '**/.env'],
    [{ operation: 'show', ref: 'HEAD~1:src/.env' }, '**/.env'],
    [{ operation: 'diff', path: '.env' }, '**/.env'],
    [{ operation: 'diff', path: 'apps/api/.env.production' }, '**/.env.*'],
    [{ operation: 'blame', path: 'C:/Users/someone/.ssh/id_ed25519' }, '~/.ssh/**'],
    [{ operation: 'show', ref: 'HEAD:C:/Users/someone/.aws/credentials' }, '~/.aws/**'],
  ];

  it.each(cases)('%s → asks naming %s', async (args, pattern) => {
    const card = await tool().approval?.(args);
    expect(card?.dangerous).toBe(true);
    expect(card?.cardReason).toBe(`reads a secret path (${pattern})`);
    expect(card?.declineHint).toContain(pattern);
    expect(card?.gateKind).toBe('ownerGate');
  });

  it('names the path that matched, not the ref', async () => {
    const card = await tool().approval?.({ operation: 'show', ref: 'HEAD~2:.env' });
    expect(card?.detail).toContain('.env');
    expect(card?.detail).not.toContain('HEAD~2');
  });
});

describe('what git_read may still do for free', () => {
  // Operations that print names only, so no file's contents can reach the chat.
  it('does not ask for a read that prints no contents', async () => {
    for (const args of [
      { operation: 'status' },
      { operation: 'log', max_entries: 5 },
      { operation: 'blame', path: 'src/app.ts' },
      { operation: 'diff', path: 'notes.env.md' },
      { operation: 'show', ref: 'HEAD:CHANGELOG.md' },
    ] as const) {
      expect(await tool().approval?.(args as Record<string, unknown>)).toBeUndefined();
    }
  });

  // A ref that carries a path is `git show <ref>:<path>`; the ref part is not a
  // path, so `HEAD:src/app.ts` is judged on `src/app.ts` alone.
  it('splits the ref at its first colon', async () => {
    expect(
      await tool().approval?.({ operation: 'show', ref: 'C:/Users/someone/.ssh:notes.txt' }),
    ).toBeUndefined();
  });

  it('honours permissions.secret_paths_allow', async () => {
    const allowed = {
      permissions: { secret_paths_allow: ['.env'] },
    } as unknown as ForgeConfig;
    expect(await tool(allowed).approval?.({ operation: 'show', ref: 'HEAD:.env' })).toBeUndefined();
    expect(
      (await tool(allowed).approval?.({ operation: 'show', ref: 'HEAD:.env.local' }))?.cardReason,
    ).toContain('**/.env.*');
  });

  it('gates what this PC added to the list', async () => {
    const config = {
      permissions: { secret_paths: ['N:/private/**'] },
    } as unknown as ForgeConfig;
    const card = await tool(config).approval?.({ operation: 'diff', path: 'N:/private/notes.md' });
    expect(card?.cardReason).toContain('N:/private/**');
  });

  it('keeps the git-read permission it had before (the card is the addition)', async () => {
    expect(tool().permission).toBe('git-read');
  });
});

/** Run `git` with no shell, the way the gate spawns it. */
function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    shell: false,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * BL-079 (2026-12-11 hunt): `git_read {operation:"diff"}` with no `path` runs
 * `git diff` over the whole tree, and `{operation:"show", ref:"HEAD~1"}` prints
 * that commit's whole diff, so a tracked file matching a secret rule reached the
 * chat with no card: the gate only ever saw the arguments, and these calls name
 * none. These cases run against a real repository of their own, committed with a
 * local identity, because the answer depends on which files the call prints.
 */
describe('a whole-tree diff or a commit show that reaches a secret file asks', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length) await removeTreeWhenFree(dirs.pop() as string);
  });

  function initRepo(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh079-'));
    dirs.push(dir);
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.name', 'Forge Test']);
    git(repo, ['config', 'user.email', 'forge-test@example.invalid']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(repo, '.env'), 'TOKEN=seed\n');
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const a = 1;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'seed']);
    return repo;
  }

  it('asks when a modified tracked .env is in an unpathed diff', async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, '.env'), 'TOKEN=rotated\n');
    const card = await tool().approval?.({ operation: 'diff', cwd: repo });
    expect(card?.dangerous).toBe(true);
    expect(card?.cardReason).toBe('reads a secret path (**/.env)');
    expect(card?.gateKind).toBe('ownerGate');
  });

  it('asks for a commit whose diff touched .env', async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, '.env'), 'TOKEN=rotated\n');
    git(repo, ['commit', '-aqm', 'rotate']);
    const card = await tool().approval?.({ operation: 'show', ref: 'HEAD', cwd: repo });
    expect(card?.cardReason).toBe('reads a secret path (**/.env)');
  });

  it('asks when the staged diff holds it', async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, '.env'), 'TOKEN=rotated\n');
    git(repo, ['add', '.env']);
    const card = await tool().approval?.({ operation: 'diff', staged: true, cwd: repo });
    expect(card?.cardReason).toBe('reads a secret path (**/.env)');
  });

  it('stays free when the whole tree reaches no secret file', async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const a = 2;\n');
    expect(await tool().approval?.({ operation: 'diff', cwd: repo })).toBeUndefined();
    git(repo, ['commit', '-aqm', 'tweak']);
    expect(await tool().approval?.({ operation: 'show', ref: 'HEAD', cwd: repo })).toBeUndefined();
  });

  it('reads the index stage form as the file it names', async () => {
    const card = await tool().approval?.({ operation: 'show', ref: ':0:.env' });
    expect(card?.cardReason).toBe('reads a secret path (**/.env)');
  });

  // A `path` that is a directory is still a pathspec: the diff prints every file
  // under it, so the listing has to run with the handler's own pathspec.
  it('asks when the diff is limited to a directory that holds it', async () => {
    const repo = initRepo();
    fs.mkdirSync(path.join(repo, 'cfg'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'cfg/.env'), 'TOKEN=seed\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'cfg']);
    fs.writeFileSync(path.join(repo, 'cfg/.env'), 'TOKEN=rotated\n');
    const card = await tool().approval?.({ operation: 'diff', path: '.', cwd: repo });
    expect(card?.cardReason).toBe('reads a secret path (**/.env)');
  });

  // `:/text` is a commit search, not a `ref:path` blob read.
  it('asks for a commit found by its message', async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, '.env'), 'TOKEN=rotated\n');
    git(repo, ['commit', '-aqm', 'rotate-keys']);
    const card = await tool().approval?.({ operation: 'show', ref: ':/rotate-keys', cwd: repo });
    expect(card?.cardReason).toBe('reads a secret path (**/.env)');
  });

  // A rename prints the old file's lines, and only the new name is listed
  // without `--no-renames`: git folds `.env.local` into `notes.txt` as a
  // 93%-similarity rename, so the plain listing names only the new file and the
  // secret rule would never see the old one.
  it('asks when a rename moves the secret to a plain name', async () => {
    const repo = initRepo();
    const lines = ['TOKEN=seed'];
    for (let index = 1; index <= 15; index++) lines.push(`KEEP${index}=value`);
    fs.writeFileSync(path.join(repo, '.env.local'), `${lines.join('\n')}\n`);
    git(repo, ['add', '.env.local']);
    git(repo, ['commit', '-q', '-m', 'add local']);
    git(repo, ['mv', '.env.local', 'notes.txt']);
    fs.writeFileSync(
      path.join(repo, 'notes.txt'),
      `${['TOKEN=rotated', ...lines.slice(1)].join('\n')}\n`,
    );
    git(repo, ['add', 'notes.txt']);
    const card = await tool().approval?.({ operation: 'diff', staged: true, cwd: repo });
    expect(card?.cardReason).toBe('reads a secret path (**/.env.*)');
  });

  // `--name-only -z` does not quote a non-ASCII folder the way plain output does
  // (`"\303\251/.env"`), whose trailing quote defeated the match.
  it('asks through a non-ASCII folder name', async () => {
    const repo = initRepo();
    fs.mkdirSync(path.join(repo, 'é'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'é/.env'), 'TOKEN=seed\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'unicode']);
    fs.writeFileSync(path.join(repo, 'é/.env'), 'TOKEN=rotated\n');
    const card = await tool().approval?.({ operation: 'diff', cwd: repo });
    expect(card?.cardReason).toBe('reads a secret path (**/.env)');
  });

  // The listing must not hand an option-shaped ref to git: `git show
  // --name-only --format= --output=x.txt` WRITES a file, and the handler's own
  // refusal would come after that write.
  it('refuses an option-shaped ref before the gate can write through it', async () => {
    const repo = initRepo();
    const victim = path.join(repo, 'victim.txt');
    fs.writeFileSync(victim, 'keep me\n');
    expect(
      await tool().approval?.({ operation: 'show', ref: '--output=victim.txt', cwd: repo }),
    ).toBeUndefined();
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep me\n');
    await expect(
      tool().handler(
        { operation: 'show', ref: '--output=victim.txt', cwd: repo },
        { beforeMutate: () => undefined },
      ),
    ).rejects.toThrow(/looks like an option/);
  });

  // `git show <blob-sha>` prints the blob and names no file, so no rule can
  // match it: the owner answers, and the hint names the form that does.
  it('asks for a bare blob sha whose file git cannot name', async () => {
    const repo = initRepo();
    const blob = git(repo, ['hash-object', '-w', path.join(repo, '.env')]).trim();
    const card = await tool().approval?.({ operation: 'show', ref: blob, cwd: repo });
    expect(card?.dangerous).toBe(true);
    expect(card?.cardReason).toBe('prints contents whose file git does not name');
    expect(card?.declineHint).toContain('ref:path');
  });
});
