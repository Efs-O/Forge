/**
 * The two acquisition paths that do not own a llama.cpp slot: an Ollama model
 * served by the local daemon, and a llama-server already running elsewhere that
 * this window can borrow.
 *
 * Split out of `BackendPool`, which keeps slot allocation and eviction —
 * neither of these consumes a port or competes for one.
 */

import type { BackendController } from './BackendController';
import { DirectBackend } from './DirectBackend';
import { probeHealthy } from './HealthCheck';
import type { ForgeConfig } from '../config/types';
import type { SharedRuntimeRegistry } from './SharedRuntimeRegistry';
import type { PoolSlot } from './poolSlots';
import { ExternalServerBusyError } from './ExternalModelServers';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';

const log = getLogger();

export interface SharedSlotRecord {
  backend: DirectBackend;
  key: string;
  leaseId: string;
}

export interface SharedRuntimeContext {
  config: ForgeConfig;
  registry: SharedRuntimeRegistry;
  key: string;
}

/** Reuses a healthy llama-server published by another window, under a lease. */
export async function borrowSharedRuntime(
  ctx: SharedRuntimeContext,
  modelName: string,
  onBorrowed: (record: SharedSlotRecord) => void,
): Promise<BackendController | undefined> {
  const record = ctx.registry.find(ctx.key);
  if (!record || !(await probeHealthy(record.endpoint))) return undefined;
  const leaseId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  if (!ctx.registry.acquireLeaseIfActive(ctx.key, leaseId, record)) return undefined;
  const port = Number(new URL(record.endpoint).port);
  if (!Number.isInteger(port) || port < 1) {
    ctx.registry.releaseLease(ctx.key, leaseId);
    return undefined;
  }
  const backend = new DirectBackend(ctx.config, port);
  try {
    await backend.hotSwap(modelName);
  } catch (error) {
    ctx.registry.releaseLease(ctx.key, leaseId);
    throw error;
  }
  onBorrowed({ backend, key: ctx.key, leaseId });
  log.info(`[BackendPool] borrowed shared runtime: ${modelName} at ${record.endpoint}`);
  return backend;
}

export interface OllamaSlotContext {
  config: ForgeConfig;
  slots: Map<string, DirectBackend>;
  starting: Map<string, Promise<BackendController>>;
}

export function acquireOllamaSlot(
  ctx: OllamaSlotContext,
  modelName: string,
): Promise<BackendController> {
  const inFlight = ctx.starting.get(modelName);
  if (inFlight) return inFlight;

  const existing = ctx.slots.get(modelName);

  const start = (async (): Promise<BackendController> => {
    // `isReady` can be stale: the daemon may have died since the last use.
    // Re-verify before trusting the cached slot; a dead endpoint falls
    // through to hotSwap, which re-ensures (and may auto-start) the daemon.
    if (existing?.isReady() && (await probeHealthy(existing.baseUrl()))) {
      return existing;
    }
    if (existing) {
      // Stale or never finished — re-hotSwap without recreating
      await existing.hotSwap(modelName);
      return existing;
    }
    // Port is irrelevant for Ollama: DirectBackend.hotSwap overrides currentBaseUrl
    // to model.endpoint, so the port value here is never used.
    const backend = new DirectBackend(ctx.config, 0);
    ctx.slots.set(modelName, backend);
    await backend.hotSwap(modelName);
    log.info(`[BackendPool] ollama slot ready: ${modelName}`);
    return backend;
  })();
  ctx.starting.set(modelName, start);
  return start.finally(() => ctx.starting.delete(modelName));
}

export interface StopAllContext {
  slots: Map<string, PoolSlot>;
  ollamaSlots: Map<string, DirectBackend>;
  sharedSlots: Map<string, SharedSlotRecord>;
  registry: SharedRuntimeRegistry;
  sharedRuntimeEnabled: boolean;
  runtimeKey: (modelName: string) => string | undefined;
  /**
   * Drops the slot AND returns its port to the free list. Deleting the map
   * entry directly here leaked a port per stop: `freePorts` is built once in
   * the BackendPool constructor, so four stops exhausted a four-slot pool and
   * only a window reload restored it.
   */
  freeSlot: (modelName: string, slot: PoolSlot) => void;
}

/**
 * Stops everything this window owns. A runtime another window still borrows is
 * deliberately left running — the last borrower's release tears it down.
 */
export async function stopAllSlots(ctx: StopAllContext): Promise<void> {
  for (const [model, shared] of ctx.sharedSlots) {
    // detach(), never stop(): the process belongs to another window. stop()
    // does refuse an adopted server, but only by throwing from deep inside
    // stopLlamaServer — so the safety here would rest entirely on a swallowed
    // exception, and it would also skip resetAttachmentState and leave the
    // backend half-torn-down. Make the borrower path explicit instead.
    try {
      await shared.backend.detach();
    } finally {
      ctx.registry.releaseLease(shared.key, shared.leaseId);
      ctx.sharedSlots.delete(model);
    }
  }
  const retained = (model: string): boolean => {
    const key = ctx.runtimeKey(model);
    return ctx.sharedRuntimeEnabled && key !== undefined && ctx.registry.hasBorrowers(key);
  };

  const slotStops = [...ctx.slots.entries()].map(async ([model, slot]) => {
    if (retained(model)) {
      log.info(`[BackendPool] retained shared runtime: ${model}`);
      return;
    }
    // A start that failed nobody awaited must not stop us tearing the slot down;
    // the error is reported here so it cannot vanish.
    if (slot.starting)
      await slot.starting.catch((error: unknown) =>
        log.warn(`[BackendPool] the abandoned start failed: ${describeError(error)}`),
      );
    await slot.backend.stop();
  });
  const ollamaStops = [...ctx.ollamaSlots.values()].map(async (backend) => {
    try {
      await backend.stop();
    } catch (err) {
      // The pool is gone either way, but a backend that will not stop leaves its
      // server and its port resident with nothing else to report it.
      log.warn(`[poolAcquisition] ollama backend stop failed: ${describeError(err)}`);
    }
  });
  try {
    await settleAll([...slotStops, ...ollamaStops]);
  } finally {
    // Even when one stop rejected: a slot whose backend is gone still has to
    // lose its port and its owner record, or the next start believes a runtime
    // nobody owns is still live.
    for (const [model, slot] of [...ctx.slots.entries()]) {
      if (retained(model)) continue;
      const key = ctx.runtimeKey(model);
      if (key !== undefined) ctx.registry.removeOwner(key);
      ctx.freeSlot(model, slot);
    }
    ctx.ollamaSlots.clear();
  }
  log.info('[BackendPool] all slots stopped');
}

/**
 * `freeVramForExternal` refused because a model it would have to free is in
 * use in this window. Typed rather than a plain `Error` so the model starter
 * can report WHICH model is busy (and answer 409) without matching message
 * text. Distinct from `ExternalServerBusyError` (ExternalModelServers.ts),
 * which is a remote server's own HTTP 409 answer to an unload POST.
 */
export class ExternalBusyError extends Error {
  constructor(
    message: string,
    /** The models that are loaded and in use, in the order they were found. */
    readonly busyModels: readonly string[],
  ) {
    super(message);
    this.name = 'ExternalBusyError';
  }
}

/**
 * Whether two managed servers want the SAME GPU, i.e. whether one has to be
 * unloaded before the other is used. `undefined` on either side means that engine
 * never said which cards it uses, so it is assumed to want them ALL — the behaviour
 * every config had before the `gpus` field existed, and the safe default: a missing
 * answer unloads, it never lets two servers share a card. Otherwise the two
 * overlap only when their device indexes share a value, which is what lets a
 * coder on the 3060 and production on the 5060s sit side by side.
 */
export function gpusOverlap(
  a: readonly number[] | undefined,
  b: readonly number[] | undefined,
): boolean {
  if (a === undefined || b === undefined) return true;
  return a.some((gpu) => b.includes(gpu));
}

/**
 * Free every local model AND every other managed external server whose GPUs
 * overlap this one, before a request to it (Strata), so no two of them share VRAM
 * — two Strata entries want the same cards, while an engine on its own card does
 * not. Refused, never forced, while a turn or delegation hold in this window is
 * using one; a server busy for another window answers the unload with 409, which
 * surfaces as ExternalServerBusyError. The caller passes only the overlapping
 * servers in `otherExternal` (see `BackendPoolExternal.prepareExternalForRequest`
 * and `gpusOverlap`). See ExternalModelServers.
 */
export async function freeVramForExternal(
  external: string,
  ctx: {
    local: string[];
    otherExternal: string[];
    busy(model: string): boolean;
    stopLocal(): Promise<void>;
    unloadExternal(model: string): Promise<void>;
  },
): Promise<void> {
  const busy = [...ctx.local, ...ctx.otherExternal].filter((model) => ctx.busy(model));
  if (busy.length) {
    throw new ExternalBusyError(
      `Cannot load "${external}" beside ${busy.join(', ')}: a turn is running on it. ` +
        'Wait for it to finish or stop it, then retry.',
      busy,
    );
  }
  for (const other of ctx.otherExternal) {
    try {
      await ctx.unloadExternal(other);
    } catch (error) {
      // The server itself answered the unload POST with 409 — a request is
      // running on it that this window cannot see. Same refusal, same shape:
      // carry the name so the caller does not have to read it out of the text.
      if (error instanceof ExternalServerBusyError)
        throw new ExternalBusyError(error.message, [other]);
      throw error;
    }
  }
  if (ctx.local.length) await ctx.stopLocal();
  const freed = [...ctx.local, ...ctx.otherExternal];
  if (freed.length) log.info(`[BackendPool] freed ${freed.join(', ')} for "${external}"`);
}

/** Wait for every task; throw once with every failure's message. */
export async function settleAll(tasks: Array<Promise<void> | undefined>): Promise<void> {
  const failures = (await Promise.allSettled(tasks))
    .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    .map((r) => (r.reason instanceof Error ? r.reason.message : String(r.reason)));
  if (failures.length) throw new Error(failures.join('\n'));
}
