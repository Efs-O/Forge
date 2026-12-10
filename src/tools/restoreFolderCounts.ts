/**
 * The `restore_file` approval-card counts (used by `gitTools.ts`).
 *
 * A folder in `paths` restores every tracked file under it, and that is the one
 * shape of this call that can throw away uncommitted work in many files at once.
 * The card therefore names the folder with two numbers: how many tracked files it
 * holds, and how many of those have changes the restore discards. Read
 * synchronously, because the tool's `approval` callback is synchronous.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { resolveGitPath } from './gitRepo';

interface RestoreFolderCounts {
  /** Tracked files under the folder. */
  trackedFiles: number;
  /** How many of them have uncommitted changes the restore will discard. */
  changedFiles: number;
}

export interface RestoreCard {
  /** The card text: one line per path, a folder's line carrying its counts. */
  detail: string;
  /** True when any path is a folder, so one call can discard work in many files. */
  folder: boolean;
}

/**
 * How long one git call may take before the card gives up on the counts, in ms.
 * The card is built synchronously on the extension host's only thread, so an
 * unbounded git (a stuck credential helper, a network drive, a huge repository)
 * would freeze the host with nothing the owner could do about it.
 */
const CARD_GIT_TIMEOUT_MS = 5_000;

function runGitForCard(repoRoot: string, args: readonly string[], maxBuffer: number): string {
  return execFileSync('git', [...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer,
    timeout: CARD_GIT_TIMEOUT_MS,
    // No inherited stdin: a child that reads it could sit there forever, and the
    // card has no thread to spare. Same shape as the other sync git call in src.
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** The repository that owns `folder`, or undefined when git cannot answer. */
function repoRootFor(folder: string): string | undefined {
  try {
    return runGitForCard(folder, ['rev-parse', '--show-toplevel'], 1 << 20).trim() || undefined;
  } catch {
    // Not a repository, or git is not on PATH: the card shows the folder alone.
    return undefined;
  }
}

function countRecords(output: string): number {
  return output.split('\n').filter((line) => line.trim() !== '').length;
}

/**
 * Tracked files under `folder`, and how many carry uncommitted changes.
 * Undefined when git cannot say, which never blocks the card.
 */
function folderRestoreCounts(folder: string): RestoreFolderCounts | undefined {
  const root = repoRootFor(folder);
  if (root === undefined) return undefined;
  const relative = path.relative(root, folder) || '.';
  try {
    return {
      trackedFiles: countRecords(runGitForCard(root, ['ls-files', '--', relative], 32 << 20)),
      // `--untracked-files=no`: files the restore leaves alone are not changes it discards.
      changedFiles: countRecords(
        runGitForCard(
          root,
          ['status', '--porcelain', '--untracked-files=no', '--', relative],
          32 << 20,
        ),
      ),
    };
  } catch {
    return undefined;
  }
}

/** One card line per path; a folder's line carries the two counts. */
function cardLine(entry: string, cwd: string | undefined): { line: string; folder: boolean } {
  const absolute = resolveGitPath(entry, cwd);
  let isFolder = false;
  try {
    isFolder = fs.statSync(absolute).isDirectory();
  } catch {
    isFolder = false;
  }
  if (!isFolder) return { line: entry, folder: false };
  const counts = folderRestoreCounts(absolute);
  return {
    line:
      counts === undefined
        ? `${entry} (folder)`
        : `${entry} (folder: ${counts.trackedFiles} tracked files, ` +
          `${counts.changedFiles} with uncommitted changes)`,
    folder: true,
  };
}

/** The `restore_file` card text and whether any path is a folder. */
export function describeRestoreCard(
  ref: string,
  paths: readonly string[],
  cwd?: string,
): RestoreCard {
  const lines: string[] = [];
  let folder = false;
  for (const entry of paths) {
    const card = cardLine(entry, cwd);
    lines.push(card.line);
    folder = folder || card.folder;
  }
  return {
    detail:
      `About to overwrite from git ${ref}:\n${lines.join('\n')}\n` +
      'Any uncommitted changes to these paths are discarded.',
    folder,
  };
}
