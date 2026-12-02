#!/usr/bin/env node
/**
 * Check that every relative module path inside a `vi` mock call in `test/`
 * still resolves to a file.
 *
 * Tests are not type-checked (`tsconfig.json` excludes `test`), so a `vi.mock`
 * aimed at a module that was renamed or deleted fails nothing: Vitest finds no
 * module to mock, the mock silently stops applying, and the test runs against
 * the real code while still reading as a mocked-unit test.
 *
 * The calls are read from the TypeScript AST rather than a regex, because
 * `vi.importActual< typeof import('../x') >('../x')` puts the real argument
 * several lines after the method name (`test/unit/LspReadiness.test.ts:89`),
 * and the generic's own string literal is not the path being mocked.
 *
 * Checked methods: `vi.mock`, `vi.doMock`, `vi.importActual`, `vi.importMock`.
 * Bare specifiers (`vscode`, `node:fs`, `@scope/pkg`) are skipped: Vitest
 * resolves them itself, and a missing one fails at run time.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_TEST_DIR = join(REPO_ROOT, 'test');

/** The `vi.<method>` calls whose first argument names a module to mock. */
const MOCK_METHODS = new Set(['mock', 'doMock', 'importActual', 'importMock']);

/** Normalize path separators to POSIX `/` for deterministic output across OSes. */
function toPosix(filePath) {
  return filePath.replace(/\\/g, '/');
}

/**
 * Is this the `<callee>.<method>` of a `vi` mock call? The leftmost receiver
 * must be the `vi` import, so a fake object's own `obj.mock('./x')` is not read
 * as a mock path.
 */
function mockMethodOf(callee) {
  if (!ts.isPropertyAccessExpression(callee)) return null;
  const method = callee.name.text;
  if (!MOCK_METHODS.has(method)) return null;
  let receiver = callee.expression;
  while (ts.isPropertyAccessExpression(receiver)) receiver = receiver.expression;
  if (ts.isIdentifier(receiver) && receiver.text === 'vi') return method;
  return null;
}

/**
 * Every relative module path passed to a `vi` mock call, with the 1-based line
 * the path text itself sits on (the line to edit).
 *
 * Non-literal arguments — a template literal, a variable, a call — and calls
 * with no arguments are skipped, not reported: there is no path text to check.
 *
 * @param {string} sourceText
 * @param {string} fileName - used only for positions and parse errors.
 * @returns {{method: string, line: number, specifier: string}[]}
 */
export function extractMockSpecifiers(sourceText, fileName = 'module.ts') {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  /** @type {{method: string, line: number, specifier: string}[]} */
  const found = [];

  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const method = mockMethodOf(node.expression);
      const first = node.arguments[0];
      // `ts.isStringLiteral` is false for a template literal on purpose.
      if (method && first && ts.isStringLiteral(first) && first.text.startsWith('.')) {
        // `getStart`, not `pos`: `pos` is where the previous token ended, which
        // for `vi.importActual<…>(\n  './x')` is the line of the `>`.
        const { line } = sourceFile.getLineAndCharacterOfPosition(first.getStart(sourceFile));
        found.push({ method, line: line + 1, specifier: first.text });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return found;
}

/**
 * The files a relative specifier could name, in the order Vitest would try
 * them: the path itself, then with a `.ts`, `.tsx`, `.js` or `.mjs` suffix,
 * then a directory's `index.ts`.
 */
function candidatePaths(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier);
  return [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, join(base, 'index.ts')];
}

/**
 * Parse one source file and report every relative mock path with whether it
 * resolves. Pure apart from the filesystem probe, which the caller can inject
 * (the unit test passes a predicate instead of touching disk).
 *
 * @param {string} sourceText
 * @param {string} filePath - absolute path of the file, so relative specifiers
 *   resolve against its own folder.
 * @param {(path: string) => boolean} [exists]
 * @returns {{method: string, line: number, specifier: string, resolved: boolean,
 *   resolvedPath: string | null}[]}
 */
export function analyzeMockCalls(sourceText, filePath, exists = existsSync) {
  return extractMockSpecifiers(sourceText, filePath).map((call) => {
    const hit = candidatePaths(filePath, call.specifier).find((candidate) => exists(candidate));
    return { ...call, resolved: hit !== undefined, resolvedPath: hit ?? null };
  });
}

/** Recursively collect `.ts` and `.tsx` files (excluding `.d.ts`) under `dir`. */
function collectTestFiles(dir) {
  const results = [];
  if (!existsSync(dir)) return results;

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTestFiles(full));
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
 * Check every test file under `dir`.
 *
 * @param {string} dir
 * @param {(path: string) => boolean} [exists]
 * @returns {{checked: number, failures: {file: string, method: string, line: number,
 *   specifier: string}[]}}
 */
export function checkMockPaths(dir, exists = existsSync) {
  const failures = [];
  let checked = 0;
  for (const file of collectTestFiles(resolve(dir)).sort()) {
    const calls = analyzeMockCalls(readFileSync(file, 'utf8'), file, exists);
    checked += calls.length;
    for (const call of calls) {
      if (!call.resolved) failures.push({ file, ...call });
    }
  }
  return { checked, failures };
}

function main() {
  const targetDir = process.argv[2] ? resolve(process.argv[2]) : DEFAULT_TEST_DIR;
  const { checked, failures } = checkMockPaths(targetDir);
  const shownDir = toPosix(relative(REPO_ROOT, targetDir) || '.');

  if (failures.length === 0) {
    process.stdout.write(`check-mocks: ${checked} mock paths resolve under ${shownDir}\n`);
    process.exitCode = 0;
    return;
  }

  process.stderr.write(`check-mocks: ${failures.length} of ${checked} mock paths do not resolve:\n`);
  for (const failure of failures) {
    const file = toPosix(relative(REPO_ROOT, failure.file));
    process.stderr.write(`${file}:${failure.line}: ${failure.specifier} does not resolve\n`);
  }
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
