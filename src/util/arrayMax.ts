/**
 * `Math.max` over an array without the spread's call-stack limit — measured on
 * this Node: `Math.max(...arr)` throws `Maximum call stack size exceeded`
 * between 100k and 125k elements (L1/L2 hardening, CONFIRMED_AUDIT_FIXES_PLAN).
 * An empty list gives `-Infinity`, exactly like `Math.max()` with no arguments,
 * so callers that guard emptiness keep their existing semantics unchanged.
 */
export function arrayMax(values: readonly number[]): number {
  let max = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (value > max) max = value;
  }
  return max;
}
