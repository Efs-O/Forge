/**
 * The contract consumers depend on. Kept apart from `BackendPool`'s
 * implementation so the sidebar, control server and tests can import the
 * interface without pulling in the pool's internals.
 */

import type { BackendController } from './BackendController';
import type { ForgeConfig } from '../config/types';
import type { DelegationCheck, DelegationHold } from './DelegationGate';
import type { BackendProcess } from '../system/SystemReport';
import type { ExternalTurnLease, ExternalTurnWait } from './SharedRuntimeRegistry';

export interface IBackendPool {
  acquire(modelName: string): Promise<BackendController>;
  /** Free VRAM for a managed external server (Strata) and start it if it is down. */
  prepareExternal?(modelName: string): Promise<void>;
  /** Acquire a backend for an active turn and pin its slot until release. */
  acquireForTurn?(modelName: string, options?: { signal?: AbortSignal }): Promise<BackendTurnLease>;
  /** Hold a managed external server across a full sidebar turn in every window. */
  acquireExternalTurnHold?(
    modelName: string,
    conversationId: string,
    title: string,
    wait?: ExternalTurnWait,
  ): Promise<ExternalTurnLease>;
  /** Read-only capacity query: would delegating from `primaryModel` to
   *  `targetModel` be possible without evicting any loaded backend? Never
   *  mutates pool state and never triggers the LRU eviction in acquire(). */
  canDelegate(primaryModel: string, targetModel: string): DelegationCheck;
  /** Atomic non-evicting target acquire. Pins primary and target until release —
   *  closes the canDelegate→acquire TOCTOU race. Release exactly once on
   *  success, cancellation, and failure paths (extra calls are no-ops). */
  acquireForDelegation(primaryModel: string, targetModel: string): Promise<DelegationHold>;
  parallelCapacity(modelName: string): number;
  /** Base URL for a loaded model's monitoring endpoint, or null when unavailable. */
  modelBaseUrl(modelName: string): string | null;
  /** Stop and remove a single model's backend, freeing its VRAM / port slot. */
  release(modelName: string, stopExternal?: boolean): Promise<void>;
  stopAll(stopExternal?: boolean): Promise<void>;
  applyForgeConfig(next: ForgeConfig): void;
  /** Reveal the llama-server console for one model, resolving `modelName` through
   *  alias and `@profile` to its slot key. Without a name, the most recently
   *  acquired model's slot. Returns whether a console was revealed: a model this
   *  window does not spawn (Strata, Ollama, a cloud endpoint) has no slot, and
   *  the caller has to say so rather than stay silent. */
  showConsole(modelName?: string): boolean;
  /** Is ANY endpoint healthy and able to serve a request — owned, borrowed from
   *  another Forge window, or Ollama? Readiness, not residency. */
  isAnyReady(): boolean;
  /** Names of models currently holding a port slot (llama.cpp/direct). Used by
   *  the control server to make capacity/eviction decisions. Excludes Ollama,
   *  which is daemon-backed and does not consume a slot. */
  loadedModelNames(): string[];
  /** A sidebar turn or delegation hold is using this model; releasing it would
   *  stop work in flight. Control-server holds are tracked separately. */
  isBusy(modelName: string): boolean;
  /** Whether this model currently has an active turn, including shared-registry
   *  external turn holders for managed external servers. */
  hasActiveTurn?(modelName: string): boolean;
  /** The loaded models (port slots and managed external servers) a scheduled
   *  job on `modelName` would have to unload, resolved through alias and
   *  `@profile` to its pool key. For a managed external job model only the
   *  local models and the managed servers sharing a GPU with it count
   *  (`BackendPoolExternal.modelsToFreeFor`); otherwise every other model. */
  loadedModelsExcept(modelName: string): string[];
  /** Managed external servers (Strata) that report a model loaded right now, owned by
   *  this window or not. Read-only: it starts and loads nothing. `signal` cuts the probe short. */
  runningExternalNames(signal?: AbortSignal): Promise<string[]>;
  /** Whether the model currently has a live backend (llama.cpp slot OR ollama).
   *  Residency, not readiness — see `isAnyReady`. */
  isLoaded(modelName: string): boolean;
  /** Residency the Monitor lists: like `isLoaded`, but an external engine of unknown
   *  residency counts as not loaded until it is used or a probe confirms it. */
  isConfirmedLoaded(modelName: string): boolean;
  /** Per-model readiness: is THIS model's backend serving right now? Narrower
   *  than `isAnyReady`, which answers the question for the pool as a whole. A
   *  resident model returns false while it is still spawning. */
  isModelReady(modelName: string): boolean;
  /** Model → OS pid for every llama-server THIS window spawned. Ollama models
   *  and runtimes borrowed from another Forge window contribute nothing: those
   *  processes are not ours to name. Consumed by the machine report, which
   *  cannot otherwise tell a Forge backend apart from any other VRAM holder. */
  backendProcesses(): readonly BackendProcess[];
  /** Cheap change-detection key over every slot's residency AND readiness.
   *  Pure reads. Equal signatures mean nothing observable moved, so the sidebar
   *  can skip a repost; see docs/plans/MODEL_READINESS_DOT_PLAN.md for why this is polled
   *  rather than emitted. */
  residencySignature(): string;
  /** Refresh confirmed residency for managed external servers, if configured. */
  refreshExternalResidency(): Promise<void>;
  /** Install (or clear, with `undefined`) the one listener that hears a model
   *  server in this pool come up, or a chat turn start on any model (cloud and
   *  Ollama included) — today the Monitor panel's auto-open. One
   *  listener per pool, like the module-level hook it replaces: a second
   *  registration would open a second panel. Absent on a pool that never
   *  announces a ready server, such as a test double. */
  setModelServerReadyListener?(listener: ((modelName: string) => void) | undefined): void;
}

export interface BackendTurnLease {
  readonly backend: BackendController;
  release(): Promise<void>;
}

/**
 * Remote (laptop) lease bookkeeping BackendPool must consult before it frees a
 * model. Implemented by `ModelStarterLeases`, called by `BackendPool.release`
 * and `stopAll` so a desktop unload can never leave a lease's pin behind — a
 * pin with no lease would report the model busy for the rest of the window.
 */
export interface RemoteLeaseReleaser {
  /** Drop every remote lease held on this pool key. */
  releaseLeasesFor(modelKey: string): void;
  /** Drop every remote lease this window holds, for `stopAll` and `/unloadall`. */
  releaseAllLeases(): void;
}
