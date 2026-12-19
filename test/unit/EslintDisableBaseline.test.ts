/**
 * Escape hatches (clone-ready plan item 6, guard from the owner's "are we
 * covered that we won't face these again"): a line that turns a rule off for
 * itself is invisible to every ratchet that counts violations, so the escape
 * hatches themselves are the thing worth pinning.
 *
 * This is the ratchet. `test/fixtures/eslint-disable-baseline.json` lists every
 * `eslint-disable` line in `src` and `webview-ui/src` as `file:line-text`. The
 * text, not the line number, so editing a file above one of these does not
 * fail the test. A new one fails; a removed one must be deleted from the list.
 *
 * The count today is 9 lines in 7 files, each with a reason comment. Explicit
 * `any` needs no list: `no-explicit-any` refuses it outright (plan R2: the 12
 * grep hits were comments and strings).
 *
 * Known limit, named rather than hidden: the scan looks for the text
 * `eslint-disable` anywhere in a line, so a `/* eslint-enable *\/` that follows
 * a block disable is not itself listed — the disable line that opened it is.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '../..');
const baselineFile = path.join(root, 'test', 'fixtures', 'eslint-disable-baseline.json');
const scannedRoots = ['src', 'webview-ui/src'];

/** Every `.ts`/`.tsx` under `dir`, as paths relative to the repo root with `/`. */
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name))
      out.push(path.relative(root, full).replace(/\\/g, '/'));
  }
  return out;
}

/**
 * One entry per `eslint-disable` line: `file:trimmed-line-text`. Whole-line
 * block disables, next-line disables and a disable inside a block comment all
 * count; an `eslint-enable` does not.
 */
export function eslintDisableEntries(file: string, text: string): string[] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.includes('eslint-disable'))
    .map((line) => `${file}:${line.trim()}`);
}

/** Every `eslint-disable` entry in `src` and `webview-ui/src`, sorted. */
function allEntries(): string[] {
  const entries: string[] = [];
  for (const dir of scannedRoots) {
    for (const rel of sourceFiles(path.join(root, dir))) {
      entries.push(...eslintDisableEntries(rel, fs.readFileSync(path.join(root, rel), 'utf8')));
    }
  }
  return entries.sort();
}

const baseline: string[] = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));

describe('eslint-disable ratchet (clone-ready plan item 6)', () => {
  it('the baseline file is sorted', () => {
    // Duplicates are kept and meant: `src/uninstall.ts` carries the same
    // disable twice, and each is its own escape hatch. Both directions of the
    // ratchet still work, because today's list is compared as it stands — add a
    // third and one shows up as new, drop one and one shows up as stale.
    expect(baseline).toEqual([...baseline].sort());
  });

  it('names every disable form on a sample, not the enable that follows, and keeps a repeat', () => {
    const sample = [
      'const a = 1;',
      '// eslint-disable-next-line no-console',
      'console.log(a);',
      '/* eslint-disable max-len */',
      '/* eslint-enable max-len */',
      'const s = "the word eslint-disable in a string";',
      '// eslint-disable-next-line no-console',
    ].join('\n');
    const entries = eslintDisableEntries('sample.ts', sample);
    // In file order: the scanner does not sort, `allEntries` does.
    expect(entries).toEqual([
      'sample.ts:// eslint-disable-next-line no-console',
      'sample.ts:/* eslint-disable max-len */',
      'sample.ts:const s = "the word eslint-disable in a string";',
      'sample.ts:// eslint-disable-next-line no-console',
    ]);
  });

  it('no eslint-disable line is missing from the baseline', () => {
    const present = new Set(baseline);
    const missing = allEntries().filter((entry) => !present.has(entry));
    expect(
      missing,
      missing.length === 0
        ? ''
        : `New escape hatch(es): ${missing.join(', ')}.\n` +
            'An `eslint-disable` is a rule switched off for its own line, which no ' +
            'violation-counting ratchet can see. Remove the disable by fixing the ' +
            'violation it hides. Never edit test/fixtures/eslint-disable-baseline.json ' +
            'to pass — it only shrinks: a line is deleted when the disable leaves `src`.',
    ).toEqual([]);
  });

  it('the baseline only shrinks: a line gone from src is deleted from it', () => {
    const present = new Set(allEntries());
    const stale = baseline.filter((entry) => !present.has(entry));
    expect(
      stale,
      stale.length === 0
        ? ''
        : `Listed but no longer in src: ${stale.join(', ')}. ` +
            'Delete these from test/fixtures/eslint-disable-baseline.json.',
    ).toEqual([]);
  });
});
