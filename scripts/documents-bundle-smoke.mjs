/**
 * Lane A gate for F-01/F-10: the documents bundle must read a PDF when nothing
 * can resolve `node_modules`, which is the installed-VSIX condition that every
 * unit test hides.
 *
 * Why this exists: vitest loads `pdfjs-dist/legacy/build/pdf.mjs` as real ESM
 * with a real `import.meta.url`, and `@napi-rs/canvas` resolves from the repo's
 * `node_modules`, so pdf.js finds a real `DOMMatrix` there. The shipped bundle
 * does neither — esbuild turns `import.meta` into `{}`, so pdf.js's own Node
 * polyfill (`createRequire(import.meta.url)`) throws into a `warn`, and the
 * module-level `const SCALE_MATRIX = new DOMMatrix();` then throws
 * `ReferenceError: DOMMatrix is not defined`. That is F-01, and no unit test
 * could see it.
 *
 * So: bundle `src/documents/index.ts` with the extension's own esbuild options,
 * copy the output into `os.tmpdir()` where no `node_modules` chain reaches the
 * repo, `require` it under plain node, and read a one-page and a two-page PDF
 * from there. Run by `npm run ci` (`package.json` `ci:steps`) and by
 * `test/unit/DocumentsBundleSmoke.test.ts`.
 */
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyPdfJs, extensionConfig } from './esbuild-options.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** What each committed fixture must answer with, page markers included. */
const CASES = [
  { file: 'sample.pdf', expect: ['--- page 1 ---', 'PDF sample text'] },
  {
    file: 'two-page.pdf',
    expect: ['--- page 1 ---', 'First page text', '--- page 2 ---', 'Second page text'],
  },
];

/**
 * The child that reads the PDFs. Written into the temp folder and run by plain
 * node, with no bundler, no vitest and no `node_modules` above it. It states its
 * own premise (nothing resolvable) and exits 2 if that premise is false, so a
 * machine that happens to grow a stray `node_modules` above the temp folder
 * fails here instead of passing the gate for the wrong reason.
 */
const RUNNER = `'use strict';
const Module = require('module');
const fs = require('fs');
const path = require('path');

// The extension host answers require('vscode'); nothing else is available here.
const endless = new Proxy(function () {}, {
  get: (target, key) => (key === 'then' ? undefined : endless),
  apply: () => endless,
  construct: () => endless,
});
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return endless;
  return originalLoad.call(this, request, parent, isMain);
};

const bundle = process.argv[2];
const cases = JSON.parse(process.argv[3]);
const bundleDir = path.dirname(bundle);
for (const name of ['@napi-rs/canvas', 'pdfjs-dist']) {
  try {
    require.resolve(name, { paths: [bundleDir] });
    console.log('ISOLATION-BROKEN ' + name + ' resolves from ' + bundleDir);
    process.exit(2);
  } catch {
    console.log('isolated: ' + name + ' unresolvable from ' + bundleDir);
  }
}
const documents = require(bundle);
(async () => {
  let failed = false;
  for (const name of cases) {
    const file = path.join(bundleDir, name);
    try {
      const text = await documents.readDocument(name, fs.readFileSync(file));
      console.log('READ ' + name + ' OK ' + text.length + ' chars\\n' + text);
    } catch (error) {
      failed = true;
      console.log('READ ' + name + ' FAILED: ' + (error && error.message ? error.message : String(error)));
    }
  }
  process.exit(failed ? 1 : 0);
})().catch((error) => {
  console.log('RUNNER ERROR ' + (error && error.stack ? error.stack : String(error)));
  process.exit(3);
});
`;

const failures = [];
const tempDir = mkdtempSync(path.join(os.tmpdir(), 'forge-documents-bundle-smoke-'));
try {
  // The same copy step the build runs, into the temp folder: the inlined legacy
  // pdf.js looks for "./pdf.worker.mjs" next to the bundle, and a gate that
  // hand-copied its own list of shipped files could pass while the VSIX ships a
  // folder the read cannot use.
  copyPdfJs(tempDir);
  await build({
    ...extensionConfig({ release: false }),
    entryPoints: [path.join(repoRoot, 'src', 'documents', 'index.ts')],
    outfile: path.join(tempDir, 'documents-bundle.js'),
    sourcemap: false,
  });
  const bundlePath = path.join(tempDir, 'documents-bundle.js');
  for (const testCase of CASES) {
    cpSync(
      path.join(repoRoot, 'test', 'fixtures', 'documents', testCase.file),
      path.join(tempDir, testCase.file),
    );
  }
  const runnerPath = path.join(tempDir, 'runner.cjs');
  writeFileSync(runnerPath, RUNNER);

  const child = spawnSync(
    process.execPath,
    [runnerPath, bundlePath, JSON.stringify(CASES.map((testCase) => testCase.file))],
    { cwd: tempDir, encoding: 'utf8' },
  );
  const stdout = `${child.stdout ?? ''}${child.stderr ?? ''}`;
  console.log(stdout.trimEnd());

  if (child.status !== 0) {
    failures.push(`runner exited ${child.status ?? `signal ${child.signal}`}`);
  }
  if (stdout.includes('ISOLATION-BROKEN')) {
    failures.push('the temp folder could resolve node_modules, so it did not reproduce a package');
  }
  for (const testCase of CASES) {
    if (!stdout.includes(`READ ${testCase.file} OK`)) {
      failures.push(`${testCase.file} was not read`);
      continue;
    }
    for (const expected of testCase.expect) {
      if (!stdout.includes(expected)) failures.push(`${testCase.file} did not contain ${JSON.stringify(expected)}`);
    }
  }
  console.log(
    `documents-bundle-smoke: bundle ${statSync(bundlePath).size.toLocaleString('en-US')} bytes at ${bundlePath}`,
  );
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`documents-bundle-smoke FAILED:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log('documents-bundle-smoke: PDFs read from a bundle with no node_modules above it');
