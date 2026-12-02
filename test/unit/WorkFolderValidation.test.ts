import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateWorkFolder } from '../../src/util/workFolderValidation';

const execFileAsync = promisify(execFile);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-work-folder-'));
const repo = path.join(root, 'repo');
const worktree = path.join(root, 'repo-worktree');
const unrelated = path.join(root, 'unrelated');
const notRepo = path.join(root, 'not-repo');

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync('git', args, { cwd, shell: false, windowsHide: true });
}

async function gitTopLevel(cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
    cwd,
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
  });
  return stdout.trim();
}

async function initRepo(folder: string): Promise<void> {
  fs.mkdirSync(folder, { recursive: true });
  await git(folder, 'init');
  await git(folder, 'config', 'user.email', 'work-folder-test@example.invalid');
  await git(folder, 'config', 'user.name', 'Work Folder Test');
  fs.writeFileSync(path.join(folder, 'README.md'), 'test\n');
  await git(folder, 'add', 'README.md');
  await git(folder, 'commit', '-m', 'initial');
}

beforeAll(async () => {
  fs.mkdirSync(notRepo);
  await initRepo(repo);
  await git(repo, 'worktree', 'add', '--detach', worktree);
  await initRepo(unrelated);
});

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('validateWorkFolder', () => {
  it('refuses a missing folder with the exact message', async () => {
    const missing = path.join(root, 'missing');
    expect(await validateWorkFolder(missing, repo)).toEqual({
      ok: false,
      missing: true,
      message: `Work folder ${missing} does not exist.`,
    });
  });

  it('refuses a directory outside git with the exact message', async () => {
    expect(await validateWorkFolder(notRepo, repo)).toEqual({
      ok: false,
      message: `Work folder ${notRepo} is not inside a git repository.`,
    });
  });

  it('refuses a worktree from another repository with the exact message', async () => {
    expect(await validateWorkFolder(unrelated, repo)).toEqual({
      ok: false,
      message: `Work folder ${unrelated} belongs to another repository, not the one open in this window (${repo}).`,
    });
  });

  it("refuses the window's own folder with the exact message", async () => {
    expect(await validateWorkFolder(repo, repo)).toEqual({
      ok: false,
      message: `Work folder ${repo} is this window's own folder; leave the folder out to work there.`,
    });
  });

  it('refuses a subfolder and names the containing worktree root exactly', async () => {
    const subfolder = path.join(worktree, 'src');
    fs.mkdirSync(subfolder);
    const topLevel = await gitTopLevel(subfolder);
    expect(await validateWorkFolder(subfolder, repo)).toEqual({
      ok: false,
      message: `Work folder ${subfolder} is inside the worktree ${topLevel}; give the worktree's root folder.`,
    });
  });

  it('accepts a sibling worktree and returns its root', async () => {
    expect(await validateWorkFolder(worktree, repo)).toEqual({
      ok: true,
      folder: path.resolve(await gitTopLevel(worktree)),
    });
  });
});
