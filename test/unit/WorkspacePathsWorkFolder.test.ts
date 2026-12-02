import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveRealWorkspacePath } from '../../src/util/WorkspacePaths';
import { runInWorkFolder } from '../../src/util/workFolderScope';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-work-folder-paths-'));
const windowRoot = path.join(root, 'window');
const workFolder = path.join(root, 'worktree');
const windowFile = path.join(windowRoot, 'source.txt');
const workFile = path.join(workFolder, 'source.txt');
const link = path.join(workFolder, 'window-link');

const workspace = vscode.workspace as unknown as {
  workspaceFolders: Array<{ uri: { fsPath: string } }>;
};

let linkSupported = true;

beforeEach(() => {
  fs.mkdirSync(windowRoot, { recursive: true });
  fs.mkdirSync(workFolder, { recursive: true });
  fs.writeFileSync(windowFile, 'window');
  fs.writeFileSync(workFile, 'worktree');
  workspace.workspaceFolders.splice(0, Infinity, { uri: { fsPath: windowRoot } });
  try {
    fs.symlinkSync(windowRoot, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    linkSupported = false;
  }
});

afterEach(() => {
  try {
    fs.rmSync(link, { recursive: true, force: true });
  } catch {
    // The link is absent on runners that cannot create symlinks/junctions.
  }
  workspace.workspaceFolders.splice(0);
});

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

async function rejectionMessage(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw error;
  }
  throw new Error('Expected the path to be refused.');
}

describe('work-folder real path isolation', () => {
  it('refuses an existing file in the window folder with the exact message', async () => {
    await runInWorkFolder(workFolder, async () => {
      expect(await rejectionMessage(resolveRealWorkspacePath(windowFile, windowRoot))).toBe(
        `This chat works in ${workFolder}; ${windowFile} is in the window's folder, which belongs to another agent.`,
      );
    });
  });

  it('refuses a window-folder file even when an extra root covers the parent', async () => {
    await runInWorkFolder(workFolder, async () => {
      expect(
        await rejectionMessage(
          resolveRealWorkspacePath(windowFile, undefined, { extraRoots: [root] }),
        ),
      ).toBe(
        `This chat works in ${workFolder}; ${windowFile} is in the window's folder, which belongs to another agent.`,
      );
    });
  });

  it('allows a file in the active work folder', async () => {
    await runInWorkFolder(workFolder, async () => {
      expect(await resolveRealWorkspacePath(workFile)).toBe(await fs.promises.realpath(workFile));
    });
  });

  it('refuses a junction or symlink from the work folder into the window folder', async ({
    skip,
  }) => {
    if (!linkSupported) skip();
    await runInWorkFolder(workFolder, async () => {
      const requested = path.join(link, 'source.txt');
      expect(await rejectionMessage(resolveRealWorkspacePath(requested))).toBe(
        `This chat works in ${workFolder}; ${requested} is in the window's folder, which belongs to another agent.`,
      );
    });
  });

  it('refuses a new file under a junction into the window folder with the same message', async ({
    skip,
  }) => {
    if (!linkSupported) skip();
    await runInWorkFolder(workFolder, async () => {
      const requested = path.join(link, 'not-yet-written.txt');
      expect(
        await rejectionMessage(
          resolveRealWorkspacePath(requested, undefined, { allowMissing: true }),
        ),
      ).toBe(
        `This chat works in ${workFolder}; ${requested} is in the window's folder, which belongs to another agent.`,
      );
    });
  });

  it('keeps the existing behavior outside a work-folder scope', async () => {
    await expect(resolveRealWorkspacePath(windowFile)).resolves.toBe(
      await fs.promises.realpath(windowFile),
    );
  });
});
