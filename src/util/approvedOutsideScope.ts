import { AsyncLocalStorage } from 'node:async_hooks';

const approvedOutsideStorage = new AsyncLocalStorage<readonly string[]>();

/** Run an approved tool call with the outside-workspace paths that the owner or
 *  a chat/policy rule just allowed for this dispatch. */
export function runWithApprovedOutsidePaths<T>(
  paths: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  if (paths.length === 0) return fn();
  return approvedOutsideStorage.run(paths, fn);
}

/** Outside-workspace paths explicitly approved for the active tool call. */
export function currentApprovedOutsidePaths(): readonly string[] {
  return approvedOutsideStorage.getStore() ?? [];
}
