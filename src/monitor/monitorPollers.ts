import type { ForgeConfig, ModelConfig } from '../config/types';
import type { IBackendPool } from '../backend/BackendPool';
import type { ControlStats } from '../backend/controlStats';
import { resetStrataMetrics } from './strataStats';
import { createMonitorReaders } from './monitorReaders';
import { subscribeRequestCaptures } from '../sessions/requestStats';
import type { RequestCapture } from '../sessions/requestStats';
import { mergeGroupsIntoModel } from '../config/ConfigResolver';
import type { GpuInfo } from '../system/systemProbes';
import type { MetricsDocument } from './monitorTypes';
import { NOTHING_LOADED } from './monitorTypes';
import { logDetachedRejection } from '../util/detachedPromise';

/** How often the panel's reading is refreshed: Strata's own page asks once a second.
 *  A reading that outlives its tick cannot stack a second one on the same source —
 *  `run` returns while the previous one of that kind is still in flight. */
const ENGINE_POLL_MS = 1000;
/** The readings that are not needed at the speed of the numbers beside them. */
const SLOW_POLL_MS = 5000;

export interface MonitorPollerOptions {
  getConfig: () => ForgeConfig;
  pool: IBackendPool;
  getStats: () => ControlStats;
  getSecret: (name: string) => Promise<string | undefined>;
  post: (metrics: MetricsDocument) => void;
  /** Overridable so a test never spawns `nvidia-smi` or opens a socket. */
  probeGpus?: (signal: AbortSignal) => Promise<GpuInfo[]>;
  fetchImpl?: typeof fetch;
}

export interface MonitorPollers {
  start(): void;
  stop(): void;
  dispose(): void;
  /** The panel's Clear button: the totals start again, then the page repaints. */
  clear(): void;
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
 */
class MonitorPollerRunner implements MonitorPollers {
  private readonly timers = new Set<ReturnType<typeof setInterval>>();
  private readonly controllers = new Set<AbortController>();
  private readonly busy = new Set<string>();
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

  constructor(private readonly options: MonitorPollerOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.readers = createMonitorReaders({
      ...options,
      fetchImpl: this.fetchImpl,
      shown: (): ModelConfig | undefined => this.shown(),
    });
  }

  /** The model the panel shows, or undefined when nothing loaded can be read. */
  private shown(): ModelConfig | undefined {
    return shownModel(this.options, this.options.getConfig());
  }

  private async run(
    key: string,
    read: (signal: AbortSignal) => Promise<MetricsDocument | undefined>,
  ): Promise<void> {
    if (!this.active || this.disposed || this.busy.has(key)) return;
    this.busy.add(key);
    const controller = new AbortController();
    this.controllers.add(controller);
    try {
      const metrics = await read(controller.signal);
      if (!metrics || !this.active || this.disposed) return;
      if (metrics === NOTHING_LOADED) {
        if (this.nothingLoadedPosted) return;
        this.nothingLoadedPosted = true;
      } else {
        // A real reading replaced the empty state, so a later unload has to be able to
        // announce itself again: without this the second unload is swallowed and the
        // page keeps the second model's numbers forever.
        this.nothingLoadedPosted = false;
      }
      this.options.post(metrics);
    } catch (error: unknown) {
      // Hiding the panel cancels the read in flight. That is not a failed engine, so it
      // stays silent rather than putting the page in an error state.
      if (controller.signal.aborted || !this.active || this.disposed) return;
      this.options.post({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.controllers.delete(controller);
      this.busy.delete(key);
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
    // Forge's own finished requests feed the table and the totals. The subscription
    // outlives a hidden panel: the rows made while it was hidden are still there when
    // it comes back, and the ring's cap is what bounds it.
    this.unsubscribeCaptures ??= subscribeRequestCaptures((capture: RequestCapture) => {
      this.readers.record(capture);
    });
    this.capturing = true;
    this.poll('engine', ENGINE_POLL_MS, (signal) => this.readers.engineReading(signal));
    this.poll('hardware', ENGINE_POLL_MS, (signal) => this.readers.hardwareReading(signal));
    this.poll('cpu', ENGINE_POLL_MS, (signal) => this.readers.cpuReading(signal));
    this.poll('ups', SLOW_POLL_MS, (signal) => this.readers.upsReading(signal));
  }

  stop(): void {
    this.active = false;
    for (const timer of this.timers) clearInterval(timer);
    this.timers.clear();
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeCaptures?.();
    this.unsubscribeCaptures = undefined;
    this.capturing = false;
    this.stop();
  }

  clear(): void {
    const model = this.shown();
    if (!model) return;
    const endpoint = this.readers.strataEndpoint(model);
    if (endpoint) {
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
      controllers: [...this.controllers],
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
    .filter((model) => options.pool.isLoaded(model.name));
  if (!loaded.length) return undefined;
  const ready = loaded.filter((model) => options.pool.isModelReady(model.name));
  if (ready.length) {
    return ready.find((model) => model.name === config.active_model) ?? ready[0];
  }
  return loaded.find((model) => model.name === config.active_model) ?? loaded[0];
}
