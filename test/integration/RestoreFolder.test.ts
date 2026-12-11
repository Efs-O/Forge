import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { workspace as mockWorkspace } from '../support/vscode';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeRestoreFileTool } from '../../src/tools/gitTools';
import { describeRestoreCard } from '../../src/tools/restoreFolderCounts';
import type { RegisteredTool, ToolApprovalMetadata } from '../../src/tools/ToolRegistry';

/**
 * `restore_file` with a folder path (docs/plans/TOOL_BUGS_FIX_PLAN.md F4).
 *
 * Refusing `git checkout -- src test webview-ui scripts docs` (1,881 files) named
 * only `restore_file`, and nothing said whether that tool could take a folder or
 * had to be handed every file. It already ran `git checkout <ref> -- <path>`, so
 * the folder worked; what was missing was the card. A folder restores every
 * tracked file under it, so the card now names the folder with the number of
 * tracked files under it and how many of those carry uncommitted changes the
 * restore throws away — and Clanker, which answers a single-file restore itself,
 * asks the owner about a folder.
 */

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Forge Test',
  GIT_AUTHOR_EMAIL: 'forge@test.invalid',
  GIT_COMMITTER_NAME: 'Forge Test',
  GIT_COMMITTER_EMAIL: 'forge@test.invalid',
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' });
}

function syncApproval(
  approval: RegisteredTool['approval'],
  args: Record<string, unknown>,
): ToolApprovalMetadata {
  if (!approval) throw new Error('restore_file has no approval callback');
  const result = approval(args);
  if (result instanceof Promise) throw new Error('expected a synchronous approval');
  if (result === undefined) throw new Error('expected approval metadata');
  return result;
}

describe('restore_file with a folder path', () => {
  let ws: string;

  beforeEach(() => {
    ws = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-restore-folder-')));
    git(ws, ['init', '-q', '-b', 'main']);
    git(ws, ['config', 'user.name', 'Forge Test']);
    git(ws, ['config', 'user.email', 'forge@test.invalid']);
    git(ws, ['config', 'core.autocrlf', 'false']);
    fs.mkdirSync(path.join(ws, 'src', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'a.ts'), 'a\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'src', 'b.ts'), 'b\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'src', 'nested', 'c.ts'), 'c\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'top.txt'), 'top\n', 'utf8');
    git(ws, ['add', '.']);
    git(ws, ['commit', '-q', '-m', 'fixture']);
    // Two edits and a delete inside `src`, and one outside it.
    fs.writeFileSync(path.join(ws, 'src', 'a.ts'), 'a edited\n', 'utf8');
    fs.rmSync(path.join(ws, 'src', 'b.ts'));
    fs.writeFileSync(path.join(ws, 'src', 'nested', 'c.ts'), 'c edited\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'top.txt'), 'top edited\n', 'utf8');
    mockWorkspace.workspaceFolders.splice(0, Infinity, { uri: vscode.Uri.file(ws) });
  });

  afterEach(() => {
    mockWorkspace.workspaceFolders.splice(0);
    fs.rmSync(ws, { recursive: true, force: true });
  });

  it('restores every tracked file under the folder and names what it replaced', async () => {
    const result = await makeRestoreFileTool().handler({ paths: ['src'], cwd: ws });
    expect(fs.readFileSync(path.join(ws, 'src', 'a.ts'), 'utf8')).toBe('a\n');
    expect(fs.existsSync(path.join(ws, 'src', 'b.ts'))).toBe(true);
    expect(fs.readFileSync(path.join(ws, 'src', 'nested', 'c.ts'), 'utf8')).toBe('c\n');
    // The folder outside the restore is untouched.
    expect(fs.readFileSync(path.join(ws, 'top.txt'), 'utf8')).toBe('top edited\n');
    expect(result).toBe(
      'Restored from HEAD: src\n' +
        'These had uncommitted changes, now replaced: src/a.ts, src/b.ts, src/nested/c.ts. ' +
        'If they were not yours, tell the user: Undo brings them back.',
    );
  });

  it('shows the folder on the card with both counts, and stops Clanker', async () => {
    const approval = syncApproval(makeRestoreFileTool().approval, { paths: ['src'], cwd: ws });
    expect(approval.detail).toBe(
      'About to overwrite from git HEAD:\n' +
        'src (folder: 3 tracked files, 3 with uncommitted changes)\n' +
        'Any uncommitted changes to these paths are discarded.',
    );
    expect(approval.clankerStop).toBe(true);
  });

  // docs/plans/CLANKER_GATES_AND_POLICY_SPLIT_PLAN.md phase 1.3, acceptance #3:
  // the stop is for what a restore actually throws away. A folder whose tracked
  // files are clean, or deleted (restoring brings a deleted file back), carries
  // nothing, so Clanker answers it; anything else, and a folder git could not
  // count, still asks the owner.
  it('lets Clanker answer a folder whose only changes are deletions', () => {
    git(ws, ['checkout', '--', 'src/a.ts', 'src/nested/c.ts']);
    expect(describeRestoreCard('HEAD', ['src'], ws)).toEqual({
      detail:
        'About to overwrite from git HEAD:\n' +
        'src (folder: 3 tracked files, 1 with uncommitted changes)\n' +
        'Any uncommitted changes to these paths are discarded.',
      folder: true,
      modifiedCount: 0,
    });
    const approval = syncApproval(makeRestoreFileTool().approval, { paths: ['src'], cwd: ws });
    expect(approval.clankerStop).toBeUndefined();
  });

  it('lets Clanker answer a clean folder', () => {
    git(ws, ['checkout', '--', '.']);
    const card = describeRestoreCard('HEAD', ['src'], ws);
    expect(card.folder).toBe(true);
    expect(card.modifiedCount).toBe(0);
    const approval = syncApproval(makeRestoreFileTool().approval, { paths: ['src'], cwd: ws });
    expect(approval.clankerStop).toBeUndefined();
  });

  it('stops Clanker on unmerged rows, which are content someone still has to resolve', () => {
    git(ws, ['checkout', '--', '.']);
    git(ws, ['checkout', '-q', '-b', 'theirs']);
    fs.writeFileSync(path.join(ws, 'src', 'a.ts'), 'a theirs\n', 'utf8');
    fs.rmSync(path.join(ws, 'src', 'nested', 'c.ts'));
    fs.writeFileSync(path.join(ws, 'src', 'conflict.ts'), 'theirs\n', 'utf8');
    git(ws, ['add', '.']);
    git(ws, ['commit', '-q', '-m', 'theirs']);
    git(ws, ['checkout', '-q', 'main']);
    fs.rmSync(path.join(ws, 'src', 'a.ts'));
    fs.writeFileSync(path.join(ws, 'src', 'nested', 'c.ts'), 'c ours\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'src', 'conflict.ts'), 'ours\n', 'utf8');
    git(ws, ['add', '.']);
    git(ws, ['commit', '-q', '-m', 'ours']);
    try {
      // The merge stops on its own conflicts: that is the state being tested.
      git(ws, ['merge', '-q', 'theirs']);
    } catch {
      // expected
    }
    const status = git(ws, ['status', '--porcelain', '--untracked-files=no', '--', 'src']);
    // Deleted by us / modified by them, modified by us / deleted by them, and
    // added on both sides. None of them is a deletion a restore simply undoes.
    expect(status).toContain('DU src/a.ts');
    expect(status).toContain('UD src/nested/c.ts');
    expect(status).toContain('AA src/conflict.ts');
    const card = describeRestoreCard('HEAD', ['src'], ws);
    expect(card.folder).toBe(true);
    expect(card.modifiedCount).toBe(3);
    const approval = syncApproval(makeRestoreFileTool().approval, { paths: ['src'], cwd: ws });
    expect(approval.clankerStop).toBe(true);
  });

  it('counts only tracked changes, not untracked files the restore leaves alone', async () => {
    fs.writeFileSync(path.join(ws, 'src', 'new.ts'), 'new\n', 'utf8');
    const approval = syncApproval(makeRestoreFileTool().approval, { paths: ['src'], cwd: ws });
    expect(approval.detail).toBe(
      'About to overwrite from git HEAD:\n' +
        'src (folder: 3 tracked files, 3 with uncommitted changes)\n' +
        'Any uncommitted changes to these paths are discarded.',
    );
  });

  // A folder git cannot answer for — outside any repository, or a git that never
  // returns inside `CARD_GIT_TIMEOUT_MS` — still reads as a folder, so the owner
  // is still asked; only the two counts are missing.
  it('shows a folder with no counts when git cannot answer', () => {
    const outside = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'forge-restore-norepo-')),
    );
    try {
      fs.mkdirSync(path.join(outside, 'plain'));
      const approval = syncApproval(makeRestoreFileTool().approval, {
        paths: ['plain'],
        cwd: outside,
      });
      expect(approval.detail).toBe(
        'About to overwrite from git HEAD:\nplain (folder)\n' +
          'Any uncommitted changes to these paths are discarded.',
      );
      expect(approval.clankerStop).toBe(true);
      // The card's own flag, which is what that stop is built from.
      expect(describeRestoreCard('HEAD', ['plain'], outside)).toEqual({
        detail:
          'About to overwrite from git HEAD:\nplain (folder)\n' +
          'Any uncommitted changes to these paths are discarded.',
        folder: true,
      });
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('leaves a single-file card as it was and Clanker answering it', async () => {
    const approval = syncApproval(makeRestoreFileTool().approval, { paths: ['top.txt'], cwd: ws });
    expect(approval.detail).toBe(
      'About to overwrite from git HEAD:\ntop.txt\n' +
        'Any uncommitted changes to these paths are discarded.',
    );
    expect(approval.clankerStop).toBeUndefined();
  });
});
