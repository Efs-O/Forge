import * as os from 'os';
import type { ForgeConfig, ModelConfig } from '../config/types';
import type { IBackendPool } from '../backend/BackendPool';
import type { ControlStats } from '../backend/controlStats';
import { isManagedExternalModel } from '../backend/ExternalModelServers';
import { isLocalStrataEngine, isStrataEngine } from '../llm/strataLane';
import { isCloudModel } from '../llm/ModelRouteClassifier';
import { readStrataMetrics } from './strataStats';
import { arrayMax } from '../util/arrayMax';
import { readLlamaStats } from './llamaServerStats';
import { createLlamaDecodeRate, type LlamaDecodeRate } from './llamaDecodeRate';
import { isForgeLlama, isLlamaModel, isMachineModel } from './monitorModelKinds';
import { readLhmCpuStats } from './lhmCpuStats';
import { readNutStats } from './nutClient';
import { createCpuLoadSampler, describeProbeFailure, probeGpus } from '../system/systemProbes';
import { getLogger } from '../util/logger';
import type { CpuLoadSampler, GpuInfo } from '../system/systemProbes';
import { buildLlamaMetrics, upsBlock } from './llamaMetricsShape';
import { createMetricsHistory, type MetricsHistory } from './metricsHistory';
import { createRequestRing, type RecordOptions, type RequestRing } from './monitorRequestRing';
import type { RequestCapture } from '../sessions/requestStats';
import type { CloudBlock } from './cloudState';
import type { LiveSpeed } from './liveOutput';
import type {
  CpuStats,
  GpuProbeResult,
  MetricsDocument,
  SlotStats,
  UpsStats,
} from './monitorTypes';
import { NOTHING_LOADED, noStatsReaderMessage } from './monitorTypes';

/** A dead LibreHardwareMonitor must not cost a connection attempt every tick. */
const CPU_RETRY_MS = 30_000;
/** How long a good CPU reading may be shown: through slow answers, or after the panel was hidden. */
const CPU_KEEP_MS = 60_000;

/** What the Monitor panel needs from the app in order to read every source. */
export interface MonitorReaderSources {
  getConfig: () => ForgeConfig;
  pool: IBackendPool;
  getStats: () => ControlStats;
  getSecret: (name: string) => Promise<string | undefined>;
  /** Overridable so a test never spawns `nvidia-smi` or opens a socket. */
  probeGpus?: ((signal: AbortSignal) => Promise<GpuInfo[]>) | undefined;
  fetchImpl: typeof fetch;
  /** The model the panel shows, or undefined when nothing loaded can be read. */
  shown: () => ModelConfig | undefined;
  /** The `cloud` block for a cloud model: its figures, or empty ones when it has none. */
  cloudBlock: (model: ModelConfig) => CloudBlock;
  /** A cloud model's live speed from its streamed output, or undefined when none runs. */
  liveOutput: (model: ModelConfig) => LiveSpeed | undefined;
}

/** What the last reading of each source gave, kept between polls so one document can be
 *  assembled whenever any one of them changes. */
interface ReadingParts {
  gpu?: GpuProbeResult | undefined;
  cpu?: CpuStats | undefined;
  /** Host CPU busy percent, sampled once per hardware tick (see `hardwareReading`). */
  cpuPercent?: number | null | undefined;
  ups?: UpsStats | undefined;
  slots?: SlotStats | undefined;
  /** The live decode speed from `/slots` (`llamaDecodeRate.ts`), or null when idle. */
  decodeTokS?: number | null | undefined;
  prometheus?: Record<string, number> | undefined;
  engineError?: string | undefined;
}

/** A sensor reading as a history sample: its number, or a gap. */
const numberOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/**
 * The four readings the Monitor panel builds one document from: the engine's own
 * numbers, the cards, the CPU sensors and the UPS. Each writes its own part and
 * hands back the document assembled from whatever every source answered, so a
 * slow source never blanks out the fast ones. The rings for the request table and
 * the graph history live here, because the totals the page shows are made of them.
 */
class MonitorSourceReaders {
  private readonly parts: ReadingParts = {};
  private readonly history: MetricsHistory = createMetricsHistory();
  /** The cloud view's own speed graph: one sample per engine tick, of the shown cloud model. */
  private readonly cloudHistory: MetricsHistory = createMetricsHistory();
  /** A local Strata engine's CPU sparklines: one sample per engine reading, for the series
   *  the engine's own history lacks (`fillLocalStrata`). Kept across a switch between
   *  models (same machine), as `history` is on the llama.cpp path; Clear resets it. */
  private readonly strataSensorHistory: MetricsHistory = createMetricsHistory();
  private cloudHistoryModel: string | undefined;
  private readonly requests: RequestRing = createRequestRing();
  private readonly cpuSampler: CpuLoadSampler = createCpuLoadSampler();
  private cpuRetryAt = 0;
  private cpuReadAt = 0;
  /** The llama.cpp speed from `/slots` deltas (F13); reset with the shown model. */
  private readonly decodeRate: LlamaDecodeRate = createLlamaDecodeRate();
  /** The model whose graphs and decode speed are on screen (F19). */
  private shownName: string | undefined;
  private clearError: string | undefined;
  /** GPU probe failure messages already logged: each distinct message logs once, not every tick. */
  private readonly loggedGpuErrors = new Set<string>();

  constructor(private readonly sources: MonitorReaderSources) {}

  async engineReading(signal: AbortSignal): Promise<MetricsDocument | undefined> {
    const model = this.sources.shown();
    if (!model) return NOTHING_LOADED;
    this.followShown(model.name);
    // A cloud model has no engine to ask: its numbers are the ones Forge recorded, and its
    // live speed is the one its streamed output gives (one graph sample per tick).
    if (isCloudModel(model)) {
      this.sampleCloudHistory(model);
      return this.assemble(model);
    }
    if (isStrataEngine(model) && model.endpoint) {
      return this.strataReading(model, model.endpoint, signal);
    }
    if (!isLlamaModel(model)) {
      if (isManagedExternalModel(model)) {
        return { error: noStatsReaderMessage(model.name), blank: true };
      }
      if (!isMachineModel(this.sources.getConfig(), model)) return undefined;
      // A model with no engine reader (a local Ollama model): its machine cards and Forge's
      // request data, and the page says that is all there is.
      return {
        ...this.assemble(model),
        notice: `No live engine stats for ${model.name} — machine and Forge request data only`,
      };
    }
    return this.llamaReading(model, signal);
  }

  /** The engine's numbers passed through from a Strata server. The Forge card reads the
   *  `forge` block: a Strata server builds it from Forge's own session logs, and one that
   *  does not answer with it gets Forge's live numbers instead. */
  private async strataReading(
    model: ModelConfig,
    endpoint: string,
    signal: AbortSignal,
  ): Promise<MetricsDocument> {
    const secret = model.api_key_secret
      ? await this.sources.getSecret(model.api_key_secret)
      : undefined;
    const metrics = await readStrataMetrics(endpoint, secret, signal, this.sources.fetchImpl);
    if (!metrics.error && metrics.forge === undefined) metrics.forge = this.sources.getStats();
    if (isLocalStrataEngine(model) && !metrics.error) this.fillLocalStrata(metrics);
    this.stampClearError(metrics);
    return metrics;
  }

  /** What Forge fills into a local Strata engine's document: the CPU sensors, the UPS (a
   *  Lean engine sends `ups: null`), and the CPU sparklines when the engine has no series. */
  private fillLocalStrata(metrics: MetricsDocument): void {
    fillCpuSensors(metrics, this.freshCpu());
    if (metrics.ups == null) {
      const ups = upsBlock(this.parts.ups);
      if (ups) metrics.ups = ups;
    }
    const hardware = metrics.hardware;
    this.strataSensorHistory.push({
      cpu_temp: numberOrNull(hardware?.cpu_temp),
      measured_power: numberOrNull(hardware?.measured_power),
    });
    if (!hardware) return;
    const history = metrics.history ?? {};
    const sensors = this.strataSensorHistory.snapshot();
    for (const key of ['cpu_temp', 'measured_power'] as const) {
      if (history[key] === undefined) history[key] = sensors[key];
    }
    metrics.history = history;
  }

  /** Slots and Prometheus counters from a llama.cpp server, then the document shaped
   *  from everything the sources have answered. */
  private async llamaReading(
    model: ModelConfig,
    signal: AbortSignal,
  ): Promise<MetricsDocument | undefined> {
    const base = llamaBaseUrl(this.sources, model);
    if (!base) return undefined;
    const read = await readLlamaStats(base, signal, this.sources.fetchImpl);
    if (signal.aborted) return undefined;
    this.parts.slots = read.slots;
    this.parts.prometheus = read.metrics;
    this.parts.engineError = read.error;
    this.parts.decodeTokS = this.decodeRate.next(read.slots, Date.now());
    this.sampleHistory();
    return this.assemble(model);
  }

  async hardwareReading(signal: AbortSignal): Promise<MetricsDocument | undefined> {
    const model = this.sources.shown();
    if (!model) return NOTHING_LOADED;
    if (!isMachineModel(this.sources.getConfig(), model)) return undefined;
    try {
      this.parts.gpu = { gpus: await (this.sources.probeGpus ?? probeGpus)(signal) };
    } catch (error: unknown) {
      // A machine without nvidia-smi, or with a driver that will not answer: the cards stay
      // hidden, the reason is stored as gpu.error, and the log gets each distinct reason once.
      const message = describeProbeFailure(error);
      if (!this.loggedGpuErrors.has(message)) {
        this.loggedGpuErrors.add(message);
        getLogger().warn(`[monitor] GPU probe failed: ${message}`);
      }
      this.parts.gpu = { gpus: [], error: message };
    }
    // The CPU sampler is stateful: one sample per tick, here, for every reader to reuse.
    this.parts.cpuPercent = this.cpuSampler.sample();
    return this.assemble(model);
  }

  /** The CPU sensors. For a Strata engine they only update the stored reading, which
   *  `strataReading` merges into the server's own document; nothing is posted here. */
  async cpuReading(signal: AbortSignal): Promise<MetricsDocument | undefined> {
    const model = this.sources.shown();
    const url = this.sources.getConfig().monitor?.cpu;
    if (!model) return NOTHING_LOADED;
    const strata = isLocalStrataEngine(model);
    if (!(strata || isMachineModel(this.sources.getConfig(), model)) || !url) return undefined;
    if (Date.now() < this.cpuRetryAt) return undefined;
    try {
      this.parts.cpu = await readLhmCpuStats(url, signal, this.sources.fetchImpl);
      this.cpuReadAt = Date.now();
    } catch (error: unknown) {
      // Hiding the panel aborts the read in flight. That is not a broken sensor: keep the
      // last reading and do not park the reader, or the panel comes back to
      // "This operation was aborted" for 30 s. A real failure still counts here.
      if (signal.aborted) return undefined;
      this.noteCpuFailure(error);
    }
    return strata ? undefined : this.assemble(model);
  }

  /** The last CPU reading, or undefined once it is too old to stand for the machine now. */
  private freshCpu(): CpuStats | undefined {
    return Date.now() - this.cpuReadAt < CPU_KEEP_MS ? this.parts.cpu : undefined;
  }

  /** A slow answer means a busy machine, not a missing sensor: the last reading stays until
   *  `freshCpu` drops it, and the next tick asks again. Any other failure blanks the values
   *  and backs off. */
  private noteCpuFailure(error: unknown): void {
    if (error instanceof Error && error.name === 'TimeoutError') return;
    this.cpuRetryAt = Date.now() + CPU_RETRY_MS;
    this.parts.cpu = {
      tempC: null,
      powerW: null,
      clockMhz: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  async upsReading(signal: AbortSignal): Promise<MetricsDocument | undefined> {
    const model = this.sources.shown();
    const spec = this.sources.getConfig().monitor?.ups;
    if (!model) return NOTHING_LOADED;
    // A local Strata engine gets the UPS through `strataReading`, like its CPU sensors.
    const strata = isLocalStrataEngine(model);
    if (!(strata || isMachineModel(this.sources.getConfig(), model)) || !spec) return undefined;
    try {
      this.parts.ups = await readNutStats(spec, signal);
    } catch (error: unknown) {
      this.parts.ups = {
        values: {},
        error: error instanceof Error ? error.message : String(error),
      };
    }
    return strata ? undefined : this.assemble(model);
  }

  /** A Forge finished request, for the table and the totals. */
  record(capture: RequestCapture, options?: RecordOptions): void {
    this.requests.record(capture, options);
  }

  /** The document assembled from whatever every source has answered so far. A cloud
   *  model gets the machine parts, its own request rows and the cloud card's block, and
   *  never an engine's parts. Every reader goes through here, so a machine reading can
   *  never post a cloud model's page without its `cloud` block. */
  assemble(model: ModelConfig): MetricsDocument {
    this.followShown(model.name);
    const cloud = isCloudModel(model);
    const document = buildLlamaMetrics({
      model: model.name,
      contextLimit: model.num_ctx,
      slots: cloud ? undefined : this.parts.slots,
      prometheus: cloud ? undefined : this.parts.prometheus,
      engineError: cloud ? undefined : this.parts.engineError,
      gpu: this.parts.gpu,
      cpu: this.freshCpu(),
      cpuPercent: this.parts.cpuPercent,
      decodeTokS: this.parts.decodeTokS,
      ups: this.parts.ups,
      forge: this.sources.getStats(),
      history: cloud ? this.cloudHistory : this.history,
      requests: this.requests,
      // Every non-Strata model's rows and totals are its own (F14); a Strata engine's
      // document keeps the server's totals and rows, which this host does not shape.
      requestModel: isStrataEngine(model) ? undefined : model.name,
    });
    if (cloud) {
      document.cloud = this.sources.cloudBlock(model);
      const speed = this.sources.liveOutput(model);
      // Estimated: providers send usage only when a reply ends, so the page marks it "≈".
      if (speed) {
        document.live = {
          state: 'generating',
          tok_s: speed.tokPerSec,
          generated: speed.generated,
          running: speed.running,
          estimated: true,
        };
      }
    }
    return document;
  }

  /** One sample of the cloud speed graph per engine tick. The graph starts again when the
   *  shown cloud model changes. */
  private sampleCloudHistory(model: ModelConfig): void {
    if (this.cloudHistoryModel !== model.name) {
      this.cloudHistory.reset();
      this.cloudHistoryModel = model.name;
    }
    this.cloudHistory.push({ tok_s: this.sources.liveOutput(model)?.tokPerSec ?? null });
  }

  /** The Strata endpoint whose totals a Clear has to reset, or undefined when the
   *  shown model keeps its totals here. */
  strataEndpoint(model: ModelConfig): string | undefined {
    return isStrataEngine(model) ? model.endpoint : undefined;
  }

  /** Remember that a Clear could not reset the totals, for the next reading. */
  setClearError(message: string): void {
    this.clearError = message;
  }

  /** Stamp the document with that failure, if there is one, and forget it. */
  stampClearError(document: MetricsDocument): void {
    if (this.clearError === undefined) return;
    document.clear_error = this.clearError;
    this.clearError = undefined;
  }

  /** Clear one model's request rows and totals in the ring (F4): its own marker only. */
  resetRequests(model: string): void {
    this.requests.reset(model);
  }

  /** A llama.cpp engine keeps nothing: the rings here are the totals and the graphs. */
  resetTotals(model: string): void {
    this.resetRequests(model);
    this.history.reset();
    this.strataSensorHistory.reset();
    this.resetCloudHistory();
  }

  /** Start a local Strata engine's CPU sparklines again (its Clear resets the engine's own). */
  resetStrataSensors(): void {
    this.strataSensorHistory.reset();
  }

  /** Start the cloud view's speed graph again. */
  resetCloudHistory(): void {
    this.cloudHistory.reset();
    this.cloudHistoryModel = undefined;
  }

  /** Clear engine-specific reading parts so switching models never reuses stale engine data. */
  resetEngineParts(): void {
    this.parts.slots = undefined;
    this.parts.prometheus = undefined;
    this.parts.engineError = undefined;
  }

  /** A new shown model starts the llama.cpp graphs and the decode speed from nothing (F19),
   *  so one model's samples never sit in another's graph. */
  private followShown(name: string): void {
    if (this.shownName === name) return;
    this.shownName = name;
    this.history.reset();
    this.decodeRate.reset();
    this.parts.decodeTokS = undefined;
  }

  /** One history sample per engine tick, whatever each source managed to answer. */
  private sampleHistory(): void {
    const gpus = this.parts.gpu?.gpus ?? [];
    this.history.push({
      gpu_util: gpus.length ? mean(gpus.map((gpu) => gpu.utilizationPercent)) : null,
      gpu_mem_used: gpus.length ? sum(gpus.map((gpu) => gibibytes(gpu.memoryUsedMb))) : null,
      gpu_temp: gpus.length ? hottest(gpus.map((gpu) => gpu.temperatureC)) : null,
      gpu_power: gpus.length ? sum(gpus.map((gpu) => gpu.powerDrawW)) : null,
      cpu: this.parts.cpuPercent ?? null,
      ram_used: usedMemoryBytes(),
      tok_s: this.parts.decodeTokS ?? null,
      prefill_tok_s_mean: this.parts.prometheus?.['llamacpp:prompt_tokens_seconds'] ?? null,
      all_gpu_power: gpus.length ? sum(gpus.map((gpu) => gpu.powerDrawW)) : null,
      cpu_temp: this.freshCpu()?.tempC ?? null,
      cpu_power: this.freshCpu()?.powerW ?? null,
      gpus: gpus.map((gpu) => ({
        index: gpu.index,
        util: gpu.utilizationPercent,
        mem_used: gibibytes(gpu.memoryUsedMb),
        temp: gpu.temperatureC,
        power: gpu.powerDrawW,
      })),
    });
  }
}

export function createMonitorReaders(sources: MonitorReaderSources): MonitorSourceReaders {
  return new MonitorSourceReaders(sources);
}

/** Add what a local Strata document lacks from Forge's own CPU reading. Strata reports no clock, and
 *  it blanks temperature and power for 30 s whenever LibreHardwareMonitor takes over 0.5 s. */
function fillCpuSensors(metrics: MetricsDocument, cpu: CpuStats | undefined): void {
  const hardware = metrics.hardware;
  if (!hardware || !cpu) return;
  hardware.cpu_temp ??= cpu.tempC;
  hardware.cpu_power ??= cpu.powerW;
  hardware.cpu_clock ??= cpu.clockMhz;
  if (typeof hardware.all_gpu_power === 'number' && typeof hardware.cpu_power === 'number') {
    hardware.measured_power ??= hardware.all_gpu_power + hardware.cpu_power;
  }
}

/** Where to ask for slots and Prometheus counters, or undefined when the server has no
 *  address yet (a Forge-spawned one that is still starting). */
function llamaBaseUrl(sources: MonitorReaderSources, model: ModelConfig): string | undefined {
  if (isForgeLlama(model)) return sources.pool.modelBaseUrl(model.name) ?? undefined;
  return model.endpoint ? new URL(model.endpoint).origin : undefined;
}

const finite = (values: readonly (number | null | undefined)[]): number[] =>
  values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));

const sum = (values: readonly (number | null | undefined)[]): number | null => {
  const kept = finite(values);
  return kept.length ? kept.reduce((total, value) => total + value, 0) : null;
};

const mean = (values: readonly (number | null | undefined)[]): number | null => {
  const total = sum(values);
  return total === null ? null : total / finite(values).length;
};

const hottest = (values: readonly (number | null | undefined)[]): number | null => {
  const kept = finite(values);
  return kept.length ? arrayMax(kept) : null;
};

/** Used RAM, in bytes — the unit Strata's `hardware` and its history series use. */
function usedMemoryBytes(): number {
  return os.totalmem() - os.freemem();
}

/** `nvidia-smi` answers in MiB; the page's memory values are bytes. */
function gibibytes(mib: number | null | undefined): number | null {
  return mib === undefined || mib === null ? null : mib * 1048576;
}
