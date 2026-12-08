import { createTestToolRegistry } from '../support/testToolRegistry';
import { lazyToolGroupTestState } from '../support/stateStores';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as vscode from 'vscode';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runInWorkFolder } from '../../src/util/workFolderScope';
import { defaultWorkspaceRoot, asRelativePath } from '../../src/util/WorkspacePaths';
import { makeListDirectoryTool } from '../../src/tools/listDirectoryTool';
import { makeFindFilesTool } from '../../src/tools/dirTools';
import {
  applyWorkFolderWriteGuard,
  workFolderPathRefusal,
} from '../../src/tools/workFolderWriteGuard';
import { makeLoadToolGroupTool } from '../../src/tools/toolGroupTools';
import { ALL_TOOL_PERMISSIONS } from '../../src/tools/ToolRegistry';
import { recordNativeLazyTool, resetLazyToolGroups } from '../support/stateStores';
import { makeBranchTool, makeCommitTool, makeStageTool } from '../../src/tools/gitTools';
import { makeShellTool } from '../../src/tools/shellTool';
import { makeEditNotebookCellTool } from '../../src/tools/notebookTools';
import { isToolAdvertisedInCurrentWorkFolder } from '../../src/tools/registerAllTools';
import {
  canonicalPath,
  nearestExistingDirectory,
  repoRootForWorkspace,
} from '../../src/tools/gitDiscovery';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-work-folder-tools-'));
const windowRoot = path.join(root, 'window');
const workFolder = path.join(root, 'worktree');
const tempRoot = path.join(root, 'temp');
const workspace = vscode.workspace as unknown as {
  workspaceFolders: Array<{ uri: { fsPath: string } }>;
};

beforeEach(() => {
  fs.mkdirSync(windowRoot, { recursive: true });
  fs.mkdirSync(workFolder, { recursive: true });
  fs.mkdirSync(tempRoot, { recursive: true });
  fs.writeFileSync(path.join(windowRoot, 'window.txt'), 'window');
  fs.writeFileSync(path.join(workFolder, 'work.txt'), 'work');
  workspace.workspaceFolders.splice(0, Infinity, { uri: { fsPath: windowRoot } });
});

afterEach(() => workspace.workspaceFolders.splice(0));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('tools follow the active work folder', () => {
  it('surfaces filesystem permission errors during repository path discovery', async () => {
    const location = path.join(root, 'blocked', 'new-file.ts');
    expect(() =>
      nearestExistingDirectory(location, location, (candidate) => {
        if (candidate === location) {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        }
        return { isDirectory: () => true };
      }),
    ).toThrow('permission denied');
  });

  it('uses the work folder for list_directory and find_files without cwd', async () => {
    await runInWorkFolder(workFolder, async () => {
      expect(defaultWorkspaceRoot()).toBe(workFolder);
      expect(asRelativePath(path.join(workFolder, 'work.txt'))).toBe('work.txt');
      expect(asRelativePath(path.join(windowRoot, 'window.txt'))).toBe(
        path.join(windowRoot, 'window.txt'),
      );
      const listing = await makeListDirectoryTool().handler({ path: '.' });
      expect(listing).toContain('work.txt');
      expect(listing).not.toContain('window.txt');

      // A stand-in for ripgrep (CI runners have no `rg`) that lists the
      // `.txt` files in the folder it was started in, so the result shows
      // which folder find_files ran in.
      const fakeRg = path.join(root, 'fake-rg.js');
      fs.writeFileSync(
        fakeRg,
        "process.stdout.write(require('fs').readdirSync(process.cwd()).filter((f) => f.endsWith('.txt')).join('\\n'));",
      );
      const find = makeFindFilesTool(() => ({
        command: process.execPath,
        argsPrefix: [fakeRg],
        candidates: [process.execPath, fakeRg],
      }));
      const found = await find.handler({ pattern: '**/*.txt' });
      expect(found).toBe('work.txt');
    });
  });

  it('keeps cwd-less shell execution rooted at the work folder', async () => {
    await runInWorkFolder(workFolder, async () => {
      // `shell` delegates its omitted cwd to this shared preview before spawn.
      const { execCwdPreview } = await import('../../src/tools/execHelpers');
      expect(execCwdPreview(undefined)).toBe(workFolder);
    });
  });

  it('selects the scoped worktree for cwd-less git discovery', async () => {
    execFileSync('git', ['init', '--quiet'], { cwd: windowRoot, stdio: 'ignore' });
    execFileSync('git', ['init', '--quiet'], { cwd: workFolder, stdio: 'ignore' });
    await runInWorkFolder(workFolder, async () => {
      expect(canonicalPath(await repoRootForWorkspace())).toBe(canonicalPath(workFolder));
    });
    expect(canonicalPath(await repoRootForWorkspace())).toBe(canonicalPath(windowRoot));
  });

  it('keeps workspace listing and relative display unchanged without a scope', async () => {
    workspace.workspaceFolders.splice(0, Infinity, { uri: { fsPath: windowRoot } });
    expect(defaultWorkspaceRoot()).toBe(windowRoot);
    const listing = await makeListDirectoryTool().handler({ path: '.' });
    expect(listing).toContain('window.txt');
    expect(listing).not.toContain('work.txt');
    expect(asRelativePath(vscode.Uri.file(path.join(windowRoot, 'window.txt')))).toBe('window.txt');
  });
});

describe('work-folder write refusal', () => {
  const guarded = applyWorkFolderWriteGuard({
    definition: {
      type: 'function',
      function: { name: 'write_file', description: '', parameters: { type: 'object' } },
    },
    permission: 'write',
    mutation: { paths: (args) => args['paths'] as string[] },
    handler: async () => 'written',
  });

  it('refuses the window folder before approval with the exact sentence', async () => {
    const target = path.join(windowRoot, 'window.txt');
    const expected = `This chat works in ${workFolder}; ${target} is in the window's folder, which belongs to another agent.`;
    await runInWorkFolder(workFolder, async () => {
      expect(guarded.refuseBeforeApproval?.({ paths: [target] })).toBe(`Error: ${expected}`);
      const error = await guarded.handler({ paths: [target] }).then(
        () => undefined,
        (caught: unknown) => caught as Error,
      );
      expect(error?.message).toBe(expected);
      expect(guarded.refuseBeforeApproval?.({ paths: [42, null] })).toBeUndefined();
    });
  });

  it('allows the work folder, temp directories and all paths without a scope', async () => {
    await runInWorkFolder(workFolder, async () => {
      expect(
        guarded.refuseBeforeApproval?.({ paths: [path.join(workFolder, 'new.txt')] }),
      ).toBeUndefined();
      expect(
        guarded.refuseBeforeApproval?.({ paths: [path.join(tempRoot, 'new.txt')] }),
      ).toBeUndefined();
      expect(workFolderPathRefusal(path.join(windowRoot, 'window.txt'))).toBe(
        `This chat works in ${workFolder}; ${path.join(windowRoot, 'window.txt')} is in the window's folder, which belongs to another agent.`,
      );
    });
    expect(
      guarded.refuseBeforeApproval?.({ paths: [path.join(windowRoot, 'window.txt')] }),
    ).toBeUndefined();
  });

  it('ignores malformed mutation path declarations without throwing', async () => {
    const malformed = applyWorkFolderWriteGuard({
      ...guarded,
      mutation: {
        paths: () => {
          throw new Error('bad shape');
        },
      },
    });
    await runInWorkFolder(workFolder, async () => {
      expect(malformed.refuseBeforeApproval?.({})).toBeUndefined();
    });
  });

  it('guards shell cwd and git stage, commit and branch before approval', async () => {
    const target = path.join(windowRoot, 'window.txt');
    const expected = `Error: This chat works in ${workFolder}; ${target} is in the window's folder, which belongs to another agent.`;
    await runInWorkFolder(workFolder, async () => {
      expect(makeShellTool().refuseBeforeApproval?.({ command: 'echo hi', cwd: target })).toBe(
        expected,
      );
      expect(
        makeShellTool().refuseBeforeApproval?.({ command: 'echo hi', cwd: tempRoot }),
      ).toBeUndefined();
      const tempResult = await makeShellTool().handler({
        command: 'node -p "process.cwd()"',
        cwd: tempRoot,
      });
      expect(tempResult).toContain(tempRoot);
      const shellCwdExpected = `This chat works in ${workFolder}; ${windowRoot} is in the window's folder, which belongs to another agent.`;
      const shellError = await makeShellTool()
        .handler({ command: 'node -p "process.cwd()"', cwd: windowRoot })
        .then(
          () => undefined,
          (caught: unknown) => caught as Error,
        );
      expect(shellError?.message).toBe(shellCwdExpected);
      for (const [tool, args] of [
        [makeStageTool(), { paths: [target] }],
        [makeCommitTool(), { message: 'test', cwd: target }],
        [makeBranchTool(), { action: 'create', name: 'test', cwd: target }],
      ] as const) {
        expect(tool.refuseBeforeApproval?.(args)).toBe(expected);
      }
    });
    expect(
      makeShellTool().refuseBeforeApproval?.({ command: 'echo hi', cwd: target }),
    ).toBeUndefined();
    expect(makeStageTool().refuseBeforeApproval?.({ paths: [target] })).toBeUndefined();
    expect(
      makeCommitTool().refuseBeforeApproval?.({ message: 'test', cwd: target }),
    ).toBeUndefined();
    expect(
      makeBranchTool().refuseBeforeApproval?.({ action: 'create', name: 'test', cwd: target }),
    ).toBeUndefined();
  });

  it('refuses writes through a junction before approval and allows the real work folder', async ({
    skip,
  }) => {
    const link = path.join(workFolder, 'window-link');
    try {
      fs.symlinkSync(windowRoot, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      skip();
    }
    const windowFileThroughLink = path.join(link, 'window.txt');
    const expected = `Error: This chat works in ${workFolder}; ${windowFileThroughLink} is in the window's folder, which belongs to another agent.`;
    await runInWorkFolder(workFolder, async () => {
      expect(makeShellTool().refuseBeforeApproval?.({ command: 'echo hi', cwd: link })).toBe(
        `Error: This chat works in ${workFolder}; ${link} is in the window's folder, which belongs to another agent.`,
      );
      expect(makeStageTool().refuseBeforeApproval?.({ paths: [windowFileThroughLink] })).toBe(
        expected,
      );
      expect(guarded.refuseBeforeApproval?.({ paths: [windowFileThroughLink] })).toBe(expected);
      expect(
        applyWorkFolderWriteGuard(makeEditNotebookCellTool()).refuseBeforeApproval?.({
          path: path.join(link, 'nb.ipynb'),
          cell_index: 0,
          source: 'x',
        }),
      ).toBe(
        `Error: This chat works in ${workFolder}; ${path.join(link, 'nb.ipynb')} is in the window's folder, which belongs to another agent.`,
      );
      expect(
        guarded.refuseBeforeApproval?.({ paths: [path.join(workFolder, 'work.txt')] }),
      ).toBeUndefined();
      expect(
        guarded.refuseBeforeApproval?.({ paths: [path.join(tempRoot, 'extra-root.txt')] }),
      ).toBeUndefined();
    });
    fs.rmSync(link, { recursive: true, force: true });
  });

  it.skipIf(process.platform !== 'win32')(
    'folds /drive spellings before refusing a window path',
    async () => {
      const drivePath = `/${windowRoot[0]!.toLowerCase()}${windowRoot.slice(2).replace(/\\/gu, '/')}/window.txt`;
      await runInWorkFolder(workFolder, async () => {
        expect(workFolderPathRefusal(drivePath)).toBe(
          `This chat works in ${workFolder}; ${drivePath} is in the window's folder, which belongs to another agent.`,
        );
      });
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'folds a /drive cwd and paths entry before guarding a git write',
    async () => {
      const toBash = (value: string): string =>
        `/${value[0]!.toLowerCase()}${value.slice(2).replace(/\\/gu, '/')}`;
      const bashWindowRoot = toBash(windowRoot);
      const bashWindowFile = `${bashWindowRoot}/window.txt`;
      const bashWorkFolder = toBash(workFolder);
      const windowRefusal = (supplied: string): string =>
        `Error: This chat works in ${workFolder}; ${supplied} is in the window's folder, which belongs to another agent.`;
      await runInWorkFolder(workFolder, async () => {
        // Without the fold, `path.resolve(windowRoot, '/c/…')` answers
        // `<drive>:\c\…`: inside neither root, so the guard failed open and the
        // write ran in the other agent's folder.
        expect(makeCommitTool().refuseBeforeApproval?.({ message: 'x', cwd: bashWindowRoot })).toBe(
          windowRefusal(bashWindowRoot),
        );
        expect(
          makeBranchTool().refuseBeforeApproval?.({
            action: 'create',
            name: 'x',
            cwd: bashWindowRoot,
          }),
        ).toBe(windowRefusal(bashWindowRoot));
        expect(makeStageTool().refuseBeforeApproval?.({ paths: [bashWindowFile] })).toBe(
          windowRefusal(bashWindowFile),
        );
        // A spelling that names this chat's own work folder stays allowed.
        expect(
          makeCommitTool().refuseBeforeApproval?.({ message: 'x', cwd: bashWorkFolder }),
        ).toBeUndefined();
        expect(
          makeStageTool().refuseBeforeApproval?.({ paths: [`${bashWorkFolder}/work.txt`] }),
        ).toBeUndefined();
      });
    },
  );
});

describe('tools workspace read guard', () => {
  it('allows only the two documented window-level files under src/tools', () => {
    const toolsRoot = path.resolve('src/tools');
    const files: string[] = [];
    const walk = (directory: string): void => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const absolute = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(absolute);
        else if (entry.isFile() && absolute.endsWith('.ts')) files.push(absolute);
      }
    };
    walk(toolsRoot);
    const disallowed = files.filter(
      (file) =>
        fs.readFileSync(file, 'utf8').includes('workspace.workspaceFolders') &&
        !['jobToolActions.ts', 'editDiagnosticsSource.ts'].includes(path.relative(toolsRoot, file)),
    );
    expect(disallowed).toEqual([]);
  });
});

describe('load_tool_group work-folder advertising', () => {
  beforeEach(() => resetLazyToolGroups());

  it('does not list or claim to enable excluded tools while scoped', async () => {
    const registry = createTestToolRegistry();
    registry.register({
      definition: {
        type: 'function',
        function: { name: 'rename_symbol', description: '', parameters: { type: 'object' } },
      },
      permission: 'read',
      handler: async () => 'ok',
    });
    recordNativeLazyTool('rename_symbol');
    registry.register(
      makeLoadToolGroupTool(lazyToolGroupTestState, (name) =>
        isToolAdvertisedInCurrentWorkFolder(name),
      ),
    );
    expect(isToolAdvertisedInCurrentWorkFolder('rename_symbol')).toBe(true);
    await runInWorkFolder(workFolder, async () => {
      expect(isToolAdvertisedInCurrentWorkFolder('rename_symbol')).toBe(false);
      const loaderDefinition = registry
        .definitions(new Set(ALL_TOOL_PERMISSIONS))
        .find((definition) => definition.function.name === 'load_tool_group')!;
      expect(loaderDefinition.function.description).not.toContain('code_intel:');
      expect(
        (loaderDefinition.function.parameters.properties as { group: { enum?: string[] } }).group
          .enum ?? [],
      ).not.toContain('code_intel');
      const error = await registry
        .dispatch('load_tool_group', { group: 'code_intel' }, new Set(ALL_TOOL_PERMISSIONS), {
          beforeMutate: () => undefined,
          conversationId: 'work-folder-chat',
        })
        .then(
          () => undefined,
          (caught: unknown) => caught as Error,
        );
      expect(error?.message).toBe(
        'load_tool_group: group "code_intel" is unavailable because none of its tools is set up in this window; do not retry. Answer from the workspace and the conversation instead.',
      );
    });
    const unscopedDefinition = registry
      .definitions(new Set(ALL_TOOL_PERMISSIONS))
      .find((definition) => definition.function.name === 'load_tool_group')!;
    expect(unscopedDefinition.function.description).toContain('code_intel:');
    expect(
      (unscopedDefinition.function.parameters.properties as { group: { enum?: string[] } }).group
        .enum ?? [],
    ).toContain('code_intel');
  });
});
