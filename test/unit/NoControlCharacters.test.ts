import { describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * No source file may contain invisible control characters.
 *
 * This has now cost this project two separate debugging sessions, because the
 * failure is perfectly disguised: a stray 0x08 inside a regex literal renders as
 * `\b` in `od`, as NOTHING in every editor, terminal and `grep` output, and the
 * pattern then silently requires a backspace character in its input and never
 * matches. The code looks correct in every view you would think to check.
 *
 * Both occurrences came from generating source through a shell heredoc, where a
 * backslash escape collapsed one layer too far. The guard is cheap, and it turns
 * an invisible bug into a named test failure.
 *
 * Tab (0x09), newline (0x0a) and carriage return (0x0d) are excluded -- those
 * are legitimate whitespace. NUL (0x00) is NOT excluded, even though this
 * codebase uses a NUL deliberately as a map-key separator: it writes that
 * separator as the `\0` escape (`UserNotificationService`), because a RAW NUL
 * in a source file makes git classify the whole file binary -- no diffs, no
 * blame, nothing reviewable in the commit that added it -- and makes ripgrep
 * and read_file refuse to show it at all. Everything remaining has no
 * legitimate use in source.
 */
// eslint-disable-next-line no-control-regex -- this rule's own subject is control characters.
const FORBIDDEN = /[\x00\x01-\x08\x0b\x0c\x0e-\x1f]/;

describe('source hygiene', () => {
  it('has no invisible control characters in tracked source', () => {
    const root = path.resolve(__dirname, '..', '..');
    // git ls-files rather than a glob walk: it is the same set CI lints, and it
    // costs one process instead of a recursive read of node_modules.
    const tracked = execFileSync('git', ['ls-files', 'src', 'test', 'scripts', 'docs'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
      .split('\n')
      .filter(Boolean);

    const offenders: string[] = [];
    for (const file of tracked) {
      if (!/\.(ts|tsx|mjs|js|json|md|css|ya?ml)$/.test(file)) continue;
      // The WORKING COPY, not HEAD: an uncommitted edit is precisely where this
      // bug appears, and checking the committed version would clear the file
      // that is currently broken.
      let content: string;
      try {
        content = fs.readFileSync(path.join(root, file), 'utf8');
      } catch {
        continue; // Deleted but still listed.
      }
      if (FORBIDDEN.test(content)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
    // 20 s: scans every tracked source file; the 5 s default expired under
    // load (audit 2026-09-26 F1).
  }, 20_000);
});
