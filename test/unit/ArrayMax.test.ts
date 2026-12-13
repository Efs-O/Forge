import { describe, expect, it } from 'vitest';
import { arrayMax } from '../../src/util/arrayMax';

describe('arrayMax (L1/L2 spread hardening)', () => {
  it('matches Math.max for ordinary lists', () => {
    expect(arrayMax([3, 1, 2])).toBe(3);
    expect(arrayMax([-5, -2])).toBe(-2);
    expect(arrayMax([7])).toBe(7);
  });

  it('gives -Infinity for an empty list, exactly like Math.max() with no arguments', () => {
    expect(arrayMax([])).toBe(Number.NEGATIVE_INFINITY);
    expect(arrayMax([])).toBe(Math.max());
  });

  it('does not throw past the spread limit', () => {
    // Math.max(...arr) throws Maximum call stack size exceeded between 100k
    // and 125k elements on this Node; the loop replacement removes the class.
    const values = Array.from({ length: 130_000 }, (_, i) => i);
    expect(arrayMax(values)).toBe(129_999);
  });
});
