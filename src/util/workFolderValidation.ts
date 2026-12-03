import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { canonicalPath } from '../tools/gitDiscovery';

const execFileAsync = promisify(execFile);

export type WorkFolderCheck =
  | { ok: true; folder: string }
  | { ok: false; message: string; missing?: true };

export interface GitRoots {
  commonDir: string;
  topLevel: string;
}

export async function gitRoots(folder: string): Promise<GitRoots | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'],
      { cwd: folder, shell: false, windowsHide: true, encoding: 'utf8' },
    );
    const [commonDir, topLevel] = stdout.trimEnd().split(/\r?\n/u);
    return commonDir && topLevel ? { commonDir, topLevel } : undefined;
  } catch {
    return undefined;
  }
}

/** Validate an absolute worktree root against the repository open in the window. */
export async function validateWorkFolder(
  folder: string,
  windowRoot: string,
): Promise<WorkFolderCheck> {
  let stat;
  try {
    stat = await fs.stat(folder);
  } catch {
    return { ok: false, missing: true, message: `Work folder ${folder} does not exist.` };
  }
  if (!stat.isDirectory()) {
    return { ok: false, missing: true, message: `Work folder ${folder} does not exist.` };
  }

  const folderGit = await gitRoots(folder);
  if (!folderGit) {
    return { ok: false, message: `Work folder ${folder} is not inside a git repository.` };
  }

  const windowGit = await gitRoots(windowRoot);
  if (!windowGit || canonicalPath(folderGit.commonDir) !== canonicalPath(windowGit.commonDir)) {
    return {
      ok: false,
      message: `Work folder ${folder} belongs to another repository, not the one open in this window (${windowRoot}).`,
    };
  }

  if (canonicalPath(folder) === canonicalPath(windowRoot)) {
    return {
      ok: false,
      message: `Work folder ${folder} is this window's own folder; leave the folder out to work there.`,
    };
  }

  if (canonicalPath(folder) !== canonicalPath(folderGit.topLevel)) {
    return {
      ok: false,
      message: `Work folder ${folder} is inside the worktree ${folderGit.topLevel}; give the worktree's root folder.`,
    };
  }

  return { ok: true, folder: path.resolve(folderGit.topLevel) };
}
