import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collectOwnedPaths, findMissingOwnedPaths } from '../../scripts/check-owners.mjs';

const tempDirs: string[] = [];

/** A fake repo root holding `files` for real, so existence is checked on disk. */
function createFakeRepo(files: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'forge-check-owners-'));
  tempDirs.push(root);
  for (const file of files) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), 'x', 'utf8');
  }
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('check-owners', () => {
  it('passes an owned path that exists', () => {
    const root = createFakeRepo(['src/a.ts']);
    expect(findMissingOwnedPaths('| A concern | `src/a.ts` |', root)).toEqual({
      checked: 1,
      missing: [],
    });
  });

  it('reports an owned path that does not exist, with the row that names it', () => {
    const root = createFakeRepo(['src/a.ts']);
    const markdown = ['| A | `src/a.ts` |', '| Gone | `src/deleted.ts` |'].join('\n');
    expect(findMissingOwnedPaths(markdown, root)).toEqual({
      checked: 2,
      missing: [{ path: 'src/deleted.ts', lines: [2] }],
    });
  });

  it('checks a .json span whole, not as the same stem with another extension', () => {
    // `lexicon.js` does not exist anywhere here, so a reader that swapped or
    // trimmed the extension would have found nothing to report.
    const root = createFakeRepo(['src/voice/lexicon.json']);
    expect(findMissingOwnedPaths('| Lexicon | `src/voice/lexicon.json` |', root).missing).toEqual([]);
    expect(findMissingOwnedPaths('| Lexicon | `src/voice/lexicon.js` |', root).missing).toEqual([
      { path: 'src/voice/lexicon.js', lines: [1] },
    ]);
  });

  it('resolves a webview-ui/src path from the repo root, not from the doc', () => {
    const root = createFakeRepo(['webview-ui/src/App.tsx']);
    expect(findMissingOwnedPaths('| App | `webview-ui/src/App.tsx` |', root)).toEqual({
      checked: 1,
      missing: [],
    });
    // The same token against a root that holds it only under `docs/` is
    // missing: resolution is the root given, never the markdown's own folder.
    const nested = createFakeRepo(['docs/webview-ui/src/App.tsx']);
    expect(findMissingOwnedPaths('| App | `webview-ui/src/App.tsx` |', nested).missing).toEqual([
      { path: 'webview-ui/src/App.tsx', lines: [1] },
    ]);
  });

  it('collects only the two prefixes, and never a span that only mentions a path', () => {
    const root = createFakeRepo(['src/a.ts']);
    const markdown = [
      '| Tool name | `ask_agent` |',
      '| Test | `test/unit/A.test.ts` |',
      '| Refusal table | `refusal table: src/tools/argumentAliases.ts` |',
      '| A | `src/a.ts` |',
    ].join('\n');
    expect(collectOwnedPaths(markdown)).toEqual([{ path: 'src/a.ts', line: 4 }]);
    expect(findMissingOwnedPaths(markdown, root)).toEqual({ checked: 1, missing: [] });
  });

  it('lists every row that names the same dead path, once per row', () => {
    const root = createFakeRepo([]);
    const markdown = ['| A | `src/x.ts` |', '| B | `src/x.ts` |'].join('\n');
    expect(findMissingOwnedPaths(markdown, root)).toEqual({
      checked: 2,
      missing: [{ path: 'src/x.ts', lines: [1, 2] }],
    });
  });
});
