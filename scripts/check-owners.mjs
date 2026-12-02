#!/usr/bin/env node
/**
 * Check that every `src/…` and `webview-ui/src/…` path `docs/OWNERS.md` names
 * still exists.
 *
 * OWNERS.md is the map from a concern to the file that owns it. Code moves and
 * a row keeps pointing at a path that is gone: nothing reads that file at build
 * time, so nothing fails, and the next reader chases a pointer to a file they
 * cannot open. Measured 2026-12-02: 5 rows still named `src/delegation/*` and
 * `src/tools/localAgentTool.ts`, all deleted in 0890f047.
 *
 * The path is the whole backticked span, read verbatim: `src/voice/lexicon.json`
 * is checked as a `.json` file, never as `lexicon.js` with the extension
 * swapped, and a directory span is checked as a directory. A span that starts
 * with one of the two prefixes but is not a real path (a row written
 * `path.ts:17`) is reported rather than half-read, so the row gets fixed.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OWNERS_FILE = join(REPO_ROOT, 'docs', 'OWNERS.md');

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

function main() {
  const ownersFile = process.argv[2] ? resolve(process.argv[2]) : DEFAULT_OWNERS_FILE;
  const shownFile = toPosix(relative(REPO_ROOT, ownersFile));
  const markdown = readFileSync(ownersFile, 'utf8');
  const { checked, missing } = findMissingOwnedPaths(markdown, REPO_ROOT);

  if (missing.length === 0) {
    process.stdout.write(`check-owners: ${checked} owned paths in ${shownFile}, all exist\n`);
    process.exitCode = 0;
    return;
  }

  process.stderr.write(
    `check-owners: ${missing.length} of ${checked} owned paths in ${shownFile} do not exist:\n`,
  );
  for (const { path, lines } of missing) {
    process.stderr.write(`${shownFile}:${lines.join(', ')}: ${path} does not exist\n`);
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
