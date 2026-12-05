/**
 * A clone should explain itself. Every entry git tracks at the repository root
 * gets a line in README.md's "Repository layout" section, so nothing sits at the
 * top of the tree with no reason. The check reads `git ls-tree HEAD` rather than
 * the folder: an ignored local directory is nobody's to explain, and what a
 * contributor sees after `git clone` is exactly what HEAD lists.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { isGitCheckout } from '../support/trackedDocs';

const root = path.resolve(__dirname, '..', '..');
const HEADING = '## Repository layout';

/** Entries git tracks at the root of HEAD, in forward-slash form. */
function trackedRootEntries(): string[] {
  return execFileSync('git', ['ls-tree', '--name-only', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
    .split('\n')
    .filter(Boolean)
    .map((entry) => entry.replace(/\\/g, '/'));
}

/** The README section that documents the root: the heading up to the next one. */
function layoutSection(readme: string): string {
  const start = readme.indexOf(HEADING);
  if (start < 0) return '';
  const rest = readme.slice(start + HEADING.length);
  const next = rest.search(/^## /m);
  return next < 0 ? rest : rest.slice(0, next);
}

/** Does the section name this entry? A directory is usually written with its
 *  trailing slash, so both spellings count as naming it. */
function names(section: string, entry: string): boolean {
  return section.includes('`' + entry + '`') || section.includes('`' + entry + '/`');
}

describe('root layout', () => {
  it.skipIf(!isGitCheckout(root))('README names every tracked root entry', () => {
    const section = layoutSection(fs.readFileSync(path.join(root, 'README.md'), 'utf8'));
    expect(section).not.toBe('');
    const entries = trackedRootEntries();
    expect(entries.length).toBeGreaterThan(10);
    expect(entries.filter((entry) => !names(section, entry))).toEqual([]);
  });
});
