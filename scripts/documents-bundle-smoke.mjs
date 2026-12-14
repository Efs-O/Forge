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
 *
 * F-19b is the second half of the same lesson: plain node is not the host's global
 * shape, and a check that runs in plain node passed while every `read_file` on a
 * PDF in the installed extension failed. Node has a `navigator` global since node
 * 21, and node answers pdf.js's own `isNodeJS` test as true where the host answers
 * false — which is what would let pdf.js's Node polyfill hand a `navigator` back.
 * So the child puts on the Electron marks and removes the value of every name in
 * `HOST_MISSING_GLOBALS` before reading, and prints both facts. Measured on
 * `95a9613c` the strip makes this check fail with the host's own error verbatim;
 * that is the point, and `test/unit/DocumentsBundleSmoke.test.ts` pins the strip
 * lines so the check cannot quietly go back to running in plain node.
 */
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// The globals the extension host has no value for, imported from the one module
// that supplies them, so the check and the install cannot drift (F-19b, plan §8.1).
import { HOST_MISSING_GLOBALS } from '../src/documents/pdfDomMatrix.ts';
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
const strip = JSON.parse(process.argv[4] || '[]');
const bundleDir = path.dirname(bundle);

// The VS Code extension host is not a plain-node global shape, and the check has
// to match it (F-19b). Two differences matter here:
// 1. It has no \`navigator\`, which is what F-19 crashes on.
// 2. pdf.js's own \`isNodeJS\` test (pdfjs-dist/legacy/build/pdf.mjs:6388) answers
//    FALSE there, because Electron marks the process with \`process.versions.electron\`
//    and a \`process.type\` that is not \`browser\`. That block is the one that would
//    re-create \`navigator\` (pdf.mjs:15787), so without the marks a deleted
//    \`navigator\` is quietly put back before the read starts — measured, this
//    check passed with \`navigator\` deleted until the marks were added.
// The values below are stand-ins: presence and a non-\`browser\` type are what
// pdf.js tests, not the spelling.
process.versions.electron = process.versions.electron || '0.0.0';
process.type = process.type || 'extension';
console.log('host-shape: electron=' + process.versions.electron + ' process.type=' + process.type);
// In the host the name resolves and only its value is missing, so the child
// removes the *value*, not the property: node's \`navigator\` is a getter, and a
// plain assignment to it throws in strict mode. Deleting the property instead
// changes the failure to a ReferenceError, which is a different bug report.
for (const name of strip) {
  const had = Reflect.get(globalThis, name) !== undefined;
  Reflect.defineProperty(globalThis, name, {
    value: undefined,
    writable: true,
    configurable: true,
    enumerable: true,
  });
  console.log('stripped: ' + name + (had ? ' (node had one)' : ' (already absent)'));
}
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
    [
      runnerPath,
      bundlePath,
      JSON.stringify(CASES.map((testCase) => testCase.file)),
      JSON.stringify(HOST_MISSING_GLOBALS),
    ],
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
  const hostShape = /host-shape: electron=(\S+) process\.type=(\S+)/u.exec(stdout);
  if (!hostShape || hostShape[1] === 'undefined' || hostShape[2] === 'browser') {
    failures.push(
      "the child did not answer pdf.js's own isNodeJS test as the extension host does, so its Node polyfill could have supplied the globals this check strips",
    );
  }
  for (const name of HOST_MISSING_GLOBALS) {
    if (!stdout.includes(`stripped: ${name}`)) {
      failures.push(
        `${name} was not removed in the child, so the read did not run in the host's global shape`,
      );
    }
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
