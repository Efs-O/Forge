import { describe, expect, it } from 'vitest';
import { recoverFoldedParameters } from '../../src/tools/toolArgumentMarkup';

// Assembled from parts so this file's own text never reads as tool-call markup.
const CLOSE = '<' + '/parameter>';
const OPEN = '<' + 'parameter=';
const OPEN_SP = '<' + 'parameter ';

/** The `read_file` subset the session call carried. */
const READ_FILE = {
  file_path: { type: 'string' },
  offset: { type: 'integer' },
  limit: { type: 'integer' },
};

/**
 * Session 22f64367 (2026-11-25): the model wrote a parameter tag with a space
 * instead of `=`, and the engine's parser folded the whole block into the path
 * value it was still reading. `read_file` then failed with ENOENT on
 * `docs/CODING_TIPS.md\n</parameter>…`. The block names a declared argument that
 * is not in the call, so the split is not a guess.
 */
describe('recoverFoldedParameters', () => {
  it('splits the row-137 arguments back into the call they meant', () => {
    const present: Record<string, unknown> = {
      file_path: `docs/CODING_TIPS.md\n${CLOSE}\n${OPEN_SP}offset>\n7`,
      limit: 13,
    };
    recoverFoldedParameters(READ_FILE, present);
    expect(present).toEqual({
      file_path: 'docs/CODING_TIPS.md',
      offset: 7,
      limit: 13,
    });
  });

  it('splits the `=` form too, dropping the block’s own closing tag', () => {
    const present: Record<string, unknown> = {
      file_path: `docs/CODING_TIPS.md\n${CLOSE}\n${OPEN}offset>\n7\n${CLOSE}`,
      limit: 13,
    };
    recoverFoldedParameters(READ_FILE, present);
    expect(present).toEqual({
      file_path: 'docs/CODING_TIPS.md',
      offset: 7,
      limit: 13,
    });
  });

  it('recovers several folded blocks in one value', () => {
    const present: Record<string, unknown> = {
      file_path: `a.md\n${CLOSE}\n${OPEN}offset>\n7\n${CLOSE}\n${OPEN_SP}limit>\n13`,
    };
    recoverFoldedParameters(READ_FILE, present);
    expect(present).toEqual({ file_path: 'a.md', offset: 7, limit: 13 });
  });

  it('reads the recovered text as the type the schema declares', () => {
    const present: Record<string, unknown> = {
      name: `list\n${CLOSE}\n${OPEN_SP}count>\n-12\n${CLOSE}\n${OPEN}flag>\nfalse`,
    };
    recoverFoldedParameters(
      { name: { type: 'string' }, count: { type: 'integer' }, flag: { type: 'boolean' } },
      present,
    );
    expect(present).toEqual({ name: 'list', count: -12, flag: false });
  });

  it('parses a recovered array or object through the JSON text reader', () => {
    const present: Record<string, unknown> = {
      path: `a.md\n${CLOSE}\n${OPEN}edits>\n[{"old_string": "a", "new_string": "b"}]`,
    };
    recoverFoldedParameters({ path: { type: 'string' }, edits: { type: 'array' } }, present);
    expect(present).toEqual({ path: 'a.md', edits: [{ old_string: 'a', new_string: 'b' }] });
  });

  it('changes nothing when the folded tag names an argument the tool does not declare', () => {
    const folded = `a.md\n${CLOSE}\n${OPEN_SP}nosuch>\nx`;
    const present: Record<string, unknown> = { file_path: folded };
    recoverFoldedParameters(READ_FILE, present);
    expect(present).toEqual({ file_path: folded });
  });

  it('changes nothing when the folded tag names an argument already in the call', () => {
    const folded = `a.md\n${CLOSE}\n${OPEN}offset>\n7`;
    const present: Record<string, unknown> = { file_path: folded, offset: 3 };
    recoverFoldedParameters(READ_FILE, present);
    expect(present).toEqual({ file_path: folded, offset: 3 });
  });

  it('changes nothing when the folded tag names the value it sits in', () => {
    const folded = `a.md\n${CLOSE}\n${OPEN}file_path>\nb.md`;
    const present: Record<string, unknown> = { file_path: folded };
    recoverFoldedParameters(READ_FILE, present);
    expect(present).toEqual({ file_path: folded });
  });

  it('changes nothing when the recovered text does not fit the declared type', () => {
    const folded = `a.md\n${CLOSE}\n${OPEN}offset>\nmaybe`;
    const present: Record<string, unknown> = { file_path: folded };
    recoverFoldedParameters(READ_FILE, present);
    expect(present).toEqual({ file_path: folded });
  });

  it('changes nothing when a later block is unreadable, so no part of the call moves', () => {
    const folded = `a.md\n${CLOSE}\n${OPEN}offset>\n7\n${CLOSE}\n${OPEN}limit>\nseven`;
    const present: Record<string, unknown> = { file_path: folded };
    recoverFoldedParameters(READ_FILE, present);
    expect(present).toEqual({ file_path: folded });
  });

  it('leaves a value with no folded block alone', () => {
    const present: Record<string, unknown> = { file_path: 'a.md', offset: 4 };
    recoverFoldedParameters(READ_FILE, present);
    expect(present).toEqual({ file_path: 'a.md', offset: 4 });
  });
});
