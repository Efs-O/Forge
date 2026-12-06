/**
 * The suppression ceiling is the real count, not a number someone typed.
 *
 * `eslint-suppressions.json` holds today's per-file violations for the five
 * code-shape rules, so a file may only get better; `test/fixtures/suppressions-ceiling.json`
 * holds the per-rule TOTAL of that file, and `scripts/ceiling-sync.mjs` is its only
 * writer (it refuses a rise). Two things are pinned here:
 *
 * - the ceiling EQUALS today's totals, rule for rule — not "at most". A lane that
 *   pruned violations but forgot `npm run ceiling:sync` fails this, so the ceiling
 *   never lags behind the count and a later wave cannot read a stale number as its
 *   allowance;
 * - the paths `ceiling-sync.mjs` can take (seed, lower, equal, refused rise, a rule
 *   that appears with no ceiling row, a missing suppressions file) run on temp
 *   files, so the refusal is tested without touching the repo's numbers.
 *
 * No `git show HEAD~1:` comparison: a shallow clone has no HEAD~1.
 */
import { spawnSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ceilingText, totalsByRule } from '../../scripts/ceiling-sync.mjs';

const root = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(root, 'scripts', 'ceiling-sync.mjs');
const CEILING_PATH = path.join(root, 'test', 'fixtures', 'suppressions-ceiling.json');
const SUPPRESSIONS_PATH = path.join(root, 'eslint-suppressions.json');

describe('the committed ceiling equals the committed suppressions', () => {
  it('totals every rule to the ceiling number, exactly', () => {
    const ceiling = new Map(
      Object.entries(JSON.parse(readFileSync(CEILING_PATH, 'utf8')) as Record<string, number>),
    );
    expect(totalsByRule(SUPPRESSIONS_PATH)).toEqual(ceiling);
  });

  it('is the text ceiling-sync.mjs writes today: sorted keys, two spaces, LF, newline at end', () => {
    expect(readFileSync(CEILING_PATH, 'utf8')).toBe(ceilingText(totalsByRule(SUPPRESSIONS_PATH)));
  });
});

describe('ceiling-sync.mjs on temp files', () => {
  let dir: string;

  /** Two files, so a total is a sum and not one file's count. */
  const SUPPRESSIONS_TEXT = JSON.stringify({
    'src/a.ts': { complexity: { count: 3 }, 'max-depth': { count: 1 } },
    'src/b.ts': { complexity: { count: 2 } },
  });
  const TOTALS = { complexity: 5, 'max-depth': 1 };

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'suppressions-shrink-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(suppressions: string, ceiling: string) {
    const r = spawnSync(
      process.execPath,
      [SCRIPT, '--suppressions', suppressions, '--ceiling', ceiling],
      { encoding: 'utf8' },
    );
    return { status: r.status, output: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  }

  function suppressionsFile(name: string): string {
    const p = path.join(dir, name);
    writeFileSync(p, SUPPRESSIONS_TEXT, 'utf8');
    return p;
  }

  function ceilingFile(name: string, contents: Record<string, number>): string {
    const p = path.join(dir, name);
    writeFileSync(p, `${JSON.stringify(contents, null, 2)}\n`, 'utf8');
    return p;
  }

  it('seeds a ceiling file that does not exist yet', () => {
    const sup = suppressionsFile('seed-sup.json');
    const ceil = path.join(dir, 'seed-ceiling.json');
    expect(run(sup, ceil).status).toBe(0);
    expect(JSON.parse(readFileSync(ceil, 'utf8'))).toEqual(TOTALS);
  });

  it('writes the totals when they are below the ceiling', () => {
    const sup = suppressionsFile('lower-sup.json');
    const ceil = ceilingFile('lower-ceiling.json', { complexity: 9, 'max-depth': 4 });
    expect(run(sup, ceil).status).toBe(0);
    expect(JSON.parse(readFileSync(ceil, 'utf8'))).toEqual(TOTALS);
  });

  it('leaves the ceiling file byte-identical when the totals already match', () => {
    const sup = suppressionsFile('equal-sup.json');
    const ceil = path.join(dir, 'equal-ceiling.json');
    const before = ceilingText(new Map(Object.entries(TOTALS)));
    writeFileSync(ceil, before, 'utf8');
    expect(run(sup, ceil).status).toBe(0);
    expect(readFileSync(ceil, 'utf8')).toBe(before);
  });

  it('refuses a rise: exit 1, the file unchanged, the offending rule named', () => {
    const sup = suppressionsFile('rise-sup.json');
    const ceil = ceilingFile('rise-ceiling.json', { complexity: 4, 'max-depth': 1 });
    const before = readFileSync(ceil, 'utf8');
    const r = run(sup, ceil);
    expect(r.status).toBe(1);
    expect(readFileSync(ceil, 'utf8')).toBe(before);
    expect(r.output).toContain('complexity: 5 > ceiling 4');
  });

  it('counts a rule missing from an existing ceiling as a rise over 0', () => {
    const sup = suppressionsFile('newrule-sup.json');
    const ceil = ceilingFile('newrule-ceiling.json', { complexity: 5 });
    const before = readFileSync(ceil, 'utf8');
    const r = run(sup, ceil);
    expect(r.status).toBe(1);
    expect(readFileSync(ceil, 'utf8')).toBe(before);
    expect(r.output).toContain('max-depth: 1 > ceiling 0');
  });

  it('fails loudly when the suppressions file is missing', () => {
    const r = run(path.join(dir, 'no-such-suppressions.json'), path.join(dir, 'any-ceiling.json'));
    expect(r.status).toBe(1);
    expect(r.output).toContain('does not exist');
  });
});

/**
 * `test/fixtures/lint-exceptions.json` names the accepted boundary casts by rule,
 * file and source line text (not line number). Four things must hold: the file
 * exists, the snippet is still in it, the file still carries a suppression for the
 * rule, and it has no more listed entries than suppressed casts. The count is an
 * at-most check, so a removed cast only needs its entry dropped, and the total is
 * never hardcoded here.
 */
describe('lint-exceptions.json', () => {
  const RULE = '@typescript-eslint/no-unsafe-type-assertion';
  const EXCEPTIONS_PATH = path.join(root, 'test', 'fixtures', 'lint-exceptions.json');
  const exceptions = JSON.parse(readFileSync(EXCEPTIONS_PATH, 'utf8')) as Record<
    string,
    { file: string; snippet: string; reason: string }[]
  >;
  const suppressions = JSON.parse(readFileSync(SUPPRESSIONS_PATH, 'utf8')) as Record<
    string,
    Record<string, { count: number } | undefined> | undefined
  >;
  const entries = exceptions[RULE] ?? [];
  const absolute = (file: string) => path.join(root, file);
  const suppressedCount = (file: string) => suppressions[file]?.[RULE]?.count ?? 0;

  it('lists only files that exist', () => {
    const missing = entries.filter((e) => !existsSync(absolute(e.file))).map((e) => e.file);
    expect(missing).toEqual([]);
  });

  it('finds every listed snippet in its file', () => {
    const absent = entries
      .filter((e) => existsSync(absolute(e.file)))
      .filter((e) => !readFileSync(absolute(e.file), 'utf8').includes(e.snippet))
      .map((e) => `${e.file}: ${e.snippet}`);
    expect(absent).toEqual([]);
  });

  it('lists only files that still hold a suppression for the rule', () => {
    const unsuppressed = entries
      .filter((e) => suppressedCount(e.file) === 0)
      .map((e) => `${e.file}: ${e.snippet}`);
    expect(unsuppressed).toEqual([]);
  });

  it('lists no more entries per file than that file has suppressions for the rule', () => {
    const listed = new Map<string, number>();
    for (const e of entries) listed.set(e.file, (listed.get(e.file) ?? 0) + 1);
    const over = [...listed]
      .filter(([file, n]) => n > suppressedCount(file))
      .map(([file, n]) => `${file}: ${n} listed > ${suppressedCount(file)} suppressed`);
    expect(over).toEqual([]);
  });
});
