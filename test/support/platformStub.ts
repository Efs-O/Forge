/**
 * One owner for the `process.platform` stub: a test that needs a fixed
 * platform wraps its body in `withPlatform`, or pins it for a whole file or
 * describe with `stubPlatform` in a `beforeEach` and runs the returned
 * restore function in the `afterEach`.
 */

/** Runs `body` with `process.platform` forced to `value`, then restores the original. */
export async function withPlatform(value: string, body: () => Promise<void>): Promise<void> {
  const restore = stubPlatform(value);
  try {
    await body();
  } finally {
    restore();
  }
}

/** Forces `process.platform` to `value` and returns the function that restores
 *  the original descriptor; the beforeEach/afterEach form of the same stub. */
export function stubPlatform(value: string): () => void {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  if (!original?.configurable) throw new Error('process.platform cannot be stubbed');
  Object.defineProperty(process, 'platform', { ...original, value });
  return () => Object.defineProperty(process, 'platform', original);
}
