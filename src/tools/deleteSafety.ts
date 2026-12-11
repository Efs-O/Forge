/**
 * The bounded look at what a `delete_file` call is about to remove.
 *
 * `delete_file` moves its target to the Recycle Bin, so an ordinary delete asks
 * nothing of the owner. A recursive delete does not: one call can take a whole
 * tree with it, and on Windows the Recycle Bin refuses a folder larger than its
 * configured capacity — which is the moment a "recoverable" delete stops being
 * one. This file answers the two questions the gate needs, cheaply and without
 * ever walking an unbounded tree: how big is it, and is there a repository in it.
 *
 * The scan is capped. Anything it could not finish counts as "too big to know",
 * and the gate fails closed: a folder this file gave up on is a folder the owner
 * is asked about.
 */
import * as fs from 'fs/promises';
import * as path from 'path';
import { normalizePathForMatch } from './secretPaths';

/** One past the number the gate allows: 50 files is a small folder, the 51st is
 *  not, so the scan stops exactly where the answer changes from "small" to "ask". */
const MAX_FILES = 51;
/** The same line drawn for entries rather than files: 50 folders is as much a tree
 *  as 50 files. The folder branch used to skip both counters, so a tree made only
 *  of folders was walked without bound and reported as small (BL-083). */
const MAX_ENTRIES = 51;
/** 50 MB of content, the same line the gate draws. */
export const MAX_DELETE_BYTES = 50 * 1024 * 1024;

/** Forge's own scratch folder inside the workspace — the one place a permanent
 *  (`to_trash: false`) delete costs nothing, because everything in it was written
 *  by a turn that has already finished. Shared with `shellTempDelete.ts` so the
 *  shell carve-out and the tool's own rule cannot name different folders. */
export function workspaceTempDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.forge', 'tmp');
}

export interface DeleteSafetyReport {
  /** True when the scan could not finish: the cap was hit, or a folder or file
   *  could not be read at all. Both mean "unknown", and unknown asks the owner. */
  incomplete: boolean;
  /** Files counted before the cap. */
  files: number;
  /** Bytes counted before the cap. */
  bytes: number;
  /** A `.git` directory or file was found — the target is, or holds, a repository.
   *  Not authoritative once `incomplete` is set: the scan may have stopped before it
   *  looked at a `.git`. The gate treats both the same, so that costs nothing. */
  git: boolean;
  /** A symlink or junction was found inside the tree. */
  reparse: boolean;
}

/** Does this path run through a `.git` segment, or end at one? A folder named
 *  `.git` is a repository's own store whatever its parent is, and a delete that
 *  reaches it takes the history with it. */
function pathHasGitSegment(realPath: string): boolean {
  return realPath.split(/[\\/]/u).includes('.git');
}

/**
 * Look at `realTarget` (already resolved with `fs.promises.realpath`) without
 * promising anything about a tree bigger than the caps. A file answers with one
 * entry; a directory is walked breadth-first through a queue.
 */
export async function inspectDeleteSafety(realTarget: string): Promise<DeleteSafetyReport> {
  const report: DeleteSafetyReport = {
    incomplete: false,
    files: 0,
    bytes: 0,
    git: pathHasGitSegment(realTarget),
    reparse: false,
  };
  let rootStats;
  try {
    rootStats = await fs.lstat(realTarget);
  } catch {
    report.incomplete = true;
    return report;
  }
  if (rootStats.isSymbolicLink()) report.reparse = true;
  if (!rootStats.isDirectory()) {
    report.files = 1;
    report.bytes = rootStats.size;
    if (report.bytes > MAX_DELETE_BYTES) report.incomplete = true;
    return report;
  }
  const queue = [realTarget];
  let entriesSeen = 0;
  while (queue.length > 0) {
    const folder = queue.pop();
    if (folder === undefined) continue;
    let entries;
    try {
      entries = await fs.readdir(folder, { withFileTypes: true });
    } catch {
      report.incomplete = true;
      return report;
    }
    for (const entry of entries) {
      if (entry.name === '.git') report.git = true;
      if (entry.isSymbolicLink()) report.reparse = true;
      // A link to a folder is not followed: it is reported, and the tree it points
      // at belongs to something outside this delete.
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        queue.push(path.join(folder, entry.name));
        // A folder counts toward the walk's bound: without this the only bound on a
        // tree of empty folders was the disk (BL-083).
        entriesSeen += 1;
        if (entriesSeen >= MAX_ENTRIES) {
          report.incomplete = true;
          return report;
        }
        continue;
      }
      report.files += 1;
      entriesSeen += 1;
      if (report.files >= MAX_FILES || entriesSeen >= MAX_ENTRIES) {
        report.incomplete = true;
        return report;
      }
      try {
        report.bytes += (await fs.stat(path.join(folder, entry.name))).size;
      } catch {
        report.incomplete = true;
        return report;
      }
      if (report.bytes > MAX_DELETE_BYTES) {
        report.incomplete = true;
        return report;
      }
    }
  }
  return report;
}

/** Is `realTarget` strictly inside `<workspace>/.forge/tmp`, with that folder
 *  itself not a link? Both sides go through `fs.promises.realpath` and the shared
 *  match normaliser, so a junctioned `.forge/tmp` and a differently-cased Windows
 *  path cannot disagree with the tool that is about to delete. */
export async function isInsideWorkspaceTempDir(
  realTarget: string,
  workspaceRoot: string | undefined,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (workspaceRoot === undefined) return false;
  const tempDir = workspaceTempDir(workspaceRoot);
  try {
    if ((await fs.lstat(tempDir)).isSymbolicLink()) return false;
    const matchedTemp = normalizePathForMatch(await fs.realpath(tempDir), platform);
    const matchedTarget = normalizePathForMatch(realTarget, platform);
    if (matchedTarget === matchedTemp) return false;
    return matchedTarget.startsWith(matchedTemp.endsWith('/') ? matchedTemp : `${matchedTemp}/`);
  } catch {
    return false;
  }
}

/** Is `realTarget` one of the roots themselves? Deleting a root takes the whole
 *  folder the owner opened or sanctioned, which is never a small delete. */
export async function isAnyRootPath(
  realTarget: string,
  roots: readonly string[],
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const matchedTarget = normalizePathForMatch(realTarget, platform);
  for (const root of roots) {
    if (root.trim().length === 0) continue;
    try {
      if (normalizePathForMatch(await fs.realpath(root), platform) === matchedTarget) return true;
    } catch {
      // A root that is not there cannot be the folder being deleted.
    }
  }
  return false;
}
