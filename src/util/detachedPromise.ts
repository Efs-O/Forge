import { getLogger } from './logger';

const log = getLogger();

/**
 * Run a promise the caller deliberately does not await — a background session
 * save, a cancel notification — but never let its rejection disappear: report
 * it through the logger. Accepts the `void | Promise<...>` union these
 * callbacks are typed with, so a `void` result is simply ignored.
 *
 * Chosen over a bare `void promise` because that swallows the rejection. The
 * persist path already logs its common failure inside `persistMemento`, but a
 * throw in its post-commit prune would otherwise vanish (CLAUDE.md § "No
 * Fallbacks Unless Requested": no silent error swallowing).
 */
export function logDetachedRejection(promise: void | Promise<unknown>, label: string): void {
  if (promise && typeof (promise as Promise<unknown>).then === 'function') {
    void (promise as Promise<unknown>).then(undefined, (error: unknown) => {
      log.error(
        `[detached] ${label} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }
}
