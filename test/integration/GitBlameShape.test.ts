import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { workspace as mockWorkspace } from '../support/vscode';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeGitReadTool } from '../../src/tools/gitReadTool';

/**
 * `git_read` blame shape (docs/plans/TOOL_BUGS_FIX_PLAN.md F2).
 *
 * The tool always ran `git blame --line-porcelain` and returned it whole, so
 * every source line came back with its full commit header: author, author-mail,
 * author-time, author-tz, committer, committer-mail, committer-time,
 * committer-tz, summary, previous, filename. Blaming 40 lines cost 40 blocks for
 * the four facts a caller wants, and the answer tripped the inline cap that
 * plain blame fits under. The default is now one line per source line; the
 * blocks stay available behind `porcelain: true`.
 */

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Tester Person',
  GIT_AUTHOR_EMAIL: 'tester@example.invalid',
  GIT_COMMITTER_NAME: 'Committer Person',
  GIT_COMMITTER_EMAIL: 'committer@example.invalid',
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' });
}

describe('git_read blame default shape', () => {
  let ws: string;

  beforeEach(() => {
    ws = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-blame-')));
    git(ws, ['init', '-q', '-b', 'main']);
    git(ws, ['config', 'user.name', 'Tester Person']);
    git(ws, ['config', 'user.email', 'tester@example.invalid']);
    git(ws, ['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(ws, 'f.txt'), 'alpha\n', 'utf8');
    git(ws, ['add', 'f.txt']);
    git(ws, [
      'commit',
      '-q',
      '-m',
      'first',
      '--date=2026-01-02T13:45:00 +0200',
      '--author=Tester Person <tester@example.invalid>',
    ]);
    fs.writeFileSync(path.join(ws, 'f.txt'), 'alpha\nbeta\n', 'utf8');
    git(ws, ['add', 'f.txt']);
    git(ws, [
      'commit',
      '-q',
      '-m',
      'second',
      '--date=2026-02-03T08:00:00 -0500',
      '--author=Second Author <second@example.invalid>',
    ]);
    // A third line, written but never committed.
    fs.writeFileSync(path.join(ws, 'f.txt'), 'alpha\nbeta\ngamma\n', 'utf8');
    mockWorkspace.workspaceFolders.splice(0, Infinity, { uri: vscode.Uri.file(ws) });
  });

  afterEach(() => {
    mockWorkspace.workspaceFolders.splice(0);
    fs.rmSync(ws, { recursive: true, force: true });
  });

  it('answers one line per source line: sha, author, author date, line number, text', async () => {
    const firstSha = git(ws, ['rev-parse', 'HEAD~1']).trim().slice(0, 8);
    const secondSha = git(ws, ['rev-parse', 'HEAD']).trim().slice(0, 8);
    const result = await makeGitReadTool().handler({
      operation: 'blame',
      cwd: ws,
      path: 'f.txt',
    });
    // Each date is the author date in the author's own timezone: the first
    // commit was made 11:45 UTC, which is 13:45 at +0200 (2026-01-02), and the
    // second 13:00 UTC, which is 08:00 at -0500 (2026-02-03).
    expect(result).toBe(
      `${firstSha} Tester Person 2026-01-02 1: alpha\n` +
        `${secondSha} Second Author 2026-02-03 2: beta\n` +
        'not committed 3: gamma',
    );
  });

  it('keeps the full per-line header blocks only when the caller asks for them', async () => {
    const result = await makeGitReadTool().handler({
      operation: 'blame',
      cwd: ws,
      path: 'f.txt',
      verbose: true,
    });
    expect(result).toContain('\nauthor Second Author\n');
    expect(result).toContain('\ncommitter Committer Person\n');
    expect(result).toContain('filename f.txt\n');
    expect(result).toContain('summary second\n');
  });

  it('honours start_line and end_line in the compact shape', async () => {
    const secondSha = git(ws, ['rev-parse', 'HEAD']).trim().slice(0, 8);
    const result = await makeGitReadTool().handler({
      operation: 'blame',
      cwd: ws,
      path: 'f.txt',
      start_line: 2,
      end_line: 2,
    });
    expect(result).toBe(`${secondSha} Second Author 2026-02-03 2: beta`);
  });
});
