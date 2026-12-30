/**
 * Pins the two `package.json` scripts that decide whether a CI pass can be recorded: `ci` must hand
 * the full `ci:steps` chain to the lock holder with `--ci-pass`, and `ci:steps` must not contain the
 * recorder, so no step of the chain can write a pass by itself. Drift in either fails here rather
 * than as a push gate that silently refuses (or, worse, accepts) a run.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CI_PASS_COMMAND } from '../../scripts/record-ci-pass.mjs';

const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
};

describe('package.json wires the CI pass to the lock holder', () => {
  it('runs ci through ci-lock with --ci-pass on exactly the full chain', () => {
    expect(pkg.scripts.ci).toBe(`node scripts/ci-lock.mjs --ci-pass ${CI_PASS_COMMAND}`);
    expect(CI_PASS_COMMAND).toBe('npm run ci:steps');
  });

  it('does not end ci:steps with the record step, or contain the recorder at all', () => {
    const steps = pkg.scripts['ci:steps'] ?? '';
    const lastStep = steps.split('&&').pop()?.trim() ?? '';
    expect(lastStep).not.toMatch(/record-ci-pass/);
    expect(steps).not.toMatch(/record-ci-pass/);
  });
});
