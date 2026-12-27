import type { ForgeConfig, ModelConfig } from '../config/types';
import type { IBackendPool } from '../backend/BackendPool';
import type { ControlStats } from '../backend/controlStats';
import { resetStrataMetrics } from './strataStats';
import { createMonitorReaders, isMonitorableModel } from './monitorReaders';
import { subscribeRequestCaptures, subscribeRequestOutput } from '../sessions/requestStats';
import type { RequestCapture } from '../sessions/requestStats';
import { createLiveOutput, type LiveOutput } from './liveOutput';
import { localDay } from '../sessions/requestStatsDayTotals';
import { mergeGroupsIntoModel } from '../config/ConfigResolver';
import type { GpuInfo } from '../system/systemProbes';
import type {
  MetricsDocument,
  MonitorModelEntry,
  MonitorModelsSnapshot,
  MonitorShownInfo,
} from './monitorTypes';
import { NOTHING_LOADED } from './monitorTypes';
import { logDetachedRejection } from '../util/detachedPromise';
import { getProviderDisplayName } from '../llm/CloudProviders';
import { isCloudModel } from '../llm/ModelRouteClassifier';
import { emptyCloudBlock, type CloudBlock } from './cloudState';
import { createCloudPicker, type CloudPicker } from './cloudPicker';

/** How often the panel's reading is refreshed: Strata's own page asks once a second.
 *  A reading that outlives its tick cannot stack a second one on the same source —
 *  `run` returns while the previous one of that kind is still in flight. */
const ENGINE_POLL_MS = 1000;
/** The readings that are not needed at the speed of the numbers beside them. */
const SLOW_POLL_MS = 5000;
/** The Monitor's own residency probe: the sidebar's cadence (`ResidencyPoller`). Not on the
 *  slow poll: a hand-started external engine must be confirmed while the panel is open. */
const RESIDENCY_POLL_MS = 10_000;
/** Follow active keeps a model that worked this recently: a short tool call between two
 *  generations does not hand the page to the other busy model. */
const FOLLOW_HOLD_MS = 10_000;

export interface MonitorPollerOptions {
  getConfig: () => ForgeConfig;
  pool: IBackendPool;
  getStats: () => ControlStats;
  /** The same stats read past the reply cache: a cloud entry's day base is read from it, so
   *  an ok row written a moment ago is counted (see `ControlStatsBuilder.buildFresh`). */
  getFreshStats: () => ControlStats;
  getSecret: (name: string) => Promise<string | undefined>;
  post: (metrics: MetricsDocument) => void;
  /** Overridable so a test never spawns `nvidia-smi` or opens a socket. */
  probeGpus?: (signal: AbortSignal) => Promise<GpuInfo[]>;
  fetchImpl?: typeof fetch;
  /** The model the owner picked in the panel's picker (F4), or undefined for
   *  "Follow active". Read per shown(), so an unload falls back on the next poll. */
  getPickedModel?: (() => string | undefined) | undefined;
  /** Conversation id → the model its live turn runs (`activeTurnModels`). A cloud model is
   *  busy while a chat runs on it, and a chat count is read from here too. */
  getActiveTurnModels?: (() => ReadonlyMap<string, string>) | undefined;
  /** Forget the stored pick: it named a cloud model whose entry has expired. */
  clearPickedModel?: (() => void) | undefined;
  /** The picker's list changed (a cloud entry came or expired): the panel re-posts it. */
  onModelsChanged?: (() => void) | undefined;
}

export interface MonitorPollers {
  start(): void;
  stop(): void;
  dispose(): void;
  /** Abort in-flight polls, clear cached engine parts, and immediately poll the current model. */
  refresh(): void;
  /** The panel's Clear button: the totals start again, then the page repaints. */
  clear(): void;
  /** Every loaded monitorable entry (Strata and llama.cpp), the effective pick and what
   *  is shown (F4): the header and the picker are built from this snapshot by the panel. */
  models(): MonitorModelsSnapshot;
  diagnostics(): { timers: number; controllers: AbortController[]; capturing: boolean };
}

/**
 * One reading for the Monitor panel, refreshed while it is visible and cancelled the
 * moment it is hidden or disposed: the panel shows Strata's page, so every reading is a
 * Strata `/metrics` document for the model being shown — passed through from a Strata
 * engine, shaped by `llamaMetricsShape.ts` for a llama.cpp one.
 *
 * The four readings themselves are `monitorReaders.ts`; this file owns when they run,
 * which document reaches the page, and the Clear button.
 *
 * Past the 350-line soft threshold by choice: the runner's poll loop, follow-active and
 * the cloud-entry hooks all share `options` and `lastFollowedModel`; the cloud expiry clock
 * already lives in `cloudPicker.ts`, and a further cut would thread the options through.
 */
class MonitorPollerRunner implements MonitorPollers {
  private readonly timers = new Set<ReturnType<typeof setInterval>>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly fetchImpl: typeof fetch;
  private readonly readers: ReturnType<typeof createMonitorReaders>;
  private active = false;
  private disposed = false;
  private unsubscribeCaptures: (() => void) | undefined;
  /** True while the panel is collecting Forge's finished requests for the table. */
  private capturing = false;
  /** Whether the page already holds the "nothing loaded" document. The four readers poll
   *  on their own clocks, so the panel needs it once per showing, not four times per tick. */
  private nothingLoadedPosted = false;
  private lastFollowedModel: string | undefined;
  /** Streamed output of Forge's own requests: the live speed and the Follow active hold. */
  private readonly liveOutput: LiveOutput = createLiveOutput(() => Date.now());
  private unsubscribeOutput: (() => void) | undefined;
  /** The shown model whose engine document last said it was working, and when. Only a
   *  local model driven by another window reads this way: Forge sees no output for it. */
  private engineWork: { model: string; at: number } | undefined;
  /** The cloud models' memory and its expiry clock: entries live for 15 minutes after their
   *  last `ok` request. */
  private readonly cloud: CloudPicker;

  constructor(private readonly options: MonitorPollerOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.cloud = createCloudPicker({
      now: () => Date.now(),
      dayOf: localDay,
      readDayBase: (model) => {
        const total = this.options.getFreshStats().today.by_model?.[model];
        return { requests: total?.requests ?? 0, cost_usd: total?.cost_usd ?? null };
      },
      isActive: () => this.active && !this.disposed,
      onExpire: () => {
        this.dropStalePick();
        this.options.onModelsChanged?.();
      },
    });
    this.readers = createMonitorReaders({
      ...options,
      fetchImpl: this.fetchImpl,
      shown: (): ModelConfig | undefined => this.shown(),
      cloudBlock: (model: ModelConfig): CloudBlock => this.cloudBlockFor(model),
      liveOutput: (model: ModelConfig) => this.liveOutput.speed(model.name),
    });
    // Forge's own finished requests feed the table and the totals. Subscribed from
    // construction, not `start()`: a panel that opens with a turn must not miss a reply
    // that ends before its page has loaded. It outlives a hidden panel too: the rows made
    // while it was hidden are still there when it comes back, bounded by the ring's cap.
    this.unsubscribeCaptures = subscribeRequestCaptures((capture: RequestCapture) => {
      this.onCapture(capture);
    });
    this.unsubscribeOutput = subscribeRequestOutput((event) => this.liveOutput.record(event));
    this.capturing = true;
  }

  /** The loaded monitorable entries (Strata and llama.cpp): `shown()` and `models()`
   *  both read the pick through this one list, so a pick holds while a listed model
   *  is loaded. */
  private loadedMonitorableModels(): ModelConfig[] {
    const config = this.options.getConfig();
    return config.models
      .map((model) => mergeGroupsIntoModel(config, model))
      .filter(
        (model) => isMonitorableModel(model) && this.options.pool.isConfirmedLoaded(model.name),
      );
  }

  /** The config entry of a model by its name, with its group settings merged in. */
  private configModel(name: string): ModelConfig | undefined {
    const config = this.options.getConfig();
    const found = config.models.find((model) => model.name === name);
    return found ? mergeGroupsIntoModel(config, found) : undefined;
  }

  /** The cloud models to list: an `ok` request in the last 15 minutes (newest first), then
   *  those a chat is running right now, so a first turn shows before its reply is done. */
  private liveCloudModels(): ModelConfig[] {
    const models: ModelConfig[] = [];
    for (const name of new Set([...this.cloud.liveModels(), ...this.activeTurnModelNames()])) {
      const model = this.configModel(name);
      if (model && isCloudModel(model)) models.push(model);
    }
    return models;
  }

  /** The names of the models that live chats are running right now. */
  private activeTurnModelNames(): string[] {
    return [...(this.options.getActiveTurnModels?.().values() ?? [])];
  }

  /** The cloud card's block for a shown cloud model: its figures and the chats on it. */
  private cloudBlockFor(model: ModelConfig): CloudBlock {
    const provider = getProviderDisplayName(model);
    const chats = this.activeTurnModelNames().filter((name) => name === model.name).length;
    return this.cloud.block(model.name, provider, chats) ?? emptyCloudBlock(provider, chats);
  }

  /** Forget a stored pick that names a cloud model that is not listed any more. A local
   *  pick is kept: a local engine is only unloaded, and the owner may load it again. */
  private dropStalePick(): void {
    const picked = this.options.getPickedModel?.();
    if (!picked) return;
    const model = this.configModel(picked);
    if (!model || !isCloudModel(model)) return;
    if (this.liveCloudModels().some((live) => live.name === picked)) return;
    this.options.clearPickedModel?.();
  }

  /** One finished request: the table takes every one; a cloud model's entry takes an
   *  `ok` one, and a cloud view on that model gets a fresh document at once. */
  private onCapture(capture: RequestCapture): void {
    const model = this.configModel(capture.model);
    this.readers.record(capture, { clientDecode: model !== undefined && isCloudModel(model) });
    if (!model || !isCloudModel(model) || !this.cloud.record(capture, model.name)) return;
    this.options.onModelsChanged?.();
    const shown = this.shown();
    if (shown && shown.name === model.name && isCloudModel(shown)) {
      this.options.post(this.readers.assemble(shown));
    }
  }

  /** The entry the picker and the header show for one model. A cloud model is never
   *  "not ready": it has no engine to be warming up. */
  private entryOf(model: ModelConfig): MonitorModelEntry {
    if (isCloudModel(model)) {
      return {
        name: model.name,
        displayName: `${displayNameOf(model)} · ${getProviderDisplayName(model)}`,
        port: null,
        ready: true,
      };
    }
    return {
      name: model.name,
      displayName: displayNameOf(model),
      port:
        portOfUrl(model.endpoint) ??
        portOfUrl(this.options.pool.modelBaseUrl(model.name) ?? undefined),
      ready: this.options.pool.isModelReady(model.name),
    };
  }

  /** The model the panel shows, or undefined when nothing loaded can be read.
   *  The owner's pick holds while its model is a loaded monitorable entry — ready or not —
   *  or a cloud model with a live entry; it is ignored once that model is gone.
   *  Follow active picks a busy model first (a cloud model is busy while a chat runs on
   *  it), preferring the ones that worked in the last FOLLOW_HOLD_MS (see `followedBusy`),
   *  then the local fallback; a cloud model is never the idle fallback. */
  private shown(): ModelConfig | undefined {
    const config = this.options.getConfig();
    const monitorable = this.loadedMonitorableModels();
    const cloudLive = this.liveCloudModels();
    const picked = this.options.getPickedModel?.();
    if (picked) {
      const pickedModel = [...monitorable, ...cloudLive].find((model) => model.name === picked);
      if (pickedModel) return pickedModel;
    }
    const activeModels = new Set(this.activeTurnModelNames());
    const busy = [
      ...monitorable.filter(
        (model) =>
          this.options.pool.hasActiveTurn?.(model.name) ??
          this.options.pool.isBusy?.(model.name) ??
          false,
      ),
      ...cloudLive.filter((model) => activeModels.has(model.name)),
    ];
    if (busy.length > 0) {
      const chosen = this.followedBusy(busy, config.active_model);
      this.lastFollowedModel = chosen.name;
      return chosen;
    }
    if (monitorable.length > 0) {
      const ready = monitorable.filter((model) => this.options.pool.isModelReady(model.name));
      const chosen = ready.length
        ? (ready.find((model) => model.name === config.active_model) ?? ready[0])
        : (monitorable.find((model) => model.name === config.active_model) ?? monitorable[0]);
      this.lastFollowedModel = chosen.name;
      return chosen;
    }
    // Idle with no confirmed local engine: the live cloud model with the latest `ok`
    // request (`liveModels` is newest first). A confirmed local engine wins, above.
    const cloudIdle = cloudLive[0];
    if (cloudIdle) {
      this.lastFollowedModel = cloudIdle.name;
      return cloudIdle;
    }
    const fallback = shownModel(this.options, config);
    this.lastFollowedModel = fallback?.name;
    return fallback;
  }

  /** Follow active among busy models: the ones that worked in the last FOLLOW_HOLD_MS, or
   *  every busy one when none did. Within that list the followed model stays (sticky),
   *  then the configured active model, then the first. */
  private followedBusy(busy: ModelConfig[], activeModel: string | null): ModelConfig {
    const now = Date.now();
    const producing = busy.filter((model) => {
      const at = this.workedAt(model.name);
      return at !== undefined && now - at <= FOLLOW_HOLD_MS;
    });
    const pool = producing.length > 0 ? producing : busy;
    const sticky = this.lastFollowedModel
      ? pool.find((model) => model.name === this.lastFollowedModel)
      : undefined;
    return sticky ?? pool.find((model) => model.name === activeModel) ?? pool[0];
  }

  /** When a model last worked: its latest streamed output, or its engine document saying so. */
  private workedAt(model: string): number | undefined {
    const times = [
      this.liveOutput.lastOutputAt(model),
      this.engineWork?.model === model ? this.engineWork.at : undefined,
    ].filter((at): at is number => at !== undefined);
    return times.length > 0 ? Math.max(...times) : undefined;
  }

  /** Remember the shown model's engine document when it reports generating or reading. */
  private noteEngineWork(model: string, metrics: MetricsDocument): void {
    if (metrics === NOTHING_LOADED) return;
    const state = metrics.live?.state;
    if (state === 'generating' || state === 'reading') this.engineWork = { model, at: Date.now() };
  }

  /** The picker's list, the effective pick and the shown model's header info (F4).
   *  The stored pick is echoed only while its model is listed, matching `shown()`. */
  models(): MonitorModelsSnapshot {
    this.dropStalePick();
    // Local engines by port, then cloud models by name: the order never follows the config.
    const local = this.loadedMonitorableModels().map((model) => ({
      model,
      entry: this.entryOf(model),
    }));
    local.sort((a, b) => comparePickerEntries(a.entry, b.entry));
    const cloud = this.liveCloudModels()
      .sort((a, b) => displayNameOf(a).localeCompare(displayNameOf(b)))
      .map((model) => ({ model, entry: this.entryOf(model) }));
    const rows = [...local, ...cloud];
    const listed = rows.map((row) => row.model);
    const entries: MonitorModelEntry[] = rows.map((row) => row.entry);
    const picked = this.options.getPickedModel?.();
    const shown = this.shown();
    const shownInfo: MonitorShownInfo | null = shown ? this.entryOf(shown) : null;
    return {
      models: entries,
      picked: picked && listed.some((model) => model.name === picked) ? picked : null,
      shown: shownInfo,
    };
  }

  private async run(
    key: string,
    read: (signal: AbortSignal) => Promise<MetricsDocument | undefined>,
  ): Promise<void> {
    if (!this.active || this.disposed || this.controllers.has(key)) return;
    const controller = new AbortController();
    this.controllers.set(key, controller);
    const modelAtStart = this.shown()?.name;
    try {
      const metrics = await read(controller.signal);
      if (!metrics || controller.signal.aborted || !this.active || this.disposed) return;
      // The reading was taken for a model the page no longer shows (the pick moved while
      // it was in flight): posting it would put the wrong model's numbers on screen.
      if (this.shown()?.name !== modelAtStart) return;
      if (metrics === NOTHING_LOADED) {
        if (this.nothingLoadedPosted) return;
        this.nothingLoadedPosted = true;
      } else {
        // A real reading replaced the empty state, so a later unload has to be able to
        // announce itself again: without this the second unload is swallowed and the
        // page keeps the second model's numbers forever.
        this.nothingLoadedPosted = false;
      }
      if (modelAtStart) this.noteEngineWork(modelAtStart, metrics);
      this.options.post(metrics);
    } catch (error: unknown) {
      // Hiding the panel cancels the read in flight. That is not a failed engine, so it
      // stays silent rather than putting the page in an error state.
      if (controller.signal.aborted || !this.active || this.disposed) return;
      this.options.post({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (this.controllers.get(key) === controller) this.controllers.delete(key);
    }
  }

  private poll(
    key: string,
    intervalMs: number,
    read: (signal: AbortSignal) => Promise<MetricsDocument | undefined>,
  ): void {
    logDetachedRejection(this.run(key, read), 'monitor: poll a metric');
    this.timers.add(
      setInterval(
        () => logDetachedRejection(this.run(key, read), 'monitor: poll a metric'),
        intervalMs,
      ),
    );
  }

  start(): void {
    if (this.active || this.disposed) return;
    this.active = true;
    // A page that is visible again has no document of its own, so the empty state has
    // to be able to reach it once more.
    this.nothingLoadedPosted = false;
    this.cloud.start();
    this.poll('engine', ENGINE_POLL_MS, (signal) => this.readers.engineReading(signal));
    this.poll('hardware', ENGINE_POLL_MS, (signal) => this.readers.hardwareReading(signal));
    this.poll('cpu', ENGINE_POLL_MS, (signal) => this.readers.cpuReading(signal));
    this.poll('ups', SLOW_POLL_MS, (signal) => this.readers.upsReading(signal));
    this.probeResidency();
    this.timers.add(setInterval(() => this.probeResidency(), RESIDENCY_POLL_MS));
  }

  /** Confirm external engines' residency (a hand-started Strata is listed only once seen up).
   *  The probe is log-only on failure: `refreshResidency` logs it and keeps the last
   *  residency. It is not de-duplicated against the sidebar's probe unless both are in
   *  flight (`residencyRefresh`), so the odd extra `/models` GET is accepted: one cheap
   *  local request per managed endpoint every 10 s while the panel is open. */
  private probeResidency(): void {
    logDetachedRejection(this.refreshResidency(), 'monitor: refresh external residency');
  }

  /** A probe changes only which external engines are confirmed, so the listed local names
   *  are its change key. `models()` is not read here: it drops a stale pick as a side
   *  effect, and a probe at `start()` must not clear a pick before its cloud entry exists. */
  private async refreshResidency(): Promise<void> {
    const before = this.loadedMonitorableModels()
      .map((model) => model.name)
      .join(',');
    await this.options.pool.refreshExternalResidency();
    if (!this.active || this.disposed) return;
    if (
      this.loadedMonitorableModels()
        .map((model) => model.name)
        .join(',') !== before
    ) {
      this.options.onModelsChanged?.();
    }
  }

  stop(): void {
    this.active = false;
    this.cloud.stop();
    for (const timer of this.timers) clearInterval(timer);
    this.timers.clear();
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
  }

  refresh(): void {
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
    this.nothingLoadedPosted = false;
    this.readers.resetEngineParts();
    if (!this.active || this.disposed) return;
    logDetachedRejection(
      this.run('engine', (signal) => this.readers.engineReading(signal)),
      'monitor: poll a metric',
    );
    logDetachedRejection(
      this.run('hardware', (signal) => this.readers.hardwareReading(signal)),
      'monitor: poll a metric',
    );
    logDetachedRejection(
      this.run('cpu', (signal) => this.readers.cpuReading(signal)),
      'monitor: poll a metric',
    );
    logDetachedRejection(
      this.run('ups', (signal) => this.readers.upsReading(signal)),
      'monitor: poll a metric',
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeCaptures?.();
    this.unsubscribeCaptures = undefined;
    this.unsubscribeOutput?.();
    this.unsubscribeOutput = undefined;
    this.liveOutput.reset();
    this.capturing = false;
    this.stop();
    this.cloud.dispose();
  }

  clear(): void {
    const model = this.shown();
    if (!model) return;
    if (isCloudModel(model)) {
      // A cloud model keeps only its cloud entry and its speed graph: those start again.
      this.cloud.clear(model.name);
      this.readers.resetCloudHistory();
      this.options.post(this.readers.assemble(model));
      return;
    }
    const endpoint = this.readers.strataEndpoint(model);
    if (endpoint) {
      // Forge's own CPU sparklines start again here too; the engine's are reset by the server below.
      this.readers.resetStrataSensors();
      // The totals the page shows are the server's, so the server has to start them
      // again; then one poll at once, so the page repaints with the reset numbers.
      const secretName = model.api_key_secret;
      logDetachedRejection(
        (async (): Promise<void> => {
          try {
            const secret = secretName ? await this.options.getSecret(secretName) : undefined;
            const result = await resetStrataMetrics(endpoint, secret, this.fetchImpl);
            if (!result.ok) this.readers.setClearError(result.message);
          } catch (error: unknown) {
            this.readers.setClearError(error instanceof Error ? error.message : String(error));
          } finally {
            logDetachedRejection(
              this.run('engine', (signal) => this.readers.engineReading(signal)),
              'monitor: poll the engine metric',
            );
          }
        })(),
        'monitor: reset the engine metrics',
      );
      return;
    }
    // A llama.cpp engine keeps nothing: the rings here are the totals and the graphs.
    this.readers.resetTotals();
    const assembled = this.readers.assemble(model);
    this.readers.stampClearError(assembled);
    this.options.post(assembled);
  }

  diagnostics(): { timers: number; controllers: AbortController[]; capturing: boolean } {
    return {
      timers: this.timers.size,
      controllers: [...this.controllers.values()],
      capturing: this.capturing,
    };
  }
}

export function createMonitorPollers(options: MonitorPollerOptions): MonitorPollers {
  return new MonitorPollerRunner(options);
}

/**
 * The model the panel shows: the serving model first, the active one among equals.
 * An external engine stopped outside Forge stays "loaded" as unknown.
 */
export function shownModel(
  options: MonitorPollerOptions,
  config: ForgeConfig,
): ModelConfig | undefined {
  const loaded = config.models
    .map((model) => mergeGroupsIntoModel(config, model))
    .filter((model) => options.pool.isConfirmedLoaded(model.name));
  if (!loaded.length) return undefined;
  const ready = loaded.filter((model) => options.pool.isModelReady(model.name));
  if (ready.length) {
    return ready.find((model) => model.name === config.active_model) ?? ready[0];
  }
  return loaded.find((model) => model.name === config.active_model) ?? loaded[0];
}

/** Picker order for local engines: by port ascending, no port last, ties by display name. */
function comparePickerEntries(a: MonitorModelEntry, b: MonitorModelEntry): number {
  if (a.port !== b.port) {
    if (a.port === null) return 1;
    if (b.port === null) return -1;
    return a.port - b.port;
  }
  return a.displayName.localeCompare(b.displayName);
}

/** The name the header and the picker show: the config's `display_name` when the
 *  owner set one, the config name otherwise (the pattern every other surface uses). */
function displayNameOf(model: ModelConfig): string {
  return model.display_name?.trim() || model.name;
}

/** The port of an endpoint or base URL, for the header's `:<port>` (F4). Null when
 *  there is no address to read one from. */
function portOfUrl(url: string | undefined): number | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.port) return Number(parsed.port);
    return parsed.protocol === 'https:' ? 443 : 80;
  } catch {
    return null;
  }
}
