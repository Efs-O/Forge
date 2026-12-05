#!/usr/bin/env node
/**
 * Derive `test/fixtures/suppressions-ceiling.json` from `eslint-suppressions.json`,
 * and refuse a rise.
 *
 * The five code-shape rules (clone-ready plan, phase 0a) are enforced with ESLint
 * bulk suppressions: `eslint-suppressions.json` holds today's per-file counts, so
 * a file may only get better. A number there is a ceiling in practice, but nothing
 * said so: a lane that ran `--suppress-rule` over a folder instead of a single new
 * path could quietly raise a rule's total back up, and the next lane would read
 * the raised number as "this is where we are".
 *
 * This script makes the ceiling a file, and the file a derived one:
 * - it sums every rule's counts across all files in the suppressions file;
 * - a ceiling file that does not exist yet is the seed case: it writes the current
 *   totals and exits 0 (phase 0 only);
 * - when every total is at or below its ceiling, it writes the current totals
 *   (lower or equal) and exits 0, so a prune that was never followed by a sync
 *   cannot leave the ceiling lagging behind;
 * - when any total is above its ceiling, it writes nothing, prints one line per
 *   offending rule and exits 1;
 * - a rule present in the suppressions file but missing from an existing ceiling is
 *   a rise against a ceiling of 0.
 *
 * The write is a temp file plus rename, so a crash leaves the old ceiling readable.
 *
 * Usage: node scripts/ceiling-sync.mjs [--suppressions <path>] [--ceiling <path>]
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SUPPRESSIONS_FILE = join(REPO_ROOT, 'eslint-suppressions.json');
const CEILING_FILE = join(REPO_ROOT, 'test', 'fixtures', 'suppressions-ceiling.json');

/** @param {string[]} argv @returns {{ suppressions: string, ceiling: string }} */
function parseArgs(argv) {
  const out = { suppressions: SUPPRESSIONS_FILE, ceiling: CEILING_FILE };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--suppressions' || arg === '--ceiling') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`${arg} needs a path`);
      }
      out[arg === '--suppressions' ? 'suppressions' : 'ceiling'] = resolve(value);
      i += 1;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return out;
}

/**
 * Sum each rule's counts across every file entry.
 * @param {string} path suppressions file to read
 * @returns {Map<string, number>} rule id -> total violations
 */
export function totalsByRule(path) {
  const text = readFileSync(path, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`${path} is not valid JSON: ${err.message}`);
  }
  const totals = new Map();
  for (const [file, rules] of Object.entries(parsed ?? {})) {
    if (!rules || typeof rules !== 'object') {
      throw new Error(`${path}: entry for ${file} is not an object of rules`);
    }
    for (const [rule, entry] of Object.entries(rules)) {
      const count = /** @type {{ count?: number }} */ (entry).count;
      if (!Number.isInteger(count) || count < 0) {
        throw new Error(`${path}: ${file} / ${rule} has no integer count`);
      }
      totals.set(rule, (totals.get(rule) ?? 0) + count);
    }
  }
  return totals;
}

/** @param {Map<string, number>} totals @returns {string} the ceiling file text */
export function ceilingText(totals) {
  const sorted = Object.fromEntries([...totals.entries()].sort((a, b) => a[0].localeCompare(b[0])));
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

/**
 * @param {Map<string, number>} totals current per-rule totals
 * @param {Map<string, number>} ceiling existing ceiling, empty when the file is absent
 * @returns {{ rule: string, total: number, ceiling: number }[]} every rule above its ceiling
 */
export function rises(totals, ceiling) {
  const bad = [];
  for (const [rule, total] of totals) {
    const limit = ceiling.get(rule) ?? 0;
    if (total > limit) bad.push({ rule, total, ceiling: limit });
  }
  return bad.sort((a, b) => a.rule.localeCompare(b.rule));
}

function main() {
  const { suppressions, ceiling } = parseArgs(process.argv.slice(2));
  if (!existsSync(suppressions)) {
    console.error(
      `ceiling-sync: ${suppressions} does not exist. Run eslint with --suppress-rule first.`,
    );
    return 1;
  }
  let totals;
  try {
    totals = totalsByRule(suppressions);
  } catch (err) {
    console.error(`ceiling-sync: ${err.message}`);
    return 1;
  }


  let existing = new Map();
  const hadCeiling = existsSync(ceiling);
  if (hadCeiling) {
    const text = readFileSync(ceiling, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      console.error(`ceiling-sync: ${ceiling} is not valid JSON: ${err.message}`);
      return 1;
    }
    existing = new Map(Object.entries(parsed ?? {}).map(([k, v]) => [k, Number(v)]));
  }

  // A ceiling file that does not exist yet is the seed case: with no ceiling to
  // compare against, every rule would read as a rise over 0 and phase 0 could
  // never finish.
  const over = hadCeiling ? rises(totals, existing) : [];
  if (over.length > 0) {
    for (const { rule, total, ceiling: limit } of over) {
      console.log(`${rule}: ${total} > ceiling ${limit}`);
    }
    console.error(
      `ceiling-sync: refused to raise ${over.length} rule total(s); ${ceiling} left unchanged.`,
    );
    return 1;
  }

  const text = ceilingText(totals);
  const tmp = `${ceiling}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  try {
    renameSync(tmp, ceiling);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* the temp file is never read */
    }
    console.error(`ceiling-sync: could not write ${ceiling}: ${err.message}`);
    return 1;
  }
  console.log(
    `ceiling-sync: wrote ${ceiling} from ${suppressions} (${totals.size} rules, ${[
      ...totals.values(),
    ].reduce((a, b) => a + b, 0)} suppressed violations).`,
  );
  return 0;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main();
}
