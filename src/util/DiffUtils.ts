import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import type { DiffHunk } from '../sidebar/messageBridge';
import { getLogger } from './logger';
import { describeError } from './describeError';
import { errorCode } from './errorCode';
export type { DiffHunk } from '../sidebar/messageBridge';

const CONTEXT_SIZE = 3;
const MAX_LINES = 500;
const log = getLogger();

/**
 * A file's lines. The newline that ends the last line does not start another:
 * a plain split counted a phantom empty line, so a new 298-line file showed
 * +299 here while the `git diff` path (files over MAX_LINES) showed +298.
 */
function splitLines(text: string): string[] {
  if (text === '') return [];
  return (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
}

/** One step of the edit list a diff backtracks out of the LCS table. */
interface Edit {
  kind: 'eq' | 'add' | 'del';
  ai: number;
  bi: number;
  text: string;
}

/** The LCS table, filled in reverse so the backtrack can walk forward. */
function lcsTable(a: string[], b: string[]): Uint32Array[] {
  const m = a.length;
  const n = b.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  return dp;
}

/** Walk the table forward into the flat edit list. */
function backtrackEdits(a: string[], b: string[], dp: Uint32Array[]): Edit[] {
  const edits: Edit[] = [];
  let i = 0,
    j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      edits.push({ kind: 'eq', ai: i, bi: j, text: a[i] });
      i++;
      j++;
    } else if (j < b.length && (i >= a.length || dp[i][j + 1] >= dp[i + 1][j])) {
      edits.push({ kind: 'add', ai: i, bi: j, text: b[j] });
      j++;
    } else {
      edits.push({ kind: 'del', ai: i, bi: j, text: a[i] });
      i++;
    }
  }
  return edits;
}

/** Which edit indices belong in a hunk: every changed line and CONTEXT_SIZE of
 *  its neighbours. */
function markHunkRanges(edits: Edit[]): Uint8Array {
  const inHunk = new Uint8Array(edits.length);
  for (let k = 0; k < edits.length; k++) {
    if (edits[k].kind !== 'eq') {
      const lo = Math.max(0, k - CONTEXT_SIZE);
      const hi = Math.min(edits.length - 1, k + CONTEXT_SIZE);
      for (let c = lo; c <= hi; c++) inHunk[c] = 1;
    }
  }
  return inHunk;
}

/**
 * Compute a structured line-level diff between two strings.
 * Returns null when either input exceeds MAX_LINES (too large to diff inline).
 * Returns an empty array when the files are identical.
 */
export function computeDiff(before: string, after: string): DiffHunk[] | null {
  const a = splitLines(before);
  const b = splitLines(after);

  if (a.length > MAX_LINES || b.length > MAX_LINES) return null;

  const edits = backtrackEdits(a, b, lcsTable(a, b));
  const inHunk = markHunkRanges(edits);

  // Collect contiguous marked runs into hunks
  const hunks: DiffHunk[] = [];
  let k = 0;
  while (k < edits.length) {
    if (!inHunk[k]) {
      k++;
      continue;
    }
    const start = k;
    while (k < edits.length && inHunk[k]) k++;
    const chunk = edits.slice(start, k);
    hunks.push({
      oldStart: chunk[0].ai + 1,
      newStart: chunk[0].bi + 1,
      lines: chunk.map((e) => ({
        kind: e.kind === 'eq' ? 'context' : e.kind === 'add' ? 'added' : 'removed',
        text: e.text,
      })),
    });
  }
  return hunks;
}

/**
 * Parse the stdout of `git diff --no-index --unified=N` into DiffHunk[].
 * Returns an empty array when the patch is empty (files identical).
 */
function parseUnifiedDiff(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  if (!patch.trim()) return hunks;

  let hunk: DiffHunk | null = null;
  for (const line of patch.split('\n')) {
    const header = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (header) {
      if (hunk) hunks.push(hunk);
      hunk = { oldStart: parseInt(header[1], 10), newStart: parseInt(header[2], 10), lines: [] };
      continue;
    }
    if (!hunk) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      hunk.lines.push({ kind: 'added', text: line.slice(1) });
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      hunk.lines.push({ kind: 'removed', text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      hunk.lines.push({ kind: 'context', text: line.slice(1) });
    }
  }
  if (hunk) hunks.push(hunk);
  return hunks;
}

/** Fall back to `git diff --no-index` for files that exceed the LCS line cap. */
function gitDiffLarge(before: string, after: string): DiffHunk[] | null {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const beforePath = path.join(os.tmpdir(), `forge-diff-a-${stamp}.tmp`);
  const afterPath = path.join(os.tmpdir(), `forge-diff-b-${stamp}.tmp`);
  try {
    fs.writeFileSync(beforePath, before, 'utf8');
    fs.writeFileSync(afterPath, after, 'utf8');
    const result = spawnSync(
      'git',
      ['diff', '--no-index', '--unified=3', '--', beforePath, afterPath],
      { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
    );
    // exit 0 = identical, 1 = files differ (both are success cases here)
    if (result.status !== 0 && result.status !== 1) return null;
    return parseUnifiedDiff(result.stdout ?? '');
  } catch {
    return null;
  } finally {
    try {
      fs.unlinkSync(beforePath);
    } catch (error) {
      // Temp-file cleanup: the diff is already in hand, and the file may
      // already be gone or held by the git process that just read it.
      const code = errorCode(error);
      if (code !== 'ENOENT' && code !== 'EBUSY' && code !== 'EPERM') {
        log.warn(`[diff] could not remove temp file ${beforePath}: ${describeError(error)}`);
      }
    }
    try {
      fs.unlinkSync(afterPath);
    } catch (error) {
      // Temp-file cleanup: the diff is already in hand, and the file may
      // already be gone or held by the git process that just read it.
      const code = errorCode(error);
      if (code !== 'ENOENT' && code !== 'EBUSY' && code !== 'EPERM') {
        log.warn(`[diff] could not remove temp file ${afterPath}: ${describeError(error)}`);
      }
    }
  }
}

/**
 * Line diff of two texts: the in-process LCS up to MAX_LINES, `git diff
 * --no-index` above it. Null only when git is unavailable or fails.
 */
export function diffContents(before: string, after: string): DiffHunk[] | null {
  return computeDiff(before, after) ?? gitDiffLarge(before, after);
}
