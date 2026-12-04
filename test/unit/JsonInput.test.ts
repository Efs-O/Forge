import { describe, expect, it } from 'vitest';
import { parseJsonValue } from '../../src/tools/jsonInput';

describe('parseJsonValue', () => {
  it('returns a JSON object as unknown without changing its values', () => {
    expect(parseJsonValue('{"a":1}')).toEqual({ a: 1 });
  });

  it('returns a JSON array with mixed values unchanged', () => {
    expect(parseJsonValue('[1,"x",null]')).toEqual([1, 'x', null]);
  });

  it('throws a SyntaxError on malformed text instead of swallowing it', () => {
    expect(() => parseJsonValue('{bad')).toThrow(SyntaxError);
  });
});
