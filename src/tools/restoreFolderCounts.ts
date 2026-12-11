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
  /** How many of those changes are something other than a deletion — the only
   *  kind a restore throws away. A deleted tracked file comes back either way. */
  modifiedFiles: number;
}

export interface RestoreCard {
  /** The card text: one line per path, a folder's line carrying its counts. */
  detail: string;
  /** True when any path is a folder, so one call can discard work in many files. */
  folder: boolean;
  /** Uncommitted NON-deletion changes across every folder path, so a folder whose
   *  tracked files are all clean or all deleted can go through unattended.
   *  `undefined` when any folder's counts could not be read: fail closed. */
  modifiedCount?: number;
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

/** The `git status --porcelain` status codes that mean the file's content is gone
 *  rather than changed: deleted in the worktree (` D`), deleted in the index
 *  (`D `), or deleted on both sides of a conflict (`DD`). Restoring either one
 *  brings the file back, so nothing anyone wrote is thrown away.
 *
 *  The unmerged codes `AA`, `AU` and `UD` are deliberately NOT here. A conflict is
 *  content somebody still has to resolve, and a folder full of them fails closed:
 *  the owner is asked.
 */
const DELETION_ONLY_STATUS_CODES = new Set([' D', 'D ', 'DD']);

/** Rows that carry a change a restore actually discards: every uncommitted row
 *  except the deletions above. A rename (`R`) counts, because the old content is
 *  what comes back. */
function countModifications(output: string): number {
  return output
    .split('\n')
    .filter((line) => line.trim() !== '')
    .filter((line) => !DELETION_ONLY_STATUS_CODES.has(line.slice(0, 2))).length;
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
    // `--untracked-files=no`: files the restore leaves alone are not changes it discards.
    const status = runGitForCard(
      root,
      ['status', '--porcelain', '--untracked-files=no', '--', relative],
      32 << 20,
    );
    return {
      trackedFiles: countRecords(runGitForCard(root, ['ls-files', '--', relative], 32 << 20)),
      changedFiles: countRecords(status),
      modifiedFiles: countModifications(status),
    };
  } catch {
    return undefined;
  }
}

/** One card line per path; a folder's line carries the two counts. */
function cardLine(
  entry: string,
  cwd: string | undefined,
): { line: string; folder: boolean; modifiedFiles: number | undefined } {
  const absolute = resolveGitPath(entry, cwd);
  let isFolder = false;
  try {
    isFolder = fs.statSync(absolute).isDirectory();
  } catch {
    isFolder = false;
  }
  if (!isFolder) return { line: entry, folder: false, modifiedFiles: undefined };
  const counts = folderRestoreCounts(absolute);
  return {
    line:
      counts === undefined
        ? `${entry} (folder)`
        : `${entry} (folder: ${counts.trackedFiles} tracked files, ` +
          `${counts.changedFiles} with uncommitted changes)`,
    folder: true,
    modifiedFiles: counts === undefined ? undefined : counts.modifiedFiles,
  };
}

/** The `restore_file` card text, whether any path is a folder, and how many
 *  non-deletion changes a restore would discard across all of them. */
export function describeRestoreCard(
  ref: string,
  paths: readonly string[],
  cwd?: string,
): RestoreCard {
  const lines: string[] = [];
  let folder = false;
  // `seenFolder` keeps "no folder in this call" distinguishable from "a folder
  // whose counts are unknown": the first folder's counts have to count, and a
  // folder git could not answer for fails the whole call closed — the counts
  // below it are unknown, so the sum cannot be trusted either.
  let seenFolder = false;
  let modifiedCount: number | undefined = 0;
  for (const entry of paths) {
    const card = cardLine(entry, cwd);
    lines.push(card.line);
    folder = folder || card.folder;
    if (card.folder) {
      seenFolder = true;
      if (card.modifiedFiles === undefined || modifiedCount === undefined)
        modifiedCount = undefined;
      else modifiedCount += card.modifiedFiles;
    }
  }
  return {
    detail:
      `About to overwrite from git ${ref}:\n${lines.join('\n')}\n` +
      'Any uncommitted changes to these paths are discarded.',
    folder,
    ...(seenFolder && modifiedCount !== undefined ? { modifiedCount } : {}),
  };
}
