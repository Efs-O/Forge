/**
 * One owner for the `process.platform` stub: a test that needs a fixed
 * platform wraps its body in `withPlatform`, which forces the value and
 * restores the original descriptor in `finally`.
 */

/** Runs `body` with `process.platform` forced to `value`, then restores the original. */
export async function withPlatform(value: string, body: () => Promise<void>): Promise<void> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  if (!original?.configurable) throw new Error('process.platform cannot be stubbed');
  try {
    Object.defineProperty(process, 'platform', { ...original, value });
    await body();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}
