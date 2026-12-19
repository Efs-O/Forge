import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { workspace as mockWorkspace } from '../support/vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeShellTool } from '../../src/tools/shellTool';
import { TEST_BASH } from '../support/bash';
import {
  clearConversationSecretState,
  exfilTaintTestStore,
  hasConversationReadSecret,
} from '../support/stateStores';
import type { ForgeConfig } from '../../src/config/types';
import { makeWebFetchTool } from '../../src/tools/fetchTool';

/**
 * web_fetch pins its vetted DNS answer into an undici dispatcher, so a global
 * `fetch` stub never sees its requests; inject both adapters to stay offline.
 */
function offlineWebFetch(fetchImpl: (url: string) => Promise<Response>) {
  return makeWebFetchTool({
    exfilTaint: exfilTaintTestStore,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetch: (url) => fetchImpl(url),
  });
}

function initializeGitRepo(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Forge Test'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'forge@test.invalid'], { cwd: root });
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'fixture\n', 'utf8');
  execFileSync('git', ['add', 'tracked.txt'], { cwd: root });
  execFileSync('git', ['commit', '-m', 'fixture commit'], { cwd: root });
}

function initializeNpmFixture(root: string): void {
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      scripts: {
        test: 'node -e "console.log(\'fixture tests passed\')"',
        build: 'node -e "console.log(\'fixture build passed\')"',
      },
    }),
    'utf8',
  );
}
import { makeGitReadTool } from '../../src/tools/gitReadTool';
import { makeBranchTool, makeCommitTool, makeStageTool } from '../../src/tools/gitTools';
import { resolveToolPermissions } from '../../src/tools/PermissionResolver';
import { createTestToolRegistry } from '../support/testToolRegistry';
import { makeWebSearchTool } from '../../src/tools/searchTool';
import { removeTreeWhenFree } from '../support/removeTempTree';

describe('isolated process, Git, and web tool execution', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-process-tools-'));
    mockWorkspace.workspaceFolders.splice(0, Infinity, { uri: vscode.Uri.file(root) });
  });

  afterEach(async () => {
    mockWorkspace.workspaceFolders.splice(0);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await removeTreeWhenFree(root);
  });

  it.skipIf(!TEST_BASH)(
    'executes a shell command in the temporary workspace',
    async () => {
      await expect(
        makeShellTool({
          bashPath: TEST_BASH,
          getConfig: () => ({ permissions: { exec: { shell: 'bash' } } }) as never,
        }).handler(
          {
            command: `node -e "process.stdout.write('fixture command')"`,
            cwd: '.',
            timeout: 10_000,
          },
          { beforeMutate: () => {} },
        ),
      ).resolves.toContain('fixture command');
    },
    10_000,
  );

  it.skipIf(!TEST_BASH)(
    'executes the temporary workspace package test script through npm',
    async () => {
      initializeNpmFixture(root);
      await expect(
        makeShellTool({ bashPath: TEST_BASH }).handler(
          { command: 'npm test', cwd: '.' },
          { beforeMutate: () => {} },
        ),
      ).resolves.toContain('fixture tests passed');
    },
    60_000,
  );

  it.skipIf(!TEST_BASH)(
    'executes the temporary workspace package build script through npm',
    async () => {
      initializeNpmFixture(root);
      await expect(
        makeShellTool({ bashPath: TEST_BASH }).handler(
          { command: 'npm run build', cwd: '.' },
          { beforeMutate: () => {} },
        ),
      ).resolves.toContain('fixture build passed');
    },
    60_000,
  );

  it('returns the branch before the clean-tree status', async () => {
    initializeGitRepo(root);

    await expect(makeGitReadTool().handler({ operation: 'status' })).resolves.toBe(
      'On branch main.\nNo changes.',
    );
  });

  it('returns the branch before dirty-tree paths', async () => {
    initializeGitRepo(root);
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'changed\n', 'utf8');

    await expect(makeGitReadTool().handler({ operation: 'status' })).resolves.toBe(
      'On branch main.\nM tracked.txt',
    );
  });

  it('returns a short detached HEAD before the clean-tree status', async () => {
    initializeGitRepo(root);
    execFileSync('git', ['checkout', '--detach', 'HEAD'], { cwd: root });
    const shortSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();

    await expect(makeGitReadTool().handler({ operation: 'status' })).resolves.toBe(
      `HEAD detached at ${shortSha}.\nNo changes.`,
    );
  });

  it('executes every Git handler through CLI discovery, with no Git extension present', async () => {
    const gitRead = makeGitReadTool();
    // The VS Code Git extension is deliberately absent here. Every tool below
    // used to need it: the log operation, `create_branch` and `switch_branch` went
    // through its wrapper methods, and repository discovery went through its
    // repository list, so all three failed outright in a window where the
    // extension was unavailable while the status operation beside them worked.
    vi.spyOn(vscode.extensions, 'getExtension').mockReturnValue(undefined as never);

    execFileSync('git', ['init', '-b', 'main'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Forge Test'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'forge@test.invalid'], { cwd: root });
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'fixture\n', 'utf8');
    execFileSync('git', ['add', 'tracked.txt'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'fixture commit\n\nbody line'], { cwd: root });
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'changed\n', 'utf8');

    await expect(gitRead.handler({ operation: 'status' })).resolves.toBe(
      'On branch main.\nM tracked.txt',
    );

    const log = String(await gitRead.handler({ operation: 'log', max_entries: 1 }));
    // First line of the raw body, not git's normalised subject.
    expect(log).toContain('fixture commit (Forge Test, ');
    expect(log).not.toContain('body line');

    await expect(gitRead.handler({ operation: 'diff', staged: false })).resolves.toContain(
      '-fixture',
    );
    // The compact blame shape names an uncommitted line as `not committed`.
    await expect(gitRead.handler({ operation: 'blame', path: 'tracked.txt' })).resolves.toContain(
      'not committed 1: changed',
    );
    await expect(gitRead.handler({ operation: 'show', ref: 'HEAD' })).resolves.toContain('fixture');
    // Per-file diff and a bad ref go through the bounded async runner (U16-01):
    // a git failure is an error, not stderr returned as the result.
    await expect(gitRead.handler({ operation: 'diff', path: 'tracked.txt' })).resolves.toContain(
      '+changed',
    );
    await expect(gitRead.handler({ operation: 'show', ref: 'no-such-ref' })).rejects.toThrow(
      /git show failed/,
    );

    await expect(
      makeBranchTool().handler({ action: 'create', name: 'feature', from: 'HEAD' }),
    ).resolves.toBe('Branch created: feature');
    expect(currentBranch(root)).toBe('feature');
    await expect(makeBranchTool().handler({ action: 'switch', name: 'main' })).resolves.toBe(
      'Switched to main',
    );
    expect(currentBranch(root)).toBe('main');

    // Acceptance #9: the refusal must name the tool that fixes it, not just
    // state the rule -- see docs/plans/TOOL_ERROR_PROMPT_PLAN.md.
    await expect(makeCommitTool().handler({ message: 'empty' })).rejects.toThrow(
      /nothing is staged\. Call stage with the paths to commit first, or git_read with operation "status"/u,
    );
    await expect(makeStageTool().handler({ paths: ['tracked.txt'] })).resolves.toContain(
      'tracked.txt',
    );
    await expect(gitRead.handler({ operation: 'status' })).resolves.toBe(
      'On branch main.\nM tracked.txt [staged]',
    );
    await expect(makeCommitTool().handler({ message: 'next' })).resolves.toBe('Committed: next');
  }, 15_000);

  /** The exfil taint, tested at the seam that writes it: the handler, after the
   *  read actually ran. `permissions.secret_paths_allow` skips that read's card
   *  and nothing else (docs/plans/EXFIL_GATES_PLAN.md, and case 5 of the
   *  2026-10-28 live security test, where an unattended chat read an allow-listed
   *  `.env` and then fetched a new host with no card). An approval-hook test
   *  cannot show this, because the hook never writes the flag. */
  describe('a secret that really printed marks the chat that printed it', () => {
    const allow = {
      permissions: { secret_paths_allow: ['.env'] },
    } as unknown as ForgeConfig;

    beforeEach(() => {
      execFileSync('git', ['init', '-b', 'main'], { cwd: root });
      execFileSync('git', ['config', 'user.name', 'Forge Test'], { cwd: root });
      execFileSync('git', ['config', 'user.email', 'forge@test.invalid'], { cwd: root });
      fs.writeFileSync(path.join(root, '.env'), 'API_KEY=secret-value\n', 'utf8');
      fs.writeFileSync(path.join(root, 'notes.md'), 'nothing secret\n', 'utf8');
      execFileSync('git', ['add', '.env', 'notes.md'], { cwd: root });
      execFileSync('git', ['commit', '-m', 'fixture'], { cwd: root });
    });
    afterEach(() => clearConversationSecretState());

    it('git_read show of an allow-listed .env prints it and marks the chat', async () => {
      const tool = makeGitReadTool({ getConfig: () => allow, exfilTaint: exfilTaintTestStore });
      // No card: this is the path the owner allowed. It is still a secret read.
      expect(await tool.approval?.({ operation: 'show', ref: 'HEAD:.env' })).toBeUndefined();
      await expect(
        tool.handler(
          { operation: 'show', ref: 'HEAD:.env' },
          { beforeMutate: () => undefined, conversationId: 'git-allow' },
        ),
      ).resolves.toContain('API_KEY=secret-value');
      expect(hasConversationReadSecret('git-allow')).toBe(true);
      // What the allow list did not name is still gated, and still marks.
      expect(await tool.approval?.({ operation: 'show', ref: 'HEAD:notes.md' })).toBeUndefined();
    });

    // BL-079: the mark has to land the same way when the call named no path at
    // all — an unpathed diff, or a commit show — since those print the file too.
    it('marks the chat for an unpathed diff and a commit show that printed it', async () => {
      const tool = makeGitReadTool({ getConfig: () => allow, exfilTaint: exfilTaintTestStore });
      fs.writeFileSync(path.join(root, '.env'), 'API_KEY=rotated-value\n', 'utf8');
      expect(await tool.approval?.({ operation: 'diff' })).toBeUndefined();
      await expect(
        tool.handler(
          { operation: 'diff' },
          { beforeMutate: () => undefined, conversationId: 'git-diff-all' },
        ),
      ).resolves.toContain('rotated-value');
      expect(hasConversationReadSecret('git-diff-all')).toBe(true);
      execFileSync('git', ['commit', '-aqm', 'rotate'], { cwd: root });
      expect(await tool.approval?.({ operation: 'show', ref: 'HEAD' })).toBeUndefined();
      await expect(
        tool.handler(
          { operation: 'show', ref: 'HEAD' },
          { beforeMutate: () => undefined, conversationId: 'git-show-commit' },
        ),
      ).resolves.toContain('rotated-value');
      expect(hasConversationReadSecret('git-show-commit')).toBe(true);
    });

    it('a git_read that printed no file contents marks nothing', async () => {
      const tool = makeGitReadTool({ getConfig: () => allow });
      await expect(
        tool.handler({ operation: 'log' }, { beforeMutate: () => {}, conversationId: 'git-log' }),
      ).resolves.toContain('fixture');
      expect(hasConversationReadSecret('git-log')).toBe(false);
    });

    it.skipIf(!TEST_BASH)(
      'shell cat of an allow-listed .env marks the chat, and cat of an ordinary file does not',
      async () => {
        const tool = makeShellTool({
          bashPath: TEST_BASH,
          getConfig: () => allow,
          exfilTaint: exfilTaintTestStore,
        });
        await expect(
          tool.handler(
            { command: 'cat .env', cwd: '.' },
            { beforeMutate: () => undefined, conversationId: 'shell-allow' },
          ),
        ).resolves.toContain('API_KEY=secret-value');
        expect(hasConversationReadSecret('shell-allow')).toBe(true);
        await expect(
          tool.handler(
            { command: 'cat notes.md', cwd: '.' },
            { beforeMutate: () => undefined, conversationId: 'shell-plain' },
          ),
        ).resolves.toContain('nothing secret');
        expect(hasConversationReadSecret('shell-plain')).toBe(false);
      },
      15_000,
    );
  });

  it('never restores a file that shares the requested branch name', async () => {
    vi.spyOn(vscode.extensions, 'getExtension').mockReturnValue(undefined as never);
    execFileSync('git', ['init', '-b', 'main'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Forge Test'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'forge@test.invalid'], { cwd: root });
    // A tracked file whose name is also the branch name. `git checkout main`
    // with no `--` restores this file from the index and stays on the current
    // branch -- silently discarding edits instead of switching.
    fs.writeFileSync(path.join(root, 'main'), 'committed\n', 'utf8');
    execFileSync('git', ['add', 'main'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'fixture'], { cwd: root });
    execFileSync('git', ['checkout', '-b', 'feature'], { cwd: root });
    fs.writeFileSync(path.join(root, 'main'), 'edited\n', 'utf8');

    await expect(makeBranchTool().handler({ action: 'switch', name: 'main' })).resolves.toBe(
      'Switched to main',
    );
    expect(currentBranch(root)).toBe('main');
  });

  it('rejects option-like and control-character branch arguments before spawning git', async () => {
    vi.spyOn(vscode.extensions, 'getExtension').mockReturnValue(undefined as never);
    execFileSync('git', ['init', '-b', 'main'], { cwd: root });

    await expect(makeBranchTool().handler({ action: 'switch', name: '--orphan' })).rejects.toThrow(
      /looks like an option/u,
    );
    await expect(
      makeBranchTool().handler({ action: 'create', name: 'ok', from: '--force' }),
    ).rejects.toThrow(/looks like an option/u);
    await expect(makeBranchTool().handler({ action: 'create', name: 'bad\nname' })).rejects.toThrow(
      /control characters/u,
    );
    await expect(makeGitReadTool().handler({ operation: 'log', max_entries: 0 })).rejects.toThrow(
      /max_entries must be an integer/u,
    );
  });

  it('lists local branches without requiring name, and marks the current branch', async () => {
    vi.spyOn(vscode.extensions, 'getExtension').mockReturnValue(undefined as never);
    execFileSync('git', ['init', '-b', 'main'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Forge Test'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'forge@test.invalid'], { cwd: root });
    fs.writeFileSync(path.join(root, 'a.txt'), 'a\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: root });
    execFileSync('git', ['branch', 'feature'], { cwd: root });

    const listed = await makeBranchTool().handler({ action: 'list' });
    expect(listed).toContain('* main');
    expect(listed).toContain('feature');

    const branchTool = makeBranchTool();
    expect(branchTool.permission).toBe('git-write');
    expect(branchTool.additionalPermissionsForArgs).toBeUndefined();
  });

  it('keeps stage, commit and every branch action under git-write only', () => {
    const registry = createTestToolRegistry();
    const stageTool = makeStageTool();
    const commitTool = makeCommitTool();
    const branchTool = makeBranchTool();

    expect(stageTool.permission).toBe('git-write');
    expect(stageTool.additionalPermissionsForArgs).toBeUndefined();
    expect(commitTool.permission).toBe('git-write');
    expect(commitTool.additionalPermissionsForArgs).toBeUndefined();

    const writeOnly = resolveToolPermissions({
      permissions: { git: { read: false, write: true } },
    } as ForgeConfig);
    expect(registry.isAllowed(stageTool, writeOnly)).toBe(true);
    expect(() => registry.assertAllowed(stageTool, writeOnly, { paths: ['a.txt'] })).not.toThrow();
    expect(registry.isAllowed(commitTool, writeOnly)).toBe(true);
    expect(() => registry.assertAllowed(commitTool, writeOnly, { message: 'msg' })).not.toThrow();
    // branch needs only git-write, as before the list action existed: read:false must not block it.
    expect(registry.isAllowed(branchTool, writeOnly)).toBe(true);
    expect(() => registry.assertAllowed(branchTool, writeOnly, { action: 'list' })).not.toThrow();
    expect(() =>
      registry.assertAllowed(branchTool, writeOnly, { action: 'create', name: 'feat' }),
    ).not.toThrow();

    const readOnly = resolveToolPermissions({
      permissions: { git: { read: true, write: false } },
    } as ForgeConfig);
    expect(registry.isAllowed(stageTool, readOnly)).toBe(false);
    expect(() => registry.assertAllowed(stageTool, readOnly, { paths: ['a.txt'] })).toThrow(
      /not available in this conversation/,
    );
    expect(registry.isAllowed(commitTool, readOnly)).toBe(false);
    expect(() => registry.assertAllowed(commitTool, readOnly, { message: 'msg' })).toThrow(
      /not available in this conversation/,
    );
    expect(registry.isAllowed(branchTool, readOnly)).toBe(false);
    expect(() =>
      registry.assertAllowed(branchTool, readOnly, { action: 'create', name: 'feat' }),
    ).toThrow(/not available in this conversation/);
  });

  it('requires name for create, switch, and delete', async () => {
    vi.spyOn(vscode.extensions, 'getExtension').mockReturnValue(undefined as never);
    execFileSync('git', ['init', '-b', 'main'], { cwd: root });
    const tool = makeBranchTool();

    for (const action of ['create', 'switch', 'delete'] as const) {
      await expect(tool.handler({ action })).rejects.toThrow(`action '${action}' needs name`);
    }
  });

  it('deletes a merged branch with -d, refuses current branch, and refuses unmerged branch', async () => {
    vi.spyOn(vscode.extensions, 'getExtension').mockReturnValue(undefined as never);
    execFileSync('git', ['init', '-b', 'main'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Forge Test'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'forge@test.invalid'], { cwd: root });
    fs.writeFileSync(path.join(root, 'a.txt'), 'a\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: root });

    const tool = makeBranchTool();
    // Create and merge a branch -> delete succeeds
    execFileSync('git', ['branch', 'merged-ok'], { cwd: root });
    await expect(tool.handler({ action: 'delete', name: 'merged-ok' })).resolves.toBe(
      'Deleted branch: merged-ok',
    );

    // Current branch -> refused, names switch
    await expect(tool.handler({ action: 'delete', name: 'main' })).rejects.toThrow(/switch/iu);

    // Unmerged branch -> refused with git's refusal plus merge/owner guidance
    execFileSync('git', ['checkout', '-b', 'unmerged'], { cwd: root });
    fs.writeFileSync(path.join(root, 'b.txt'), 'b\n', 'utf8');
    execFileSync('git', ['add', 'b.txt'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'wip'], { cwd: root });
    execFileSync('git', ['checkout', 'main'], { cwd: root });

    await expect(tool.handler({ action: 'delete', name: 'unmerged' })).rejects.toThrow(
      /not fully merged[\s\S]*Merge it first, or ask the owner/iu,
    );
  });

  it('reports an empty history rather than a failure, and a bad ref rather than an empty log', async () => {
    vi.spyOn(vscode.extensions, 'getExtension').mockReturnValue(undefined as never);
    execFileSync('git', ['init', '-b', 'main'], { cwd: root });

    await expect(makeGitReadTool().handler({ operation: 'log' })).resolves.toBe('No commits.');
    await expect(
      makeGitReadTool().handler({ operation: 'log', branch: 'no-such-branch' }),
    ).rejects.toThrow(/git log/u);
  });

  it('frames log records so separator characters in a message cannot split them', async () => {
    vi.spyOn(vscode.extensions, 'getExtension').mockReturnValue(undefined as never);
    execFileSync('git', ['init', '-b', 'main'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Ünïcode Authör'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'forge@test.invalid'], { cwd: root });
    fs.writeFileSync(path.join(root, 'a.txt'), 'a\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: root });
    // \x1f and \x1e are exactly the control separators a naive --format would
    // have used as field delimiters. A commit message may contain them.
    execFileSync('git', ['commit', '-m', 'sep \x1f and \x1e and — em dash\n\nsecond para'], {
      cwd: root,
    });

    const log = String(await makeGitReadTool().handler({ operation: 'log' }));
    expect(log.split('\n')).toHaveLength(1);
    expect(log).toContain('sep \x1f and \x1e and — em dash');
    expect(log).toContain('Ünïcode Authör');
  });

  it('scopes git_read log to a file path and rejects paths outside the repo', async () => {
    vi.spyOn(vscode.extensions, 'getExtension').mockReturnValue(undefined as never);
    execFileSync('git', ['init', '-b', 'main'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'forge@test.invalid'], { cwd: root });

    fs.writeFileSync(path.join(root, 'a.txt'), 'a1\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'add a.txt'], { cwd: root });

    fs.writeFileSync(path.join(root, 'b.txt'), 'b1\n', 'utf8');
    execFileSync('git', ['add', 'b.txt'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'add b.txt'], { cwd: root });

    fs.writeFileSync(path.join(root, 'a.txt'), 'a2\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'update a.txt'], { cwd: root });

    const aLog = String(await makeGitReadTool().handler({ operation: 'log', path: 'a.txt' }));
    expect(aLog).toContain('update a.txt');
    expect(aLog).toContain('add a.txt');
    expect(aLog).not.toContain('add b.txt');
    expect(aLog.split('\n')).toHaveLength(2);

    await expect(
      makeGitReadTool().handler({ operation: 'log', path: '../outside.txt' }),
    ).rejects.toThrow(/no git repository contains "\.\.\/outside\.txt"/u);

    const outsideResolved = path.resolve(root, '../outside.txt');
    const repoRoot = fs.realpathSync.native(root);
    await expect(
      makeGitReadTool().handler({ operation: 'log', cwd: '.', path: '../outside.txt' }),
    ).rejects.toThrow(
      `git_read: path "../outside.txt" resolves to ${outsideResolved}, which is outside the repository that cwd "." selects (${repoRoot}). Pass a path inside that repository, relative to cwd or to the workspace root.`,
    );
  });

  it('executes fetch and search handlers with deterministic network adapters', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('tavily')) {
        return new Response(
          JSON.stringify({
            results: [
              { title: 'Fixture', url: 'https://example.com/result', content: 'Result text' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('<html><body>Fixture <b>page</b></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      offlineWebFetch(fetchMock).handler({ url: 'https://example.com/page', max_chars: 100 }),
    ).resolves.toContain('Fixture page');
    await expect(
      offlineWebFetch(fetchMock).handler({ url: 'http://127.0.0.1/private' }),
    ).rejects.toThrow('raw IP address not permitted: 127.0.0.1');
    const secrets = { get: async () => 'fixture-secret' } as unknown as vscode.SecretStorage;
    await expect(
      makeWebSearchTool(secrets, {
        provider: 'tavily',
        secret_key_name: 'search-key',
        max_results: 1,
      }).handler({ query: 'fixture' }),
    ).resolves.toContain('**Fixture**');
  });

  // Stop used to leave a search request running with no timeout (U16-04).
  it('aborts a Tavily search when the turn is stopped', async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init.signal as AbortSignal;
            signals.push(signal);
            signal.addEventListener('abort', () => reject(signal.reason));
          }),
      ),
    );
    const secrets = { get: async () => 'fixture-secret' } as unknown as vscode.SecretStorage;
    const tool = makeWebSearchTool(secrets, {
      provider: 'tavily',
      secret_key_name: 'k',
      max_results: 1,
    });
    const controller = new AbortController();
    const pending = tool.handler({ query: 'fixture' }, {
      abortSignal: controller.signal,
    } as Parameters<typeof tool.handler>[1]);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(signals[0]?.aborted).toBe(true);
  });
});

describe('web_fetch auth refusals', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('points a GitHub API 401 at the gh CLI, and leaves other hosts alone', async () => {
    const tool = offlineWebFetch(
      async () => new Response('{}', { status: 401, statusText: 'Unauthorized' }),
    );
    await expect(
      tool.handler({ url: 'https://api.github.com/search/code?q=sd-server' }),
    ).rejects.toThrow('`gh api <path>` or `gh search code <query>`');
    await expect(tool.handler({ url: 'https://example.com/private' })).rejects.toThrow(
      /^web_fetch: HTTP 401 Unauthorized$/,
    );
  });
});

function currentBranch(cwd: string): string {
  return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd,
    encoding: 'utf8',
  }).trim();
}
