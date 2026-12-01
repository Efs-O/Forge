/**
 * The window's backend pool, reachable from the tool layer without threading it
 * through every tool's options (`AGENT_HANDOFF_SIMPLIFY_PLAN.md` C1).
 *
 * `message_chat action:new` on a second local model has to answer the same
 * `max_simultaneous_models` question delegation answers, and that answer lives
 * in `BackendPool.canDelegate`. The pool is built once per window in
 * `vscode/toolActivationSetup.ts`, which is not the seam that builds the tools,
 * and `registerAllTools.ts` already carries a long positional parameter list —
 * so this is the same "one window-wide object, reached from a tool" problem
 * `agentMesh/bridge/agentBridgeRegistry.ts` solved with a registered accessor, and it
 * follows that pattern rather than inventing a second shape.
 *
 * Unregistered means no pool — the benchmark host, the audit registry, a unit
 * test — and every reader treats that as "this check cannot be made", never as
 * "the check passed".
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
