/**
 * Audit item 3 (module-level state): a module-level `let` is a dependency the
 * import site never names, and every test that imports the module shares it —
 * which is why ten of them were locators the composition root set through a
 * setter nobody could see from the call site.
 *
 * This is the ratchet. `test/fixtures/module-state-baseline.json` lists every
 * module-level `let` in `src/**\/*.ts(x)` as `file:name`. The list only shrinks:
 * a new one fails, and one that is gone from `src` but still listed fails too.
 *
 * Known limit, named rather than hidden: the scan reads `^let ` only. A module-level
 * `const` holding a mutable object (`const registry = new Map()`) is not scanned,
 * so this ratchet does not catch a per-chat store smuggled in as a `const`.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '../..');
const srcDir = path.join(root, 'src');
const baselineFile = path.join(root, 'test', 'fixtures', 'module-state-baseline.json');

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
 * Names every variable one module-level `let` line declares, so a destructured
 * `let { a, b } = ...` or a `let a = 1, b = 2;` is caught rather than slipping
 * past a bare `^let (\w+)` capture. No such form exists in `src` today; the
 * extractor is tested below so the ratchet cannot be beaten by writing one.
 */
function letNames(line: string): string[] {
  if (!line.startsWith('let ')) return [];
  const rest = line.slice(4);
  if (rest.startsWith('{') || rest.startsWith('[')) {
    const close = rest[0] === '{' ? '}' : ']';
    const end = rest.indexOf(close);
    if (end < 0) return [];
    return [...rest.slice(1, end).matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)].map((m) => m[0]);
  }
  return splitTopLevel(rest)
    .map((declarator) => declarator.trim().split(/[\s:=]/)[0] ?? '')
    .filter((name) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name));
}

/** Split a declaration list at commas that sit outside every bracket, string
 *  or template literal, so `let a = f(x, y), b = 2;` names `a` and `b`. A part
 *  left cut by an untracked generic (`Map<string, number>`) keeps its `<` or
 *  `>` and is dropped by the identifier check rather than counted as a name. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let current = '';
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = undefined;
      current += char;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      current += char;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    if (char === ',' && depth <= 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
}

/** Every `file:name` for a module-level `let` in `src`, sorted. */
function moduleStateEntries(): string[] {
  const entries: string[] = [];
  for (const rel of sourceFiles(srcDir)) {
    for (const line of fs.readFileSync(path.join(root, rel), 'utf8').split(/\r?\n/)) {
      for (const name of letNames(line)) entries.push(`${rel}:${name}`);
    }
  }
  return entries.sort();
}

const baseline: string[] = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));

describe('module-level state ratchet (audit item 3)', () => {
  it('the baseline file is sorted and has no duplicates', () => {
    expect(baseline).toEqual([...baseline].sort());
    expect(new Set(baseline).size).toBe(baseline.length);
  });

  it('names destructured and multi-declarator lets, not just the plain form', () => {
    expect(letNames('let active: Pool | undefined;')).toEqual(['active']);
    expect(letNames('let { a, b } = pair;')).toEqual(['a', 'b']);
    expect(letNames('let queue = Promise.resolve(), count = 0;')).toEqual(['queue', 'count']);
    expect(letNames('  let inner = 0;')).toEqual([]);
    expect(letNames('export let shared = 1;')).toEqual([]);
  });

  it('no module-level let is missing from the baseline', () => {
    const missing = moduleStateEntries().filter((entry) => !baseline.includes(entry));
    expect(
      missing,
      missing.length === 0
        ? ''
        : `New module-level \`let\`(s): ${missing.join(', ')}.\n` +
            'A module-level `let` is state no import site names, and every test that ' +
            'imports the file shares it. Pass the value as a dependency (a deps field, ' +
            'a tool-context field, or a constructor argument) instead. If it really is ' +
            'one-per-extension-host, add a one-line reason comment above it and add it ' +
            "to test/fixtures/module-state-baseline.json — with the owner's OK.",
    ).toEqual([]);
  });

  it('the baseline only shrinks: an entry gone from src is deleted from it', () => {
    const present = new Set(moduleStateEntries());
    const stale = baseline.filter((entry) => !present.has(entry));
    expect(
      stale,
      stale.length === 0
        ? ''
        : `Listed but no longer in src: ${stale.join(', ')}. ` +
            'Delete these from test/fixtures/module-state-baseline.json.',
    ).toEqual([]);
  });
});
