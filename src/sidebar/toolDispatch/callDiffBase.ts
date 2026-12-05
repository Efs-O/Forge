import * as fs from 'fs';
import { errorCode } from '../../util/errorCode';

/** Capture each path immediately before one tool call; `null` means it did not yet exist.
 * Unreadable paths are omitted so the caller falls back to the turn checkpoint.
 */
export function readCallDiffBase(paths: readonly string[]): Map<string, string | null> {
  const base = new Map<string, string | null>();
  for (const target of paths) {
    try {
      base.set(target, fs.readFileSync(target, 'utf8'));
    } catch (err) {
      if (errorCode(err) === 'ENOENT') base.set(target, null);
    }
  }
  return base;
}

/**
 * A directory has no text to diff, and `readFileSync` on one throws EISDIR, so a
 * per-call diff card for a folder is not a card waiting to be drawn. Moved here
 * from `ToolDispatch.ts`, which had run past ESLint's 500-line stop; it belongs
 * beside `readCallDiffBase`, the other question about what a path held.
 */
export function isExistingDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}
