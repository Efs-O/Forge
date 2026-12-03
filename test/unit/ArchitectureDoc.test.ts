import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findMissingOwnedPaths } from '../../scripts/check-owners.mjs';
import { ARCHITECTURE_FILE, withLayerSection } from '../../scripts/gen-architecture-layers.mjs';

const REPO_ROOT = join(__dirname, '..', '..');
const markdown = readFileSync(ARCHITECTURE_FILE, 'utf8');

/** Backticked spans outside `src/` that name a file in this repository. */
const REPO_FILE_SPAN = /^(?:scripts|test|\.githooks|webview-ui)\/\S+$|^[.\w-]+\.(?:json|mts)$/u;

describe('docs/ARCHITECTURE.md', () => {
  it('has the layer list the current check-cycles rules generate', () => {
    expect(withLayerSection(markdown)).toBe(markdown);
  });

  it('names only src/ paths that exist', () => {
    const result = findMissingOwnedPaths(markdown, REPO_ROOT);
    expect(result.missing).toEqual([]);
    expect(result.checked).toBeGreaterThan(30);
  });

  it('names only scripts, tests and config files that exist', () => {
    const spans = [...markdown.matchAll(/`([^`\n]+)`/gu)].map((m) => m[1] ?? '');
    const files = spans.filter((span) => REPO_FILE_SPAN.test(span));
    expect(files.length).toBeGreaterThan(10);
    expect(files.filter((file) => !existsSync(join(REPO_ROOT, file)))).toEqual([]);
  });

  it('names only npm scripts that package.json defines', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const named = [...markdown.matchAll(/npm run ([\w:-]+)/gu)].map((m) => m[1] ?? '');
    expect(named.length).toBeGreaterThan(5);
    expect(named.filter((name) => !(name in pkg.scripts))).toEqual([]);
  });
});
