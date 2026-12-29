import type { BackendController } from './BackendController';
import { DirectBackend } from './DirectBackend';
import type { ForgeConfig } from '../config/types';
import {
  expandAlias,
  mergeGroupsIntoModel,
  resolveSpawnModel,
  splitModelProfile,
} from '../config/ConfigResolver';
import { spawnsLlamaServer } from './ModelHeuristics';
import { DelegationGate } from './DelegationGate';
import type { DelegationCheck, DelegationHold } from './DelegationGate';
import {
  SharedRuntimeRegistry,
  sharedRuntimeKey,
  type ExternalTurnLease,
  type ExternalTurnWait,
} from './SharedRuntimeRegistry';
import { acquireOllamaSlot, borrowSharedRuntime, settleAll } from './poolAcquisition';
import { claimPort, freeSlot, mostRecentSlot } from './poolSlots';
import { anyBackendReady, backendResidencySignature, ownedBackendProcesses } from './poolReadiness';
import {
  changedStructuralSettings,
  readStructuralSettings,
  warnStructuralReloadRequired,
  withPinnedStructuralSettings,
} from './poolStructuralConfig';
import type { StructuralSettings } from './poolStructuralConfig';
import type { PortClaim, PoolSlot, SlotTable } from './poolSlots';
import type { BackendTurnLease, IBackendPool, RemoteLeaseReleaser } from './poolTypes';
import type { BackendProcess } from '../system/SystemReport';
import { effectiveParallelCapacity } from './parallelCapacity';
import { externalModelBaseUrl, modelPortFromBaseUrl } from './poolEndpoint';
import { acquireTurnLease } from './turnLeaseAcquisition';
import type { ExternalModelServers } from './ExternalModelServers';
import { reconcileDeadSlot, restartSlot, startSlot, type SlotStartContext } from './poolStart';
import { getLogger } from '../util/logger';
import {
  modelsToFreeFor,
  noteExternalsHeldElsewhere,
  prepareExternalForRequest,
  releaseModelBackend,
  sharesGpusWith,
  stopOwnedSlots,
  unloadManagedForLocalLoad,
  type ExternalCoordinationContext,
} from './BackendPoolExternal';

export type { DelegationCheck, DelegationHold } from './DelegationGate';
export type { IBackendPool, RemoteLeaseReleaser } from './poolTypes';

const log = getLogger();

export class BackendPool implements IBackendPool {
  private readonly slots = new Map<string, PoolSlot>();
  /** Compatible servers owned by another Forge window; never consume our ports. */
  private readonly sharedSlots = new Map<
    string,
    { backend: DirectBackend; key: string; leaseId: string }
  >();
  /** Injectable so tests exercise lease bookkeeping against a temp root
   *  instead of the real per-machine registry under LOCALAPPDATA. */
  private readonly sharedRegistry: SharedRuntimeRegistry;
  // Ollama models connect to a pre-running daemon and don't consume a port slot.
  private readonly ollamaSlots = new Map<string, DirectBackend>();
  /** model → in-flight ollama acquire, so concurrent acquires share one hotSwap. */
  private readonly ollamaStarting = new Map<string, Promise<BackendController>>();
  /** Model releases in progress; every later acquire waits for teardown. */
  private readonly releasing = new Map<string, Promise<void>>();
  /** Active sidebar turns pin their model before any asynchronous acquire work. */
  private readonly turnPins = new Map<string, number>();
  /** The one thing that wants to know a model came up or began a turn (today the
   *  Monitor panel's auto-open). Owned here, not in a module: the pool is the
   *  producer, and a test that builds a pool gets its own. */
  private modelServerReadyListener: ((modelName: string) => void) | undefined;
  private readonly freePorts: number[];
  private readonly gate: DelegationGate;
  /** Settings baked into the physical slot/port inventory at construction. */
  private readonly structural: StructuralSettings;
  private lastAcquiredModel: string | null = null;

  constructor(
    private config: ForgeConfig,
    sharedRegistry: SharedRuntimeRegistry = new SharedRuntimeRegistry(),
    /** Local servers Forge does not spawn but unloads (Strata). */
    private readonly external?: ExternalModelServers,
    /** Remote (laptop) leases pinned in this window; see ModelStarterLeases. */
    private readonly remoteLeases?: RemoteLeaseReleaser,
  ) {
    this.sharedRegistry = sharedRegistry;
    const max = config.max_simultaneous_models ?? 1;
    const base = config.llama_server.port ?? 8080;
    this.freePorts = Array.from({ length: max }, (_, i) => base + i);
    // Snapshot, never re-derived: the whole failure mode this guards against is
    // policy reading a new value while the physical slots are still the old one.
    this.structural = readStructuralSettings(config);
    this.gate = new DelegationGate({
      poolKey: (name) => this.poolKey(name),
      isOllama: (key) => this.isOllamaModel(key),
      // A runtime borrowed from another window serves without a port of ours.
      hasSlot: (key) =>
        this.slots.has(key) || this.sharedSlots.get(key)?.backend.isReady() === true,
      freeSlotCount: () => this.freePorts.length,
      maxSlots: () => this.config.max_simultaneous_models ?? 1,
      acquireNonEvicting: (key) => this.acquireByKey(key, false),
    });
  }

  /** Pool slots are keyed by base model name: a trailing @profile (or an alias)
   *  is request-time only and must never force a separate spawn (F6). */
  private poolKey(modelName: string): string {
    return splitModelProfile(expandAlias(this.config, modelName)).base;
  }

  canDelegate(primaryModel: string, targetModel: string): DelegationCheck {
    return this.gate.check(primaryModel, targetModel);
  }

  acquireForDelegation(primaryModel: string, targetModel: string): Promise<DelegationHold> {
    return this.gate.acquire(primaryModel, targetModel);
  }

  /** Spawn-time `n_parallel` capacity; request-time config omits it. */
  parallelCapacity(modelName: string): number {
    return effectiveParallelCapacity(this.config, this.poolKey(modelName));
  }

  acquire(modelName: string): Promise<BackendController> {
    return this.acquireByKey(this.poolKey(modelName), true);
  }

  acquireForTurn(
    modelName: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<BackendTurnLease> {
    const key = this.poolKey(modelName);
    return acquireTurnLease(
      () => this.acquireByKey(key, true),
      () => this.turnPins.set(key, (this.turnPins.get(key) ?? 0) + 1),
      () => this.unpinTurn(key),
      options.signal,
    );
  }

  async acquireExternalTurnHold(
    model: string,
    chat: string,
    title: string,
    wait: ExternalTurnWait = {},
  ): Promise<ExternalTurnLease> {
    const key = this.poolKey(model);
    const external = this.external;
    const shares = external?.isManaged(key) ? sharesGpusWith(external, key) : undefined;
    if (!external || !shares) return { release: () => undefined };
    // The server's places are read BEFORE the machine-wide lock: the read is a network
    // wait, and the lock is the only thing another window's turn waits on (see
    // `prepareExternalForRequest`). Unknown places means no limit for this turn.
    const places = await external.placesOf(key);
    const limit =
      places === undefined
        ? undefined
        : {
            ...wait,
            places,
            sameServer: (other: string) => external.sameEndpointOrigin(key, other),
          };
    return this.sharedRegistry.acquireExternalTurnHold(key, chat, title, shares, limit);
  }

  /** `key` must already be a pool key. `allowEvict: false` never evicts —
   *  used by DelegationGate, whose synchronous capacity check must stay valid
   *  through the synchronous slot claim below. */
  private async acquireByKey(key: string, allowEvict: boolean): Promise<BackendController> {
    const pendingReleases = this.pendingReleaseWait();
    if (pendingReleases) await pendingReleases;
    // A new local model never loads beside a managed external one (Strata), and
    // it must not do so by cutting off a chat holding one for a turn (BL-023).
    // Residency is not the gate: a claim for a model still starting is not in
    // `loadedNames()` yet, so the check has to happen whenever managed servers
    // are configured at all (BL-020).
    if (!this.isLoaded(key) && this.external) {
      await unloadManagedForLocalLoad(key, this.externalContext());
    }

    if (this.isOllamaModel(key)) {
      this.lastAcquiredModel = key;
      return this.acquireOllama(key);
    }

    const existing = this.slots.get(key);

    if (existing) {
      // Already starting up — wait for it
      if (existing.starting) await existing.starting;
      if (existing.backend.isReady()) {
        existing.lastUsed = Date.now();
        this.lastAcquiredModel = key;
        return existing.backend;
      }
      // Was ready but crashed — restart in the same slot
      return this.restartSlot(key, existing);
    }

    const borrowed = this.sharedSlots.get(key);
    if (borrowed?.backend.isReady()) return borrowed.backend;
    if (this.config.shared_runtime?.enabled) {
      const borrowedBackend = await this.borrowSharedRuntime(key);
      if (borrowedBackend) return borrowedBackend;
      // A concurrent acquire of this key may have started its slot while this
      // one awaited the borrow; join it rather than spawn a second server.
      if (this.slots.has(key)) return this.acquireByKey(key, allowEvict);
    }

    // Need a new slot
    return this.startSlot(key, this.claimPort(allowEvict));
  }

  async release(modelName: string, stopExternal = false): Promise<void> {
    const key = this.poolKey(modelName);
    // A desktop unload is the owner's call, and it wins over a remote lease: drop
    // the lease BEFORE releasing, so a pin does not outlive the release it caused.
    this.remoteLeases?.releaseLeasesFor(key);
    const existingRelease = this.releasing.get(key);
    if (existingRelease) {
      await existingRelease;
      if (stopExternal) return this.release(modelName, true);
      return;
    }

    const release = this.releaseKey(key, stopExternal);
    this.releasing.set(key, release);
    try {
      await release;
    } finally {
      if (this.releasing.get(key) === release) this.releasing.delete(key);
    }
  }
  private async releaseKey(key: string, stopExternal = false): Promise<void> {
    await releaseModelBackend(key, this.externalContext(), stopExternal);
  }

  /**
   * A sidebar model switch can release its old backend without awaiting the
   * result before the next prompt arrives. Wait here as the final barrier
   * before any acquire so a free port never allows two GGUF servers to overlap
   * during that transition.
   */
  private pendingReleaseWait(): Promise<void> | undefined {
    const pending = [...this.releasing.values()];
    if (pending.length === 0) return undefined;
    return Promise.all(pending).then(() => {
      const next = this.pendingReleaseWait();
      return next ?? Promise.resolve();
    });
  }

  /** Every local model AND every managed external server. */
  async stopAll(stopExternal = false): Promise<void> {
    // As in release(): a still-leased model would look busy after this, and
    // nothing could ever stop it again.
    this.remoteLeases?.releaseAllLeases();
    // An explicit unload may still cut a held model off — the alternative is a
    // model no window could ever free — but it must name the chat (BL-023).
    noteExternalsHeldElsewhere(this.externalContext());
    await settleAll([
      this.stopLocal(),
      stopExternal ? this.external?.unloadAllAndStop() : this.external?.unloadAll(),
    ]);
  }

  /**
   * Before a request to a managed external server: free every local model and
   * every other managed server (two Strata entries share GPUs), never under a
   * running turn or a live remote lease. `BackendPoolExternal` owns the rules.
   */
  async prepareExternal(modelName: string): Promise<void> {
    await prepareExternalForRequest(this.poolKey(modelName), this.externalContext());
  }

  private async stopLocal(): Promise<void> {
    await stopOwnedSlots(this.externalContext());
  }

  /** Rebuilt per call: `config`, and so `shared_runtime.enabled`, is replaced
   *  wholesale by a hot reload. */
  private externalContext(): ExternalCoordinationContext {
    return {
      external: this.external,
      slots: this.slots,
      ollamaSlots: this.ollamaSlots,
      sharedSlots: this.sharedSlots,
      registry: this.sharedRegistry,
      sharedRuntimeEnabled: this.config.shared_runtime?.enabled === true,
      runtimeKey: (model) => this.runtimeKey(model),
      freeSlot: (model, slot) => this.freeSlot(model, slot),
      isBusy: (model) => this.isBusy(model),
      isDelegationPinned: (model) => this.gate.isPinned(this.poolKey(model)),
      isOllamaModel: (model) => this.isOllamaModel(model),
      onModelServerReady: (model) => this.announceModelInUse(model),
    };
  }

  /** Apply hot reload while pinning settings that define the constructed slot layout. */
  applyForgeConfig(next: ForgeConfig): void {
    const changed = changedStructuralSettings(this.structural, next);
    this.config = changed.length === 0 ? next : withPinnedStructuralSettings(this.structural, next);
    for (const slot of this.slots.values()) slot.backend.applyForgeConfig(this.config);
    for (const backend of this.ollamaSlots.values()) backend.applyForgeConfig(this.config);
    if (changed.length > 0) warnStructuralReloadRequired(changed);
  }

  /** One listener per pool (the Monitor's auto-open); `undefined` clears it. */
  setModelServerReadyListener(listener: ((modelName: string) => void) | undefined): void {
    this.modelServerReadyListener = listener;
  }

  /** Called when a server comes up, and at every chat turn's start: a cloud, Ollama or
   *  borrowed model has no server start of its own to announce.
   *  Never throws: every call site sits on a start path (`startSlot`'s `.then`,
   *  `prepareExternalForRequest`, the turn's own start), so a listener that failed
   *  (a webview that could not be created) would be handled as a model server
   *  that failed to start. */
  announceModelInUse(modelName: string): void {
    const listener = this.modelServerReadyListener;
    if (!listener) return;
    try {
      listener(modelName);
    } catch (error) {
      log.error(`[modelServerReady] listener failed for "${modelName}"`, error);
    }
  }

  /** Reveal one model's llama-server console, looked up by its slot key: a name
   *  carrying `@profile` or an alias would otherwise miss the slot it belongs
   *  to (F6), and a model this window never spawns (Strata, Ollama, a cloud
   *  endpoint) has no slot at all — which is why this answers, instead of
   *  revealing nothing and leaving the caller silent. */
  showConsole(modelName?: string): boolean {
    const target = modelName === undefined ? this.lastAcquiredModel : this.poolKey(modelName);
    const slot = target ? this.slots.get(target) : mostRecentSlot(this.slots);
    if (!slot) return false;
    slot.backend.showConsole();
    return true;
  }

  isBusy(modelName: string): boolean {
    const key = this.poolKey(modelName);
    return this.gate.isPinned(key) || (this.turnPins.get(key) ?? 0) > 0;
  }

  hasActiveTurn(modelName: string): boolean {
    if (this.isBusy(modelName)) return true;
    const key = this.poolKey(modelName);
    if (!this.external?.isManaged(key)) return false;
    return this.sharedRegistry.externalTurnHolders().some((h) => h.model === key);
  }

  /** Pin a non-turn holder (a remote lease) with `acquireForTurn`'s counter, so `isBusy`,
   *  `makeRoom`, `freeVramForExternal` and the shared-runtime gate treat it as a turn. */
  pinModel(modelName: string): () => void {
    const key = this.poolKey(modelName);
    this.turnPins.set(key, (this.turnPins.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.unpinTurn(key);
    };
  }

  /** Client port for an owned or borrowed backend, or null when unavailable. */
  modelPort(modelName: string): number | null {
    const backend = this.backendFor(this.poolKey(modelName));
    return backend ? modelPortFromBaseUrl(backend.baseUrl()) : null;
  }

  modelBaseUrl(modelName: string): string | null {
    const key = this.poolKey(modelName);
    const backend = this.backendFor(key);
    if (backend) return backend.baseUrl();
    return externalModelBaseUrl(this.config, key, this.external?.isManaged(key) ?? false);
  }

  /** Readiness across owned, borrowed, and Ollama backends. */
  isAnyReady(): boolean {
    return anyBackendReady(
      this.slots.values(),
      this.sharedSlots.values(),
      this.ollamaSlots.values(),
    );
  }

  /** Models occupying a port-consuming slot, owned or borrowed. Ollama models
   *  are deliberately absent: they are unbounded and never evicted, so they
   *  are irrelevant to the capacity decisions this feeds. */
  loadedModelNames(): string[] {
    return [...this.slots.keys(), ...this.sharedSlots.keys()];
  }

  /** Managed external servers that answer a probe now, whether or not this window
   *  owns them: the engines that can hold VRAM for Forge (`ExternalModelServers.runningNames`). */
  async runningExternalNames(signal?: AbortSignal): Promise<string[]> {
    return (await this.external?.runningNames(signal)) ?? [];
  }

  loadedModelsExcept(modelName: string): string[] {
    const key = this.poolKey(modelName);
    const external = this.external?.loadedNames() ?? [];
    return modelsToFreeFor(this.external, key, [...this.loadedModelNames(), ...external]);
  }

  /**
   * Is this model resident anywhere — owned slot, borrowed runtime, or Ollama
   * daemon? Residency, NOT readiness: a resident model can still be starting
   * or unhealthy. Use `isAnyReady` to decide whether work can be dispatched.
   */
  isLoaded(modelName: string): boolean {
    const key = this.poolKey(modelName);
    return this.backendFor(key) !== undefined || (this.external?.isLoaded(key) ?? false);
  }

  /**
   * Residency the Monitor can show: a direct llama-server (spawning or up) or an external
   * engine confirmed `loaded` by use or a probe. Unlike `isLoaded`, an external engine of
   * unknown residency is NOT counted, so a server nobody has seen up is not listed. Memory
   * planning keeps `isLoaded`.
   */
  isConfirmedLoaded(modelName: string): boolean {
    const key = this.poolKey(modelName);
    return this.backendFor(key) !== undefined || (this.external?.isConfirmedLoaded(key) ?? false);
  }

  /**
   * Per-model readiness, as opposed to `isAnyReady`'s pool-wide answer. A model
   * that is resident but still spawning returns false — that gap is the whole
   * point, since it is the tens of seconds a cold llama-server spends reading
   * weights before it can serve.
   */
  isModelReady(modelName: string): boolean {
    const key = this.poolKey(modelName);
    return this.backendFor(key)?.isReady() ?? this.external?.isConfirmedLoaded(key) ?? false;
  }

  /** Only owned slots are reported — see `ownedBackendProcesses`. */
  backendProcesses(): readonly BackendProcess[] {
    return ownedBackendProcesses(this.slots);
  }

  /**
   * Change-detection key, not a data structure to parse. Covers residency and
   * readiness together so a slot that finished starting registers as a change
   * even though the set of resident models did not move.
   */
  residencySignature(): string {
    const keys = [...this.slots.keys(), ...this.sharedSlots.keys(), ...this.ollamaSlots.keys()];
    const external = this.config.models.filter((m) => this.external?.isConfirmedLoaded(m.name));
    return `${backendResidencySignature(keys, (key) => this.backendFor(key))}|${external.map((m) => m.name).join(',')}`;
  }
  async refreshExternalResidency(): Promise<void> {
    await this.external?.refreshResidency();
  }

  /** The backend behind an already-resolved pool key, wherever it lives. */
  private backendFor(key: string): DirectBackend | undefined {
    return (
      this.slots.get(key)?.backend ??
      this.sharedSlots.get(key)?.backend ??
      this.ollamaSlots.get(key)
    );
  }

  private claimPort(allowEvict: boolean): PortClaim {
    return claimPort(this.slotTable(), allowEvict);
  }

  private startSlot(modelName: string, claim: PortClaim): Promise<BackendController> {
    return startSlot(this.slotStartContext(), modelName, claim);
  }

  private restartSlot(modelName: string, slot: PoolSlot): Promise<BackendController> {
    return restartSlot(this.slotStartContext(), modelName, slot);
  }

  /** Rebuilt per call: `config` is replaced wholesale by a hot reload. */
  private slotStartContext(): SlotStartContext {
    return {
      config: this.config,
      slots: this.slots,
      registry: this.sharedRegistry,
      runtimeKey: (model) => this.runtimeKey(model),
      onUnexpectedExit: (model) => reconcileDeadSlot(this.slotStartContext(), model),
      freeSlot: (model, slot) => this.freeSlot(model, slot),
      onAcquired: (model) => {
        this.lastAcquiredModel = model;
      },
      onModelServerReady: (model) => this.announceModelInUse(model),
    };
  }

  private freeSlot(modelName: string, slot: PoolSlot): void {
    freeSlot(this.slotTable(), modelName, slot);
  }

  private slotTable(): SlotTable {
    return {
      slots: this.slots,
      freePorts: this.freePorts,
      isPinned: (model) => this.isBusy(model),
    };
  }

  private unpinTurn(key: string): void {
    const count = this.turnPins.get(key) ?? 0;
    if (count <= 1) this.turnPins.delete(key);
    else this.turnPins.set(key, count - 1);
  }

  /** Group-resolved, never raw: `provider` is routinely inherited from a
   *  `group`, and `mergeGroupsIntoModel` runs at request time only. Reading the
   *  raw entry classified every group-inherited Ollama model as llama.cpp, which
   *  dragged it through the shared-runtime key derivation and failed it with
   *  "missing gguf_path for llama.cpp" before it ever reached the daemon. Same
   *  defect as the one fixed in ControlModelCatalog.entryFor. */
  private isOllamaModel(modelName: string): boolean {
    const raw = this.config.models.find((m) => m.name === modelName);
    return raw ? mergeGroupsIntoModel(this.config, raw).provider === 'ollama' : false;
  }

  /** Identity of the llama-server this model would spawn, or `undefined` for a model
   *  whose server is not one (Strata, Ollama, cloud): it owns no shared runtime, and
   *  the key cannot be built at all — it is llama.cpp argv and such a model has no
   *  `gguf_path`. Group-resolved like `isOllamaModel`; SPAWN model, never profiles. */
  private runtimeKey(modelName: string): string | undefined {
    const raw = this.config.models.find((m) => m.name === modelName);
    if (raw && !spawnsLlamaServer(mergeGroupsIntoModel(this.config, raw))) return undefined;
    return sharedRuntimeKey(resolveSpawnModel(this.config, modelName), this.config.llama_server);
  }

  private borrowSharedRuntime(modelName: string): Promise<BackendController | undefined> {
    const key = this.runtimeKey(modelName);
    if (key === undefined) return Promise.resolve(undefined);
    return borrowSharedRuntime(
      { config: this.config, registry: this.sharedRegistry, key },
      modelName,
      (record) => {
        // Release the prior lease before overwriting its record; otherwise its live PID can pin unload forever.
        const previous = this.sharedSlots.get(modelName);
        if (previous) this.sharedRegistry.releaseLease(previous.key, previous.leaseId);
        this.sharedSlots.set(modelName, record);
        this.lastAcquiredModel = modelName;
      },
    );
  }

  private acquireOllama(modelName: string): Promise<BackendController> {
    return acquireOllamaSlot(
      { config: this.config, slots: this.ollamaSlots, starting: this.ollamaStarting },
      modelName,
    );
  }
}
