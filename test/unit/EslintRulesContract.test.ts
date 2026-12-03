/**
 * Two lint rules carry decisions this repo has already paid for, and both break
 * silently when someone "fixes" the config:
 * - `max-params` at 7: every function over that list takes one typed options
 *   object instead, so a new call site cannot add an eighth positional argument
 *   and reorder it by accident.
 * - `no-empty` with `allowEmptyCatch: false`: a `catch {}` with no statement is
 *   refused, so a swallowed failure has to be surfaced, logged, or explained in
 *   code rather than left blank.
 * The rules live in `eslint.config.mjs`, so this file asserts the exact options rather than
 * re-running ESLint: a wrong severity or a dropped option is the failure mode.
 */
import * as path from 'path';
import { beforeAll, describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..', '..');
let rules: Record<string, unknown>;

beforeAll(async () => {
  const module = await import(path.join(root, 'eslint.config.mjs'));
  const config = module.default.find(
    (entry: { rules?: Record<string, unknown> }) =>
      entry.rules?.['max-params'] !== undefined &&
      entry.rules['no-empty'] !== undefined,
  ) as { rules: Record<string, unknown> } | undefined;
  if (!config) throw new Error('eslint.config.mjs has no rules config');
  rules = config.rules;
});

describe('eslint.config.mjs parameter and empty-block rules', () => {
  it('caps function parameters at 7', () => {
    expect(rules['max-params']).toEqual(['error', 7]);
  });

  it('refuses an empty catch block', () => {
    expect(rules['no-empty']).toEqual(['error', { allowEmptyCatch: false }]);
  });
});
