/**
 * Two lint rules carry decisions this repo has already paid for, and both break
 * silently when someone "fixes" the config:
 * - `max-params` at 7: every function over that list takes one typed options
 *   object instead, so a new call site cannot add an eighth positional argument
 *   and reorder it by accident.
 * - `no-empty` with `allowEmptyCatch: false`: a `catch {}` with no statement is
 *   refused, so a swallowed failure has to be surfaced, logged, or explained in
 *   code rather than left blank.
 * The rules live in `.eslintrc.json` (Lane G moves them to a flat config and
 * updates this test), so this file asserts the exact options rather than
 * re-running ESLint: a wrong severity or a dropped option is the failure mode.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..', '..');
const config = JSON.parse(
  fs.readFileSync(path.join(root, '.eslintrc.json'), 'utf8'),
) as { rules: Record<string, unknown> };

describe('.eslintrc.json parameter and empty-block rules', () => {
  it('caps function parameters at 7', () => {
    expect(config.rules['max-params']).toEqual(['error', 7]);
  });

  it('refuses an empty catch block', () => {
    expect(config.rules['no-empty']).toEqual(['error', { allowEmptyCatch: false }]);
  });
});
