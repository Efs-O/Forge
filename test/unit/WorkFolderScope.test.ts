import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({ workspace: { workspaceFolders: [] } }));

import * as vscode from 'vscode';
import { defaultWorkspaceRoot, windowWorkspaceRoot } from '../../src/util/WorkspacePaths';
import {
  currentWorkFolder,
  runInWorkFolder,
  WORK_FOLDER_EXCLUDED_TOOLS,
} from '../../src/util/workFolderScope';

const workspace = vscode.workspace as unknown as {
  workspaceFolders: Array<{ uri: { fsPath: string } }>;
};

describe('per-conversation work-folder scope', () => {
  it('exports the registered tools that cannot follow a work folder', () => {
    expect([...WORK_FOLDER_EXCLUDED_TOOLS]).toEqual([
      'code_intel',
      'search_codebase',
      'rename_symbol',
      'apply_code_action',
      'format_file',
    ]);
  });

  it('uses the window folder without a scope', () => {
    const windowFolder = path.resolve('window-project');
    workspace.workspaceFolders.splice(0, Infinity, { uri: { fsPath: windowFolder } });

    expect(currentWorkFolder()).toBe(undefined);
    expect(defaultWorkspaceRoot()).toBe(windowFolder);
    expect(windowWorkspaceRoot()).toBe(windowFolder);
  });

  it('keeps concurrent async calls in their own scopes across awaits and timers', async () => {
    const workA = path.resolve('work-a');
    const workB = path.resolve('work-b');
    const observe = (folder: string) =>
      runInWorkFolder(folder, async () => {
        // A macrotask boundary instead of a 0 ms timer: crossing one is the
        // point of this test, and `setImmediate` spends no clock time.
        await new Promise<void>((resolve) => setImmediate(resolve));
        await Promise.resolve();
        return currentWorkFolder();
      });

    expect(await Promise.all([observe(workA), observe(workB)])).toEqual([workA, workB]);
  });

  it('does not inherit a parent folder when explicitly run without one', async () => {
    const outer = path.resolve('outer-worktree');
    await runInWorkFolder(outer, async () => {
      expect(currentWorkFolder()).toBe(outer);
      await runInWorkFolder(undefined, async () => {
        expect(currentWorkFolder()).toBe(undefined);
      });
      expect(currentWorkFolder()).toBe(outer);
    });
  });

  it('preserves the scope in a timer callback created inside it', async () => {
    const folder = path.resolve('timer-worktree');
    const observed = await runInWorkFolder(
      folder,
      () =>
        new Promise<string | undefined>((resolve) =>
          setTimeout(() => resolve(currentWorkFolder()), 0),
        ),
    );

    expect(observed).toBe(folder);
  });
});
