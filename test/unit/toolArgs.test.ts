import { describe, expect, it } from 'vitest';
import {
  numberArg,
  optionalBooleanArg,
  optionalNumberArg,
  optionalStringArg,
  optionalStringArrayArg,
  stringArg,
  stringArrayArg,
} from '../../src/tools/toolArgs';

const TOOL = 'edit_file';

/** The refusal text a model acts on, pinned byte for byte: a reworded refusal is a behaviour change. */
function refusal(call: () => unknown): string {
  let message = '';
  try {
    call();
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  return message;
}

describe('stringArg', () => {
  it('returns a present string exactly as written, with no trimming', () => {
    expect(stringArg({ file_path: 'src/a.ts' }, 'file_path', TOOL)).toBe('src/a.ts');
    expect(stringArg({ file_path: '  padded  ' }, 'file_path', TOOL)).toBe('  padded  ');
    expect(stringArg({ file_path: '' }, 'file_path', TOOL)).toBe('');
  });

  it('refuses a missing required string with the required wording', () => {
    expect(refusal(() => stringArg({}, 'file_path', TOOL))).toBe(
      'edit_file: "file_path" is required and must be a string.',
    );
  });

  it('refuses a null required string with the same wording the missing key gets', () => {
    expect(refusal(() => stringArg({ file_path: null }, 'file_path', TOOL))).toBe(
      'edit_file: "file_path" is required and must be a string.',
    );
  });

  it('names the wrong type it found', () => {
    expect(refusal(() => stringArg({ file_path: 12 }, 'file_path', TOOL))).toBe(
      'edit_file: "file_path" must be a string, not number.',
    );
    expect(refusal(() => stringArg({ file_path: ['a'] }, 'file_path', TOOL))).toBe(
      'edit_file: "file_path" must be a string, not object.',
    );
  });
});

describe('optionalStringArg', () => {
  it('returns the string exactly as written', () => {
    expect(optionalStringArg({ cwd: 'N:/x' }, 'cwd', TOOL)).toBe('N:/x');
    expect(optionalStringArg({ cwd: '' }, 'cwd', TOOL)).toBe('');
  });

  it('reads a missing optional argument as undefined, exactly as the cast did', () => {
    expect(optionalStringArg({}, 'cwd', TOOL)).toBeUndefined();
    expect(optionalStringArg({ cwd: undefined }, 'cwd', TOOL)).toBeUndefined();
  });

  it('reads a null optional argument as undefined', () => {
    expect(optionalStringArg({ cwd: null }, 'cwd', TOOL)).toBeUndefined();
  });

  it('refuses a value that is present but not a string', () => {
    expect(refusal(() => optionalStringArg({ cwd: 3 }, 'cwd', TOOL))).toBe(
      'edit_file: "cwd" must be a string, not number.',
    );
  });
});

describe('numberArg', () => {
  it('returns a present number exactly as written', () => {
    expect(numberArg({ line: 0 }, 'line', TOOL)).toBe(0);
    expect(numberArg({ line: 12.5 }, 'line', TOOL)).toBe(12.5);
  });

  it('refuses a missing required number with the required wording', () => {
    expect(refusal(() => numberArg({}, 'line', TOOL))).toBe(
      'edit_file: "line" is required and must be a number.',
    );
    expect(refusal(() => numberArg({ line: null }, 'line', TOOL))).toBe(
      'edit_file: "line" is required and must be a number.',
    );
  });

  it('refuses a non-number without coercing it', () => {
    expect(refusal(() => numberArg({ line: '7' }, 'line', TOOL))).toBe(
      'edit_file: "line" must be a number.',
    );
  });

  it('refuses a non-finite number, which no JSON call can mean', () => {
    expect(refusal(() => numberArg({ line: Number.POSITIVE_INFINITY }, 'line', TOOL))).toBe(
      'edit_file: "line" must be a number.',
    );
  });
});

describe('optionalNumberArg', () => {
  it('returns the number exactly as written', () => {
    expect(optionalNumberArg({ wait_ms: 0 }, 'wait_ms', TOOL)).toBe(0);
  });

  it('reads a missing optional number as undefined, exactly as the cast did', () => {
    expect(optionalNumberArg({}, 'wait_ms', TOOL)).toBeUndefined();
    expect(optionalNumberArg({ wait_ms: null }, 'wait_ms', TOOL)).toBeUndefined();
  });

  it('refuses a value that is present but not a number', () => {
    expect(refusal(() => optionalNumberArg({ wait_ms: true }, 'wait_ms', TOOL))).toBe(
      'edit_file: "wait_ms" must be a number.',
    );
  });

  it('enforces the bounds a caller passes, in the wording mediaArgs already uses', () => {
    expect(optionalNumberArg({ n: 5 }, 'n', TOOL, { min: 1, max: 10 })).toBe(5);
    expect(refusal(() => optionalNumberArg({ n: 0 }, 'n', TOOL, { min: 1 }))).toBe(
      'edit_file: "n" must be at least 1.',
    );
    expect(refusal(() => optionalNumberArg({ n: 11 }, 'n', TOOL, { max: 10 }))).toBe(
      'edit_file: "n" must be at most 10.',
    );
    expect(refusal(() => optionalNumberArg({ n: 1.5 }, 'n', TOOL, { integer: true }))).toBe(
      'edit_file: "n" must be a whole number.',
    );
  });
});

describe('optionalBooleanArg', () => {
  it('returns the boolean as written, including false', () => {
    expect(optionalBooleanArg({ background: false }, 'background', TOOL)).toBe(false);
    expect(optionalBooleanArg({ background: true }, 'background', TOOL)).toBe(true);
  });

  it('reads a missing optional boolean as undefined, exactly as the cast did', () => {
    expect(optionalBooleanArg({}, 'background', TOOL)).toBeUndefined();
    expect(optionalBooleanArg({ background: null }, 'background', TOOL)).toBeUndefined();
  });

  it('refuses a value that is present but not a boolean', () => {
    expect(refusal(() => optionalBooleanArg({ background: 'true' }, 'background', TOOL))).toBe(
      'edit_file: "background" must be true or false.',
    );
  });
});

describe('stringArrayArg', () => {
  it('returns a present array as written', () => {
    expect(stringArrayArg({ paths: ['a.ts', 'b.ts'] }, 'paths', TOOL)).toEqual([
      'a.ts',
      'b.ts',
    ]);
    expect(stringArrayArg({ paths: [] }, 'paths', TOOL)).toEqual([]);
  });

  it('refuses a missing required array with the required wording', () => {
    expect(refusal(() => stringArrayArg({}, 'paths', TOOL))).toBe(
      'edit_file: "paths" is required and must be an array of strings.',
    );
    expect(refusal(() => stringArrayArg({ paths: null }, 'paths', TOOL))).toBe(
      'edit_file: "paths" is required and must be an array of strings.',
    );
  });

  it('refuses a value that is not an array', () => {
    expect(refusal(() => stringArrayArg({ paths: 'a.ts' }, 'paths', TOOL))).toBe(
      'edit_file: "paths" must be an array of strings, not string.',
    );
    expect(refusal(() => stringArrayArg({ paths: {} }, 'paths', TOOL))).toBe(
      'edit_file: "paths" must be an array of strings, not object.',
    );
  });

  it('does not reject an element of the wrong kind: the registry lets one through, so a working call keeps working', () => {
    expect(stringArrayArg({ paths: ['a.ts', 5] }, 'paths', TOOL)).toEqual(['a.ts', 5]);
  });
});

describe('optionalStringArrayArg', () => {
  it('returns the array as written', () => {
    expect(optionalStringArrayArg({ paths: ['a.ts'] }, 'paths', TOOL)).toEqual(['a.ts']);
  });

  it('reads a missing optional array as undefined, exactly as the cast did', () => {
    expect(optionalStringArrayArg({}, 'paths', TOOL)).toBeUndefined();
    expect(optionalStringArrayArg({ paths: null }, 'paths', TOOL)).toBeUndefined();
  });

  it('refuses a value that is present but not an array', () => {
    expect(refusal(() => optionalStringArrayArg({ paths: 1 }, 'paths', TOOL))).toBe(
      'edit_file: "paths" must be an array of strings, not number.',
    );
  });
});
