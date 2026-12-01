import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getLogger } from '../../src/util/logger';
import { logDetachedRejection } from '../../src/util/detachedPromise';

/**
 * `logDetachedRejection` is the fire-and-forget wrapper the sidebar persist and
 * cancel callbacks use. Its whole job is to make a rejection visible instead of
 * swallowing it, so the three cases that matter are: it logs a rejection, it
 * stays silent on a resolved promise, and it ignores a `void` result.
 */
describe('logDetachedRejection', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(getLogger(), 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Flush the microtask queue so the rejection handler attached inside the
  // helper has run before the assertions.
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  it('logs the rejection and does not leave it unhandled', async () => {
    logDetachedRejection(Promise.reject(new Error('disk write failed')), 'save chat state');
    await settle();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const message = String(errorSpy.mock.calls[0]?.[0]);
    expect(message).toContain('save chat state failed');
    expect(message).toContain('disk write failed');
  });

  it('logs nothing when the promise resolves', async () => {
    logDetachedRejection(Promise.resolve(true), 'save chat state');
    await settle();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('ignores a void result without logging or throwing', async () => {
    logDetachedRejection(undefined, 'save chat state');
    logDetachedRejection(void 0, 'save chat state');
    await settle();
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
