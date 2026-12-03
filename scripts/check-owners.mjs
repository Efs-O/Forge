#!/usr/bin/env node
/**
 * Check that `docs/OWNERS.md` and the source tree agree in both directions.
 *
 * OWNERS.md is the map from a concern to the file that owns it. Code moves and
 * a row keeps pointing at a path that is gone: nothing reads that file at build
 * time, so nothing fails, and the next reader chases a pointer to a file they
 * cannot open. Measured 2026-12-02: 5 rows still named `src/delegation/*` and
 * `src/tools/localAgentTool.ts`, all deleted in 0890f047.
 *
 * The other direction landed 2026-12-03: every tracked TypeScript source file
 * under the two prefixes must be named by a row, or sit in
 * `test/fixtures/owners-baseline.json`. The agent board module landed with
 * three files that had no row and nothing failed, because the check only ever
 * asked whether a row points at a file, never whether a file has a row. The
 * baseline is the hole as it was found that day, and it may only shrink: a
 * file that gains a row takes its entry out, so new code cannot widen it.
 *
 * The path is the whole backticked span, read verbatim: `src/voice/lexicon.json`
 * is checked as a `.json` file, never as `lexicon.js` with the extension
 * swapped, and a directory span is checked as a directory. A span that starts
 * with one of the two prefixes but is not a real path (a row written
 * `path.ts:17`) is reported rather than half-read, so the row gets fixed.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OWNERS_FILE = join(REPO_ROOT, 'docs', 'OWNERS.md');
const BASELINE_FILE = join(REPO_ROOT, 'test', 'fixtures', 'owners-baseline.json');

/** Named in the report text, so a reader can find the file from the message. */
const OWNERS_SHOWN = 'docs/OWNERS.md';
const BASELINE_SHOWN = 'test/fixtures/owners-baseline.json';

/** The prefixes a row may point at, resolved from the repo root. */
const CHECKED_PREFIXES = ['src/', 'webview-ui/src/'];

/**
 * Every backticked span in `markdown` that starts with one of `CHECKED_PREFIXES`,
 * with the 1-based line it sits on. The span is taken whole: no extension
 * guessing, no trimming a `:line` suffix.
 *
 * @param {string} markdown
 * @returns {{ path: string, line: number }[]}
 */
export function collectOwnedPaths(markdown) {
  const found = [];
  for (const match of markdown.matchAll(/`([^`\n]+)`/gu)) {
    const span = match[1] ?? '';
    if (!CHECKED_PREFIXES.some((prefix) => span.startsWith(prefix))) continue;
    found.push({ path: span, line: markdown.slice(0, match.index).split('\n').length });
  }
  return found;
}

/**
 * The owned paths that do not exist under `repoRoot`, each with the lines that
 * name it. Several rows pointing at the same dead path collapse into one entry.
 *
 * @param {string} markdown
 * @param {string} [repoRoot=REPO_ROOT]
 * @returns {{ checked: number, missing: { path: string, lines: number[] }[] }}
 */
export function findMissingOwnedPaths(markdown, repoRoot = REPO_ROOT) {
  const root = resolve(repoRoot);
  /** @type {Map<string, number[]>} */
  const byPath = new Map();
  let checked = 0;

  for (const { path, line } of collectOwnedPaths(markdown)) {
    checked += 1;
    if (existsSync(join(root, path))) continue;
    const lines = byPath.get(path);
    if (lines) lines.push(line);
    else byPath.set(path, [line]);
  }

  return {
    checked,
    missing: [...byPath.entries()]
      .map(([path, lines]) => ({ path, lines: lines.sort((a, b) => a - b) }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  };
}

/**
 * A tracked file that needs a row of its own: a TypeScript source file, and
 * never a `.d.ts` declaration file, which carries no behaviour to own.
 *
 * @param {string} filePath - repo-relative POSIX path, as `git ls-files` prints it.
 * @returns {boolean}
 */
export function isSourceFile(filePath) {
  return (filePath.endsWith('.ts') || filePath.endsWith('.tsx')) && !filePath.endsWith('.d.ts');
}

/**
 * The source files that no row names and the baseline does not exempt.
 *
 * A file counts as named when a backticked span `collectOwnedPaths` returns
 * equals its path exactly, so the same verbatim-span rule drives both
 * directions: `src/tools/args.ts:17` names nothing, and a directory span names
 * no file. Sorted, so the report reads the same on every machine.
 *
 * @param {string} markdown - the contents of `docs/OWNERS.md`.
 * @param {string[]} files - tracked source files, repo-relative POSIX paths.
 * @param {string[]} [baseline=[]] - the entries of
 *   `test/fixtures/owners-baseline.json`: files allowed to have no row.
 * @returns {string[]}
 */
export function findUnownedSourceFiles(markdown, files, baseline = []) {
  const named = new Set(collectOwnedPaths(markdown).map((span) => span.path));
  const exempt = new Set(baseline);
  const unowned = [];
  for (const file of files) {
    if (isSourceFile(file) && !named.has(file) && !exempt.has(file)) unowned.push(file);
  }
  return unowned.sort();
}

/**
 * The baseline entries that no longer need to be there: the file has gained an
 * OWNERS row, or it is gone from the repo. The baseline may only shrink, so a
 * row added later has to take its entry out of the file.
 *
 * @param {string[]} baseline - the entries of `test/fixtures/owners-baseline.json`.
 * @param {string} markdown - the contents of `docs/OWNERS.md`.
 * @param {string[]} trackedFiles - everything `git ls-files -- src webview-ui/src`
 *   lists, unfiltered: a `.d.ts` that was baselined is still a file, so it has
 *   not gone anywhere.
 * @returns {{ path: string, reason: string }[]}
 */
export function findStaleBaselineEntries(baseline, markdown, trackedFiles) {
  const named = new Set(collectOwnedPaths(markdown).map((span) => span.path));
  const tracked = new Set(trackedFiles);
  const stale = [];
  for (const path of baseline) {
    if (named.has(path)) stale.push({ path, reason: 'now has an OWNERS row' });
    else if (!tracked.has(path)) stale.push({ path, reason: 'no longer exists' });
  }
  return stale.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** Every file git tracks under the two checked prefixes, as POSIX paths. */
function listTrackedFiles() {
  const out = execFileSync('git', ['ls-files', '--', 'src', 'webview-ui/src'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  return out.split('\n').filter((line) => line !== '');
}

/** The baseline file's entries, or a thrown error naming the file. */
function readBaseline() {
  let raw;
  try {
    raw = readFileSync(BASELINE_FILE, 'utf8');
  } catch {
    throw new Error(
      `check-owners: ${BASELINE_SHOWN} is missing; write the sorted list of source files ` +
        'that have no row in docs/OWNERS.md',
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`check-owners: ${BASELINE_SHOWN} is not valid JSON`);
  }
  if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) {
    throw new Error(`check-owners: ${BASELINE_SHOWN} must be a JSON array of file paths`);
  }
  return parsed;
}

function main() {
  const ownersFile = process.argv[2] ? resolve(process.argv[2]) : DEFAULT_OWNERS_FILE;
  const shownFile = toPosix(relative(REPO_ROOT, ownersFile));
  const markdown = readFileSync(ownersFile, 'utf8');
  const { checked, missing } = findMissingOwnedPaths(markdown, REPO_ROOT);

  let baseline;
  try {
    baseline = readBaseline();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
    return;
  }

  const tracked = listTrackedFiles();
  const source = tracked.filter(isSourceFile);
  const unowned = findUnownedSourceFiles(markdown, source, baseline);
  const stale = findStaleBaselineEntries(baseline, markdown, tracked);
  const named = new Set(collectOwnedPaths(markdown).map((span) => span.path));
  let ownedCount = 0;
  for (const file of source) {
    if (named.has(file)) ownedCount += 1;
  }

  if (missing.length === 0 && unowned.length === 0 && stale.length === 0) {
    process.stdout.write(
      `check-owners: ${checked} owned paths in ${shownFile}, all exist; ` +
        `${ownedCount} source files owned, ${baseline.length} in the baseline\n`,
    );
    process.exitCode = 0;
    return;
  }

  if (missing.length > 0) {
    process.stderr.write(
      `check-owners: ${missing.length} of ${checked} owned paths in ${shownFile} do not exist:\n`,
    );
    for (const { path, lines } of missing) {
      process.stderr.write(`${shownFile}:${lines.join(', ')}: ${path} does not exist\n`);
    }
  }
  if (unowned.length > 0) {
    process.stderr.write(
      `check-owners: ${unowned.length} of ${source.length} source files have no row in ${OWNERS_SHOWN}:\n`,
    );
    for (const path of unowned) {
      process.stderr.write(
        `check-owners: ${path} has no row in ${OWNERS_SHOWN}; add one (concern | owner) ` +
          'or extend the row of the file that owns its concern\n',
      );
    }
  }
  if (stale.length > 0) {
    process.stderr.write(`check-owners: ${stale.length} entries in ${BASELINE_SHOWN} are stale:\n`);
    for (const { path, reason } of stale) {
      process.stderr.write(
        `check-owners: ${path} is in ${BASELINE_SHOWN} but ${reason}; delete it from the baseline\n`,
      );
    }
  }
  process.exitCode = 1;
}

/** Normalize path separators to POSIX `/` for deterministic output across OSes. */
function toPosix(filePath) {
  return filePath.replace(/\\/g, '/');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
