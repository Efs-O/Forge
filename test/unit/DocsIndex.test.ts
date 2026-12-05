/**
 * `docs/README.md` is the map of tracked documentation, and a map goes stale in
 * silence: a doc added without a line here is invisible to the next reader, and
 * a line left behind after its doc is untracked points at nothing. Both
 * directions are checked here, against `git ls-files` rather than the folder, so
 * a clean clone and this machine read the same set — untracked history stays on
 * disk here (owner, 2026-12-05).
 *
 * The reverse gap — a current doc that lost its `!docs/` line, so it is tracked
 * but nothing admits it — is caught by `TrackedFiles.test.ts`. This one catches
 * the other half: a `!docs/` line that admits nothing, which is dead text in the
 * ignore file and a trap for whoever adds a file under it expecting it to land.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { gitLsFiles, isGitCheckout } from '../support/trackedDocs';

const root = path.resolve(__dirname, '..', '..');
const INDEX = 'docs/README.md';

/** Link targets in the index, as workspace-relative doc paths. */
function listedDocs(markdown: string): string[] {
  return Array.from(markdown.matchAll(/\]\(([^)\s]+)\)/g), (match) => match[1] ?? '')
    .filter((target) => !target.startsWith('http') && !target.startsWith('#'))
    .map((target) => `docs/${target.replace(/^\.\//, '')}`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Does a `.gitignore` re-admit pattern match at least one tracked file?
 *  A directory line (`!docs/design/`) matches when any tracked file sits under
 *  it, and so does `!docs/design/**`; `*` does not cross a directory. */
function patternMatches(pattern: string, tracked: string[]): boolean {
  if (pattern.endsWith('/')) return tracked.some((file) => file.startsWith(pattern));
  if (pattern.endsWith('/**')) {
    const dir = pattern.slice(0, -3);
    return tracked.some((file) => file.startsWith(`${dir}/`));
  }
  if (!pattern.includes('*')) return tracked.includes(pattern);
  const source = pattern
    .split('**')
    .map((chunk) => chunk.split('*').map(escapeRegExp).join('[^/]*'))
    .join('.*');
  const re = new RegExp(`^${source}$`);
  return tracked.some((file) => re.test(file));
}

describe('docs index', () => {
  it.skipIf(!isGitCheckout(root))('lists every tracked doc and nothing that is not tracked', () => {
    const indexPath = path.join(root, INDEX);
    expect(fs.existsSync(indexPath)).toBe(true);
    const tracked = gitLsFiles(root, ['docs']);
    const listed = listedDocs(fs.readFileSync(indexPath, 'utf8'));
    expect({
      missing: tracked.filter((file) => !listed.includes(file)),
      stale: listed.filter((file) => !tracked.includes(file)),
    }).toEqual({ missing: [], stale: [] });
  });

  it.skipIf(!isGitCheckout(root))(
    'admits nothing that is not tracked: every !docs/ line matches',
    () => {
      const tracked = gitLsFiles(root, ['docs']);
      const patterns = fs
        .readFileSync(path.join(root, '.gitignore'), 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith('!docs/'))
        .map((line) => line.slice(1));
      expect(patterns.length).toBeGreaterThan(0);
      expect(patterns.filter((pattern) => !patternMatches(pattern, tracked))).toEqual([]);
    },
  );
});
