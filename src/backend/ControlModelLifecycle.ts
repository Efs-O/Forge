/**
 * Loading, capacity, and teardown for control-server models.
 *
 * Split out of `ControlServer`, which keeps the HTTP surface. The rules here
 * are about VRAM rather than requests: what may be evicted, how long a freshly
 * acquired model is protected, and when a load is refused outright.
 */

import type { IBackendPool } from './BackendPool';
import type { ForgeConfig } from '../config/types';
import { isCloudProvider, getCloudProviderLabel } from '../llm/CloudProviders';
import { mergeGroupsIntoModel } from '../config/ConfigResolver';
import { delay, toOpenAiBase, errText } from './controlHttp';
import { isManagedExternalModel, ExternalServerBusyError } from './ExternalModelServers';
import { ExternalBusyError } from './poolAcquisition';
import { getLogger } from '../util/logger';
import type { EnsureResult } from './ControlServer';

const log = getLogger();

/** The mutable state the lifecycle operations share with the server. */
export interface ModelLifecycleContext {
  config: ForgeConfig;
  pool: IBackendPool;
  /** model → number of outstanding /ensure holds. */
  holds: Map<string, number>;
  /** Models currently being loaded, for the /models catalog. */
  loadingModels: Set<string>;
  lastAcquiredAt: Map<string, number>;
  probe: (baseUrl: string) => Promise<boolean>;
  /** Whether ANY HTTP answer arrives — unlike `probe` (`probeHealthy`, true only on
   *  a 2xx), a server answering 404 is up. Telling "stopped" from "up but serving
   *  something else" is what the /unload stop verdict rests on. */
  probeReachable: (baseUrl: string) => Promise<boolean>;
  readinessTimeoutMs: number;
  readinessIntervalMs: number;
  evictionGraceMs: number;
  /** Resolves an alias/@profile/fuzzy id to a base model name. */
  resolveBase: (requested: string) => { name: string } | EnsureResult;
  /**
   * Runs a load or unload on the control server's own promise chain, so
   * capacity and eviction decisions stay atomic across EVERY caller of these
   * maps — including the model starter (:8798), which shares them but has its
   * own listener. Anything that can evict a model or add a hold must run
   * inside it; two unsynchronized /ensure calls would both `makeRoom` and both
   * spawn.
   */
  serialize<T>(fn: () => Promise<T>): Promise<T>;
}

/** The config entry with its group's settings merged in: a provider is often only on the group. */
function knownModel(config: ForgeConfig, name: string): ForgeConfig['models'][number] | undefined {
  const entry = config.models.find((m) => m.name === name);
  return entry ? mergeGroupsIntoModel(config, entry) : undefined;
}

export async function ensureModelLoaded(
  ctx: ModelLifecycleContext,
  requested: string,
): Promise<EnsureResult> {
  // Profiles never change which GGUF is loaded — resolve to the base model
  // for all loading/capacity bookkeeping (F6). Fuzzy/short names resolve here too.
  const resolved = ctx.resolveBase(requested);
  if (!('name' in resolved)) return resolved;
  const model = resolved.name;
  const known = knownModel(ctx.config, model);
  if (!known) {
    return { status: 404, body: { error: `unknown model "${requested}" — not in config` } };
  }
  // A managed engine (Strata): `openai-compatible` with `unload_path`. It has no
  // llama.cpp slot to fill, but the pool can start the entry's own
  // `start_command` and wait for its port — the path the laptop starter already
  // takes (`ModelStarterEnsure.ensureForRemote`). Answering 422 for EVERY
  // openai-compatible model is what left a bench unable to put the chat model
  // back: the launcher was down and nothing here could bring it up.
  if (isManagedExternalModel(known)) {
    return ensureManagedExternalLoaded(ctx, model, known.endpoint);
  }
  // Cloud-provider models have no local backend to load. Reject with the
  // reason BEFORE the capacity guard, so a bad dispatch can never evict a
  // loaded local model as collateral.
  if (isCloudProvider(known.provider)) {
    return {
      status: 422,
      body: {
        error:
          `"${model}" is a ${getCloudProviderLabel(known.provider)} cloud-provider model — ` +
          `the control server cannot serve it. Its API key lives in VS Code SecretStorage, so it is ` +
          `only callable from inside the Forge extension (sidebar). External callers must use the ` +
          `provider's API directly. GET /models marks such entries "servable": false.`,
      },
    };
  }
  // CLI agents (Claude Code, Codex) have no server to spawn either. Without
  // this they fell through to the llama.cpp loader and blamed a missing
  // `llama_server.binary`, which is not what a `provider: cli` entry needs.
  if (known.provider === 'cli') {
    return {
      status: 422,
      body: {
        error:
          `"${model}" is a CLI agent (provider: cli). It runs only inside a Forge chat, so the ` +
          `control server cannot load or serve it; GET /models marks it "servable": false.`,
      },
    };
  }
  const isOllama = known.provider === 'ollama';

  // Capacity guard applies only to port-consuming (llama.cpp) models. Ollama is
  // daemon-backed and unbounded, so it never needs a slot freed.
  if (!isOllama) {
    const guard = await makeRoom(ctx, model);
    if (guard) return guard;
  }

  ctx.loadingModels.add(model);
  try {
    const backend = await ctx.pool.acquire(model);
    // Readiness gate: the process can be spawned but not yet accepting HTTP
    // (a cold 26B takes ~30 s). Returning a baseUrl before the backend serves
    // is what lets a consumer's immediate POST hit ECONNRESET. llama.cpp only —
    // Ollama is daemon-backed and already serving when acquire resolves.
    if (!isOllama && !(await waitReady(ctx, backend.baseUrl()))) {
      return {
        status: 502,
        body: {
          error: `"${model}" loaded but not ready: no HTTP response within ${ctx.readinessTimeoutMs}ms`,
        },
      };
    }
    ctx.holds.set(model, (ctx.holds.get(model) ?? 0) + 1);
    ctx.lastAcquiredAt.set(model, Date.now());
    return {
      status: 200,
      body: {
        baseUrl: toOpenAiBase(backend.baseUrl()),
        model: backend.loadedModel() ?? model,
        backend: isOllama ? 'ollama' : 'llama.cpp',
      },
    };
  } catch (err) {
    return { status: 502, body: { error: `failed to load "${model}": ${errText(err)}` } };
  } finally {
    ctx.loadingModels.delete(model);
  }
}

/**
 * Start a managed engine (Strata) and hand back its endpoint. `prepareExternal`
 * frees what shares the engine's GPUs and waits for the port itself, so there is
 * no `waitReady` here and no `makeRoom` call: capacity for a managed engine is
 * the pool's decision, not this route's.
 */
async function ensureManagedExternalLoaded(
  ctx: ModelLifecycleContext,
  model: string,
  endpoint: string | undefined,
): Promise<EnsureResult> {
  // `prepareExternal` is optional on `IBackendPool`, so a pool that cannot start
  // external engines must say so rather than fall through to the llama.cpp
  // loader and blame a missing `llama_server.binary`.
  if (!ctx.pool.prepareExternal) {
    return {
      status: 422,
      body: {
        error: `"${model}" is a managed engine, but this pool cannot start external engines`,
      },
    };
  }
  if (!endpoint) {
    // `schema.ts` requires `endpoint` for `openai-compatible` (directly or via a
    // group), so this only guards a hand-built config.
    return { status: 422, body: { error: `"${model}" is a managed engine with no endpoint` } };
  }
  ctx.loadingModels.add(model);
  try {
    await ctx.pool.prepareExternal(model);
    ctx.holds.set(model, (ctx.holds.get(model) ?? 0) + 1);
    ctx.lastAcquiredAt.set(model, Date.now());
    return {
      status: 200,
      body: { baseUrl: toOpenAiBase(endpoint), model, backend: 'managed-external' },
    };
  } catch (err) {
    // A server that answered 409 to the unload POST, or a model a turn is
    // holding while we tried to free it: both are "someone else is using it".
    if (err instanceof ExternalServerBusyError || err instanceof ExternalBusyError) {
      return { status: 409, body: { error: errText(err) } };
    }
    return { status: 502, body: { error: `failed to start "${model}": ${errText(err)}` } };
  } finally {
    ctx.loadingModels.delete(model);
  }
}

/** Poll the backend until it answers an HTTP request or the timeout elapses. */
async function waitReady(ctx: ModelLifecycleContext, baseUrl: string): Promise<boolean> {
  const deadline = Date.now() + ctx.readinessTimeoutMs;
  for (;;) {
    if (await ctx.probe(baseUrl)) return true;
    if (Date.now() >= deadline) return false;
    await delay(ctx.readinessIntervalMs);
  }
}

/** Free idle models before spawn; evict only unheld, nonbusy models outside the grace window. */
async function makeRoom(ctx: ModelLifecycleContext, model: string): Promise<EnsureResult | null> {
  const loaded = ctx.pool.loadedModelNames();
  if (loaded.includes(model)) return null;

  const now = Date.now();
  const idle = loaded.filter(
    (m) =>
      (ctx.holds.get(m) ?? 0) === 0 &&
      !ctx.pool.isBusy(m) &&
      now - (ctx.lastAcquiredAt.get(m) ?? 0) >= ctx.evictionGraceMs,
  );
  for (const victim of idle) {
    ctx.lastAcquiredAt.delete(victim);
    // Await each release: it frees the slot/port only after backend.stop()
    // resolves. Fire-and-forget here let the subsequent acquire race it —
    // claimPort would LRU-evict the same slot and reuse its port, then the
    // in-flight release pushed that port back while the new slot occupied it.
    await ctx.pool.release(victim);
    log.info(`[ControlServer] released idle "${victim}" to make room for "${model}"`);
  }

  const remaining = loaded.length - idle.length;
  const capacity = ctx.config.max_simultaneous_models ?? 1;
  if (remaining >= capacity) {
    return {
      status: 409,
      body: {
        error:
          `busy: ${remaining} model(s) loaded and all in use or recently active; cannot load "${model}". ` +
          'Release a worker or raise max_simultaneous_models (needs the VRAM).',
      },
    };
  }
  return null;
}

/** Release a hold on an already-resolved base model name. Fuzzy/alias/@profile
 *  resolution happens once in `resolveBase` at the route boundary — this
 *  never re-resolves, so it stays pure bookkeeping. */
export function releaseHold(ctx: ModelLifecycleContext, model: string): boolean {
  const current = ctx.holds.get(model) ?? 0;
  if (current <= 0) return false;
  const next = current - 1;
  if (next === 0) ctx.holds.delete(model);
  else ctx.holds.set(model, next);
  return true;
}

/** `POST /unload` body. `stopped` and `reason` appear only when `stop` was asked
 *  for; `reason` is absent when the stop succeeded. */
interface UnloadBody {
  unloaded: boolean;
  stopped?: boolean;
  reason?: string;
}

/** What `POST /unload` answers: either a refusal shaped like every other route's
 *  `EnsureResult`, or the teardown body. */
export type UnloadModelResult = EnsureResult | { status: number; body: UnloadBody };

function validateUnloadRequest(
  ctx: ModelLifecycleContext,
  requested: string,
  stop: unknown,
):
  | {
      ok: true;
      model: string;
      known: NonNullable<ReturnType<typeof knownModel>>;
      stopRequested: boolean;
    }
  | { ok: false; result: UnloadModelResult } {
  // `stop` arrives as JSON, so it is validated where the shared teardown lives —
  // both `POST /unload` (:8799) and the starter's own unload pass it through.
  if (stop !== undefined && typeof stop !== 'boolean') {
    return { ok: false, result: { status: 400, body: { error: 'stop must be a boolean' } } };
  }
  const stopRequested = stop === true;
  const resolved = ctx.resolveBase(requested);
  if (!('name' in resolved)) return { ok: false, result: resolved };
  const model = resolved.name;
  const known = knownModel(ctx.config, model);
  if (!known) {
    return {
      ok: false,
      result: { status: 404, body: { error: `unknown model "${requested}" — not in config` } },
    };
  }
  if (stopRequested && !isManagedExternalModel(known)) {
    return {
      ok: false,
      result: {
        status: 400,
        body: {
          error: `"${model}" is not a managed engine; stop applies only to engines Forge starts`,
        },
      },
    };
  }
  // unload_path: a local server Forge does not spawn but can unload (Strata).
  if (isCloudProvider(known.provider) && !known.unload_path) {
    return {
      ok: false,
      result: {
        status: 422,
        body: { error: `"${model}" is a cloud-provider model — nothing local to unload` },
      },
    };
  }
  // A sidebar turn, delegation hold or remote lease is using it: releasing would
  // stop work in flight, and no `/release` clears that — the turn has to end.
  if (ctx.pool.isBusy(model)) {
    return {
      ok: false,
      result: {
        status: 409,
        body: {
          error: `"${model}" is in use by a chat turn — wait for it to end`,
          retryable: true,
        },
      },
    };
  }
  if ((ctx.holds.get(model) ?? 0) > 0) {
    return {
      ok: false,
      result: {
        status: 409,
        body: {
          error: `"${model}" has active holds — POST /release them first`,
          // A hold is somebody's explicit claim: it does not clear on its own, so
          // waiting it out only burns the caller's time (BL-093 review).
          retryable: false,
        },
      },
    };
  }
  return { ok: true, model, known, stopRequested };
}

/** Eager teardown (POST /unload): refuses while holds exist; otherwise stops
 *  the backend and frees its VRAM/slot. `release` stays pure bookkeeping.
 *
 *  `stop: true` (managed engines only) also asks for the engine's own process to
 *  go: `release(model, true)` runs `unloadAndStop`, which POSTs `unload_path` and
 *  then `stop_command`, waiting for the port. The answer names which case
 *  happened, because `stopAfterUnload` (`ExternalModelServers.ts:309`) returns
 *  silently when there is no `stop_command` or the port was already closed. */
export async function unloadModel(
  ctx: ModelLifecycleContext,
  requested: string,
  stop: unknown = false,
): Promise<UnloadModelResult> {
  const checked = validateUnloadRequest(ctx, requested, stop);
  if (!checked.ok) return checked.result;
  const { model, known, stopRequested } = checked;
  const wasLoaded = ctx.pool.isLoaded(model);
  const willStop = stopRequested && !!known.stop_command?.length;
  // Read BEFORE the release: `stopAfterUnload` skips the stop when nothing is
  // listening, and "already down" is the answer the caller needs.
  const wasUp = willStop && known.endpoint ? await ctx.probeReachable(known.endpoint) : false;
  ctx.lastAcquiredAt.delete(model);
  try {
    await ctx.pool.release(model, stopRequested);
  } catch (err) {
    // A server that answered 409 to the unload POST, or a model a turn took
    // while we were looking, are refusals to explain — not a crash to 500.
    // Both clear by themselves, so the caller may wait them out (BL-093).
    if (err instanceof ExternalServerBusyError || err instanceof ExternalBusyError) {
      return { status: 409, body: { error: errText(err), retryable: true } };
    }
    if (ctx.pool.isBusy(model)) {
      return { status: 409, body: { error: errText(err), retryable: true } };
    }
    return { status: 500, body: { error: errText(err) } };
  }
  if (wasLoaded) log.info(`[ControlServer] unloaded "${model}"`);
  if (!stopRequested) return { status: 200, body: { unloaded: wasLoaded } };
  if (!willStop) {
    return {
      status: 200,
      body: { unloaded: wasLoaded, stopped: false, reason: 'no stop_command' },
    };
  }
  if (!wasUp) {
    return { status: 200, body: { unloaded: wasLoaded, stopped: false, reason: 'already down' } };
  }
  // `stopServerAndAwaitPort` already waited for the port to close, so ONE probe
  // here is the verdict rather than a poll.
  if (known.endpoint && (await ctx.probeReachable(known.endpoint))) {
    return {
      status: 200,
      body: { unloaded: wasLoaded, stopped: false, reason: 'still answering after stop_command' },
    };
  }
  return { status: 200, body: { unloaded: wasLoaded, stopped: true } };
}
