/**
 * The two rules a desktop's `GET /models` row is judged by, and the line between
 * them (`src/vscode/desktopModelMetadata.ts`):
 *
 * - `readStarterRows` decides whether the ANSWER can be trusted at all. It is the
 *   one owner of that decision for both refresh paths — the refresh's own read and
 *   the read a `Forge: Check connection` hands over. It refuses the whole answer,
 *   because a row that is skipped reads as "that model is gone" and would delete a
 *   live laptop entry.
 * - `projectOwnedMetadata` decides what one TRUSTED row says about the six config
 *   fields it owns. Here an unusable value is not a refusal: it deletes the stale
 *   value and says so, which is the behaviour the plan asks for.
 *
 * Keeping both in one file is the point: a caller that mixed the two up would
 * either refuse a refresh it could have run, or delete a field the desktop merely
 * stopped reporting.
 */
import { describe, it, expect } from 'vitest';
import type { DesktopModelRow } from '../../src/vscode/desktopConnectPlan';
import { projectOwnedMetadata, readStarterRows } from '../../src/vscode/desktopModelMetadata';

/** A row the desktop would really send: this laptop's model, servable, with the
 *  context window and capabilities a current Forge desktop reports. */
const goodRow = {
  name: 'strata-iq3s',
  remote: true,
  context: 131072,
  capabilities: ['tool-call'],
  model: 'strata-iq3s-unsloth.Q4K',
};

describe('readStarterRows', () => {
  it('hands a trustworthy list through, row for row', () => {
    const parsed = readStarterRows([
      goodRow,
      { name: 'llama3', remote: false, reason: 'ollama_not_shared' },
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    // A refused model is a row Forge understood, so it travels: the refresh and
    // the check's own diagnostics both need to see it was refused, not missing.
    expect(parsed.rows).toEqual([
      {
        name: 'strata-iq3s',
        display_name: undefined,
        remote: true,
        reason: undefined,
        context: 131072,
        capabilities: ['tool-call'],
        model: 'strata-iq3s-unsloth.Q4K',
        token_count: undefined,
        reasoning_effort: undefined,
      },
      {
        name: 'llama3',
        display_name: undefined,
        remote: false,
        reason: 'ollama_not_shared',
        context: undefined,
        capabilities: undefined,
        model: undefined,
        token_count: undefined,
        reasoning_effort: undefined,
      },
    ]);
  });

  it('trims the name it reports, so identity matching cannot be fooled by spaces', () => {
    const parsed = readStarterRows([{ name: '  hy3  ', remote: true }]);
    if (!parsed.ok) throw new Error('expected the row to be accepted');
    expect(parsed.rows[0]!.name).toBe('hy3');
  });

  it('refuses a row with no remote flag, naming it', () => {
    // The exact hazard: the desktop DID report hy3, but in a shape that does not
    // say whether it serves it. Skipping the row would delete the laptop's entry.
    const parsed = readStarterRows([
      goodRow,
      { name: 'hy3', context: 131072, capabilities: ['tool-call'] },
    ]);
    if (parsed.ok) throw new Error('expected a refusal');
    expect(parsed.reason).toMatch(/"hy3" arrived without a true\/false "remote" flag/);
    expect(parsed.reason).toMatch(/the key is missing/);
  });

  it('refuses a remote flag that is not a boolean, and says what arrived', () => {
    const parsed = readStarterRows([{ name: 'hy3', remote: 'true' }]);
    if (parsed.ok) throw new Error('expected a refusal');
    expect(parsed.reason).toMatch(/it is string/);
  });

  it('refuses a row with no name, pointing at the row by number', () => {
    const parsed = readStarterRows([goodRow, { context: 8192, remote: true }]);
    if (parsed.ok) throw new Error('expected a refusal');
    expect(parsed.reason).toMatch(/row 2 has no model name/);
  });

  it('refuses a row that is not an object at all', () => {
    const reasons = [null, 'hy3', ['hy3']].map((junk) => {
      const parsed = readStarterRows([junk]);
      return parsed.ok ? `accepted: ${JSON.stringify(parsed.rows)}` : parsed.reason;
    });
    expect(reasons).toEqual([
      'row 1 is not a model entry',
      'row 1 is not a model entry',
      'row 1 is not a model entry',
    ]);
  });

  it('refuses the same identity listed twice, naming both rows', () => {
    const parsed = readStarterRows([
      goodRow,
      { name: 'hy3', remote: true },
      { name: 'hy3', remote: false, reason: 'not_local' },
    ]);
    if (parsed.ok) throw new Error('expected a refusal');
    expect(parsed.reason).toMatch(/"hy3" was listed twice \(rows 2 and 3\)/);
  });

  it('accepts an empty list, because "no models at all" is the plan that refuses', () => {
    // The division is deliberate: an empty answer is readable, it is just not
    // something a refresh may delete against, and `planRefresh` owns that
    // sentence. Pinning it here stops a future edit from refusing in two places.
    expect(readStarterRows([])).toEqual({ ok: true, rows: [] });
  });

  it('does NOT refuse a trusted row whose metadata is unusable', () => {
    // This is the case the two rules must not be collapsed into: the identity is
    // fine, so the refresh runs, and the bad value becomes a field delete.
    const parsed = readStarterRows([
      { name: 'strata-iq3s', remote: true, context: 'lots', capabilities: 'tool-call' },
    ]);
    expect(parsed.ok).toBe(true);
  });
});

describe('projectOwnedMetadata', () => {
  /** Every field the row cannot supply is a delete plus, where the owner has to
   *  know, a note. `num_ctx` is always said: the budget maths reads it. */
  it('names the fields a bare row cannot supply, and says why for the one that matters', () => {
    const projection = projectOwnedMetadata(
      { name: 'strata-iq3s', remote: true } as DesktopModelRow,
      'strata-iq3s',
    );
    expect(projection.missing).toEqual([
      'display_name',
      'num_ctx',
      'capabilities',
      'model',
      'token_count',
      'reasoning_effort',
    ]);
    expect(projection.set).toEqual({});
    expect(projection.notes.join(' ')).toMatch(
      /"strata-iq3s": the desktop reported no usable context, so num_ctx is not set\./,
    );
  });

  it('copies the six fields a current desktop reports, and nothing it did not', () => {
    const projection = projectOwnedMetadata(
      {
        name: 'strata-iq3s',
        remote: true,
        display_name: 'Strata IQ3',
        context: 131072,
        capabilities: ['tool-call', 'vision', 'audio'],
        model: 'strata-iq3s-unsloth.Q4K',
        token_count: 'count_tokens',
        reasoning_effort: 'high',
      },
      'strata-iq3s',
    );
    expect(projection.set).toEqual({
      display_name: 'Strata IQ3',
      num_ctx: 131072,
      // `audio` is a capability the config schema has never heard of: dropped, so
      // one new desktop build cannot make the whole write fail.
      capabilities: ['tool-call', 'vision'],
      model: 'strata-iq3s-unsloth.Q4K',
      token_count: 'count_tokens',
      reasoning_effort: 'high',
    });
    expect(projection.missing).toEqual([]);
    expect(projection.notes).toEqual([]);
  });

  it('deletes num_ctx rather than keeping it when the desktop stops reporting one', () => {
    const projection = projectOwnedMetadata(
      { name: 'strata-iq3s', remote: true, context: 'lots' },
      'strata-iq3s',
    );
    expect(projection.missing).toContain('num_ctx');
    expect(projection.set.num_ctx).toBeUndefined();
    expect(projection.notes.join(' ')).toMatch(/reported no usable context/);
  });
});
