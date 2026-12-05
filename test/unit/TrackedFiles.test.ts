/**
 * Nothing may stay tracked once the ignore rules exclude it.
 *
 * `docs/*` ignores every document by default and re-admits the ones a reader
 * needs by name (owner, 2026-12-05: history stays local, git history is the
 * record). Files committed before that rule landed were tracked *and* ignored,
 * which reads as "this file is in the repo" to `git status` and as "untracked"
 * to a fresh clone — the two views of the same tree disagree. This test makes
 * them agree: an ignored path may not be in the index.
 */
import { execFileSync } from 'child_process';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { isGitCheckout } from '../support/trackedDocs';

const root = path.resolve(__dirname, '..', '..');

describe('tracked files', () => {
  it.skipIf(!isGitCheckout(root))('tracks nothing the ignore rules exclude', () => {
    const out = execFileSync('git', ['ls-files', '-ci', '--exclude-standard'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    const offenders = out
      .split('\n')
      .filter(Boolean)
      .map((file) => file.replace(/\\/g, '/'));

    if (offenders.length === 0) return;

    throw new Error(
      `${offenders.length} file(s) are tracked while the ignore rules exclude them:\n` +
        offenders.map((file) => `  ${file}`).join('\n') +
        '\n\nDecide which one is right: keep the file (give it a `!` line in' +
        ' `.gitignore`, and list it in `docs/README.md` if it is a doc) or drop it from' +
        ' the index with `git rm --cached <path>` so it stays on disk as local history.' +
        "\n\nThe repo's own `.gitignore` is not the only cause: a contributor's global" +
        " ignore file (`git config --global core.excludesFile`) or this checkout's" +
        ' `.git/info/exclude` can also make a tracked file ignored. Check those before' +
        ' changing `.gitignore`.',
    );
  });
});
