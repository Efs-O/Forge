/**
 * Which documents a test is allowed to read.
 *
 * The answer is "the ones git tracks", not "the ones sitting in the folder".
 * History documents — audits, reviews, investigations, dated reports, validation
 * logs — stay on disk after being untracked (owner, 2026-12-05: git history is
 * the record). A test that lists the folder with `readdirSync` therefore checks
 * more on this machine than it does in a clean clone, and passes there while
 * silently checking nothing. `git ls-files` is the same set in both places.
 */
import { execFileSync } from 'child_process';

/** True when `root` is inside a git working tree. Callers skip rather than fail
 *  when it is not: an extracted source archive has no git, and the doc set a
 *  test derives from git means nothing there. */
export function isGitCheckout(root: string): boolean {
  try {
    return (
      execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: root,
        encoding: 'utf8',
        stdio: 'pipe',
      }).trim() === 'true'
    );
  } catch {
    return false;
  }
}

/** Tracked files under `prefixes`, workspace-relative with forward slashes.
 *  Throws when git itself fails — a broken index is a real failure, not a
 *  reason to skip. Guard with `isGitCheckout` when no git may exist. */
export function gitLsFiles(root: string, prefixes: string[]): string[] {
  const out = execFileSync('git', ['ls-files', '--', ...prefixes], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return out
    .split('\n')
    .filter(Boolean)
    .map((file) => file.replace(/\\/g, '/'));
}
