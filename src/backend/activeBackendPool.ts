/**
 * Expose the window's backend pool to tools without threading it through every
 * option list. Unregistered means the check is unavailable, never that it passed.
 */
import type { IBackendPool } from './poolTypes';

let active: IBackendPool | undefined;

/** Register this window's pool and hand back the disposer the wiring pushes into
 *  `context.subscriptions`. A second, different pool is a wiring bug and throws,
 *  like `registerBridgeSurface`; re-registering the same instance is a no-op. */
export function registerActiveBackendPool(pool: IBackendPool): { dispose(): void } {
  if (active && active !== pool) throw new Error('This window already has an active backend pool.');
  active = pool;
  return {
    dispose: () => {
      if (active === pool) active = undefined;
    },
  };
}

/** This window's pool, or `undefined` where nothing registered one. */
export function activeBackendPool(): IBackendPool | undefined {
  return active;
}
