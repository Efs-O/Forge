#!/usr/bin/env node
/**
 * AST-based static runtime circular-dependency checker for `src/`.
 *
 * Parses every `.ts` / `.tsx` file under `src/` with TypeScript's compiler API,
 * collects relative runtime imports and re-exports (ignoring `import type`,
 * `export type`, and all-type named imports/re-exports), and runs Tarjan's SCC
 * algorithm. Exits 1 if any strongly connected component has size > 1.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SRC_DIR = join(REPO_ROOT, 'src');

/** Normalize path separators to POSIX `/` for deterministic output across OSes. */
function toPosix(filePath) {
  return filePath.replace(/\\/g, '/');
}

/**
 * Extract relative runtime module specifiers (`./...` or `../...`) from a
 * TypeScript source string using the TypeScript AST.
 *
 * Ignores:
 * - `import type ...`
 * - `import { type A, type B } from './x'` (all-type named imports without default)
 * - `export type ... from './x'`
 * - `export { type A, type B } from './x'` (all-type named re-exports)
 *
 * @param {string} sourceText
 * @param {string} [fileName='module.ts']
 * @returns {string[]}
 */
export function extractRuntimeRelativeImports(sourceText, fileName = 'module.ts') {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const specifiers = [];

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (!stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const spec = stmt.moduleSpecifier.text;
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;

      const clause = stmt.importClause;
      if (clause) {
        if (clause.isTypeOnly) continue;
        if (
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly)
        ) {
          continue;
        }
      }
      specifiers.push(spec);
    } else if (ts.isExportDeclaration(stmt)) {
      if (!stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const spec = stmt.moduleSpecifier.text;
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;

      if (stmt.isTypeOnly) continue;
      if (
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause) &&
        stmt.exportClause.elements.length > 0 &&
        stmt.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        continue;
      }
      specifiers.push(spec);
    }
  }

  return specifiers;
}

/** Recursively collect `.ts` and `.tsx` files (excluding `.d.ts`) under `dir`. */
function collectSourceFiles(dir) {
  const results = [];
  if (!existsSync(dir)) return results;

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.endsWith('.d.ts')
    ) {
      results.push(full);
    }
  }
  return results;
}

/**
 * Resolve a relative specifier from `fromFile` to an existing `.ts`/`.tsx` file
 * inside `rootDir`. Returns `null` if it resolves outside `rootDir` or does not exist.
 */
function resolveRelativeImport(fromFile, specifier, rootDir) {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [];

  if (specifier.endsWith('.ts') || specifier.endsWith('.tsx')) {
    candidates.push(base);
  } else if (specifier.endsWith('.js') || specifier.endsWith('.mjs')) {
    const stem = base.replace(/\.(?:m?js)$/, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, base);
  } else {
    candidates.push(`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx'));
  }

  const normalizedRoot = resolve(rootDir);
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    if (!statSync(candidate).isFile()) continue;
    const rel = relative(normalizedRoot, candidate);
    if (rel.startsWith('..') || rel === '') continue;
    return toPosix(rel);
  }
  return null;
}

/**
 * Build a directed adjacency list of relative runtime imports for all `.ts`/`.tsx`
 * files under `rootDir`. Keys and targets are POSIX paths relative to `rootDir`.
 *
 * @param {string} rootDir
 * @returns {Map<string, string[]>}
 */
export function buildRuntimeImportGraph(rootDir) {
  const normalizedRoot = resolve(rootDir);
  const files = collectSourceFiles(normalizedRoot).sort();
  /** @type {Map<string, string[]>} */
  const graph = new Map();

  for (const file of files) {
    const relFrom = toPosix(relative(normalizedRoot, file));
    const sourceText = readFileSync(file, 'utf8');
    const specs = extractRuntimeRelativeImports(sourceText, file);
    const targets = new Set();
    for (const spec of specs) {
      const resolved = resolveRelativeImport(file, spec, normalizedRoot);
      if (resolved && resolved !== relFrom) {
        targets.add(resolved);
      }
    }
    graph.set(relFrom, [...targets].sort());
  }

  return graph;
}

/**
 * Run Tarjan's strongly connected components algorithm and return all SCCs
 * of size > 1, sorted deterministically.
 *
 * @param {string} rootDir
 * @returns {string[][]}
 */
export function findRuntimeCycles(rootDir) {
  const graph = buildRuntimeImportGraph(rootDir);

  let nextIndex = 0;
  /** @type {Map<string, number>} */
  const indexMap = new Map();
  /** @type {Map<string, number>} */
  const lowlinkMap = new Map();
  /** @type {Set<string>} */
  const onStack = new Set();
  /** @type {string[]} */
  const stack = [];
  /** @type {string[][]} */
  const cycles = [];

  /** @param {string} node */
  function strongConnect(node) {
    indexMap.set(node, nextIndex);
    lowlinkMap.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);

    for (const neighbor of graph.get(node) ?? []) {
      if (!indexMap.has(neighbor)) {
        strongConnect(neighbor);
        lowlinkMap.set(node, Math.min(lowlinkMap.get(node), lowlinkMap.get(neighbor)));
      } else if (onStack.has(neighbor)) {
        lowlinkMap.set(node, Math.min(lowlinkMap.get(node), indexMap.get(neighbor)));
      }
    }

    if (lowlinkMap.get(node) === indexMap.get(node)) {
      const scc = [];
      let member;
      do {
        member = stack.pop();
        onStack.delete(member);
        scc.push(member);
      } while (member !== node);

      if (scc.length > 1) {
        cycles.push(scc.sort());
      }
    }
  }

  for (const node of [...graph.keys()].sort()) {
    if (!indexMap.has(node)) {
      strongConnect(node);
    }
  }

  return cycles.sort((a, b) => a[0].localeCompare(b[0]));
}

function main() {
  const targetDir = process.argv[2] ? resolve(process.argv[2]) : DEFAULT_SRC_DIR;
  const cycles = findRuntimeCycles(targetDir);

  if (cycles.length === 0) {
    process.stdout.write(`check-cycles: 0 runtime circular dependencies in ${toPosix(relative(REPO_ROOT, targetDir) || '.')}\n`);
    process.exitCode = 0;
    return;
  }

  process.stderr.write(`check-cycles: found ${cycles.length} runtime circular dependency SCC(s):\n`);
  for (let i = 0; i < cycles.length; i += 1) {
    const scc = cycles[i];
    process.stderr.write(`\nSCC #${i + 1} (${scc.length} files):\n`);
    for (const file of scc) {
      process.stderr.write(`  - ${file}\n`);
    }
  }
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
