#!/usr/bin/env node
import { mkdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const budgetPath = resolve(root, 'scripts/test-type-budget.json');
const { max_errors: budget } = JSON.parse(readFileSync(budgetPath, 'utf8'));
if (!Number.isInteger(budget) || budget < 0) {
  process.stderr.write(`Invalid max_errors in ${budgetPath}\n`);
  process.exit(1);
}

const tsc = resolve(root, 'node_modules/typescript/bin/tsc');
// Incremental, like type-check:ext and type-check:webview: a warm run re-checks
// only what changed, so check:changed can afford the test project too. The build
// info goes in the gitignored cache dir, which check:changed does not create.
mkdirSync(resolve(root, '.forge/tmp'), { recursive: true });
const result = spawnSync(
  process.execPath,
  [
    tsc,
    '--noEmit',
    '-p',
    'tsconfig.test.json',
    '--incremental',
    '--tsBuildInfoFile',
    '.forge/tmp/tsbuildinfo-test',
  ],
  { cwd: root, encoding: 'utf8' },
);
if (result.error) {
  process.stderr.write(`${result.error.message}\n`);
  process.exit(1);
}

const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
const errors = output.split(/\r?\n/u).filter((line) => /error TS\d+:/u.test(line));
const outsideTests = errors.filter((line) => {
  const match = line.match(/^(.+?)\(\d+,\d+\): error TS\d+:/u);
  return !match || !match[1].replaceAll('\\', '/').startsWith('test/');
});
if (outsideTests.length > 0) {
  process.stderr.write(`Found ${outsideTests.length} TypeScript error(s) outside test/:\n`);
  process.stderr.write(`${outsideTests.join('\n')}\n`);
}

const count = errors.length;
process.stdout.write(`test types: ${count} errors (budget ${budget})\n`);
if (count < budget) process.stdout.write('Lower max_errors in scripts/test-type-budget.json to the current count.\n');
if (outsideTests.length > 0 || count > budget || result.status !== 0 && count === 0) {
  process.exitCode = 1;
}
