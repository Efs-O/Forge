import type { ForgeConfig, ModelConfig } from '../config/types';
import type { IBackendPool } from '../backend/BackendPool';
import type { ControlStats } from '../backend/controlStats';
import { resetStrataMetrics } from './strataStats';
import { createMonitorReaders } from './monitorReaders';
import { subscribeRequestCaptures, subscribeRequestOutput } from '../sessions/requestStats';
import type { RequestCapture } from '../sessions/requestStats';
import { createLiveOutput, type LiveOutput } from './liveOutput';
import { localDay } from '../sessions/requestStatsDayTotals';
import type { GpuInfo } from '../system/systemProbes';
import type { MetricsDocument, MonitorModelsSnapshot } from './monitorTypes';
import { NOTHING_LOADED } from './monitorTypes';
import { logDetachedRejection } from '../util/detachedPromise';
import { isCloudModel } from '../llm/ModelRouteClassifier';
import type { CloudBlock } from './cloudState';
import { createCloudPicker, type CloudPicker } from './cloudPicker';
import { MonitorModelSelection } from './monitorModelSelection';

/** How often the panel's reading is refreshed: Strata's own page asks once a second.
 *  A reading that outlives its tick cannot stack a second one on the same source —
 *  `run` returns while the previous one of that kind is still in flight. */
const ENGINE_POLL_MS = 1000;
/** The readings that are not needed at the speed of the numbers beside them. */
const SLOW_POLL_MS = 5000;
/** The Monitor's own residency probe: the sidebar's cadence (`ResidencyPoller`). Not on the
 *  slow poll: a hand-started external engine must be confirmed while the panel is open. */
const RESIDENCY_POLL_MS = 10_000;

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
 * which document reaches the page, and the Clear button. Which model is shown, and what
 * the picker lists, is `monitorModelSelection.ts`.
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
  /** Streamed output of Forge's own requests: the live speed and the Follow active hold. */
  private readonly liveOutput: LiveOutput = createLiveOutput(() => Date.now());
  private unsubscribeOutput: (() => void) | undefined;
  /** The cloud models' memory and its expiry clock: entries live for 15 minutes after their
   *  last `ok` request. */
  private readonly cloud: CloudPicker;
  /** The shown model, the picker's list and the Follow active choice. */
  private readonly selection: MonitorModelSelection;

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
        this.selection.dropStalePick();
        this.options.onModelsChanged?.();
      },
    });
    this.selection = new MonitorModelSelection(options, this.cloud, this.liveOutput);
    this.readers = createMonitorReaders({
      ...options,
      fetchImpl: this.fetchImpl,
      shown: () => this.selection.shown(),
      cloudBlock: (model: ModelConfig): CloudBlock => this.selection.cloudBlockFor(model),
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

  /** One finished request: the table takes every one. A cloud model's entry takes an `ok`
   *  one; a request-only model (a local Ollama model) is listed by its request time, with no
   *  cloud block. A view on that model gets a fresh document at once. */
  private onCapture(capture: RequestCapture): void {
    const model = this.selection.configModel(capture.model);
    this.readers.record(capture, { clientDecode: model !== undefined && isCloudModel(model) });
    if (!model) return;
    if (this.selection.isRequestOnly(model)) {
      this.selection.noteRequest(model.name);
    } else if (!isCloudModel(model) || !this.cloud.record(capture, model.name)) {
      return;
    }
    this.options.onModelsChanged?.();
    const shown = this.selection.shown();
    if (shown && shown.name === model.name) this.options.post(this.readers.assemble(shown));
  }

  /** The picker's list, the effective pick and the shown model's header info (F4). */
  models(): MonitorModelsSnapshot {
    return this.selection.models();
  }

  private async run(
    key: string,
    read: (signal: AbortSignal) => Promise<MetricsDocument | undefined>,
  ): Promise<void> {
    if (!this.active || this.disposed || this.controllers.has(key)) return;
    const controller = new AbortController();
    this.controllers.set(key, controller);
    const modelAtStart = this.selection.shown()?.name;
    try {
      const metrics = await read(controller.signal);
      if (!metrics || controller.signal.aborted || !this.active || this.disposed) return;
      // The reading was taken for a model the page no longer shows (the pick moved while
      // it was in flight): posting it would put the wrong model's numbers on screen.
      if (this.selection.shown()?.name !== modelAtStart) return;
      if (metrics === NOTHING_LOADED) {
        if (this.nothingLoadedPosted) return;
        this.nothingLoadedPosted = true;
      } else {
        // A real reading replaced the empty state, so a later unload has to be able to
        // announce itself again: without this the second unload is swallowed and the
        // page keeps the second model's numbers forever.
        this.nothingLoadedPosted = false;
      }
      if (modelAtStart) this.selection.noteEngineWork(modelAtStart, metrics);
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
    const before = this.selection
      .loadedMonitorableModels()
      .map((model) => model.name)
      .join(',');
    await this.options.pool.refreshExternalResidency();
    if (!this.active || this.disposed) return;
    if (
      this.selection
        .loadedMonitorableModels()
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
    const model = this.selection.shown();
    if (!model) return;
    if (isCloudModel(model)) {
      // A cloud model keeps only its cloud entry and its speed graph: those start again.
      this.cloud.clear(model.name);
      this.readers.resetCloudHistory();
      this.readers.resetRequests(model.name);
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
    this.readers.resetTotals(model.name);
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
