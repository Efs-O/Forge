/** Builds the Monitor document for llama.cpp from available engine and host
 * metrics. Leave unavailable values absent; use null only for known gaps in a
 * history series.
 */
import * as os from 'os';
import { arrayMax } from '../util/arrayMax';
import type { ControlStats } from '../backend/controlStats';
import {
  requestStatsRow,
  type RequestCapture,
  type RequestOutcome,
} from '../sessions/requestStats';
import type { GpuInfo } from '../system/systemProbes';
import type {
  CpuStats,
  GpuProbeResult,
  MetricsDocument,
  SlotStats,
  UpsStats,
} from './monitorTypes';

/** Strata keeps 60 samples of every history series (`serve/telemetry.py`: `HISTORY = 60`);
 *  its sparklines are drawn for that many points. */
export const HISTORY_LENGTH = 60;
/** Strata keeps this many finished requests for the table and for "Show all"; Forge keeps
 *  the ones it made since the panel opened. */
export const REQUEST_RING_LENGTH = 150;

const MIB = 1048576;

type Numeric = number | null;

/** One card's readings in a history sample, in Strata's per-card key names. */
interface HistoryGpuSample {
  index: number;
  util?: Numeric | undefined;
  mem_used?: Numeric | undefined;
  temp?: Numeric | undefined;
  power?: Numeric | undefined;
  pcie_rx_mb?: Numeric | undefined;
}

/** One poll's readings, in Strata's history series names. A key left `undefined` never
 *  opens a series; a key set to `null` records a gap. */
interface HistorySample {
  gpu_util?: Numeric | undefined;
  gpu_mem_used?: Numeric | undefined;
  gpu_temp?: Numeric | undefined;
  gpu_power?: Numeric | undefined;
  gpu_pcie_rx_mb?: Numeric | undefined;
  gpu_pcie_tx_mb?: Numeric | undefined;
  cpu?: Numeric | undefined;
  ram_used?: Numeric | undefined;
  disk_read_mb?: Numeric | undefined;
  tok_s?: Numeric | undefined;
  prefill_tok_s_mean?: Numeric | undefined;
  all_gpu_power?: Numeric | undefined;
  cpu_temp?: Numeric | undefined;
  cpu_power?: Numeric | undefined;
  measured_power?: Numeric | undefined;
  gpus?: HistoryGpuSample[] | undefined;
}

export interface MetricsHistory {
  push(sample: HistorySample): void;
  /** Strata's `history` key: every series that has a source, oldest first. */
  snapshot(): Record<string, unknown>;
  /** Forget every sample — the Monitor's Clear starts the graphs again. */
  reset(): void;
  length(): number;
}

const SERIES_KEYS = [
  'gpu_util',
  'gpu_mem_used',
  'gpu_temp',
  'gpu_power',
  'gpu_pcie_rx_mb',
  'gpu_pcie_tx_mb',
  'cpu',
  'ram_used',
  'disk_read_mb',
  'tok_s',
  'prefill_tok_s_mean',
  'all_gpu_power',
  'cpu_temp',
  'cpu_power',
  'measured_power',
] as const;

const GPU_SERIES_KEYS = ['util', 'mem_used', 'temp', 'power', 'pcie_rx_mb'] as const;

/**
 * The host's side of Strata's history ring: one sample per poll, oldest dropped past
 * `cap`. It lives in memory only — a panel that is hidden stops polling, and a panel that
 * is disposed loses the ring with it (see the plan's lifecycle ledger).
 */
export function createMetricsHistory(cap: number = HISTORY_LENGTH): MetricsHistory {
  const series = new Map<string, Numeric[]>();
  const perGpu = new Map<string, Map<string, Numeric[]>>();
  let samples = 0;

  const append = (list: Numeric[], value: Numeric): void => {
    list.push(value);
    if (list.length > cap) list.splice(0, list.length - cap);
  };
  /** A series that starts late is backfilled with gaps so every series in one document
   *  stays the same length: the sparkline draws by index. */
  const openSeries = (): Numeric[] => {
    const list: Numeric[] = [];
    for (let i = Math.min(cap, samples) - 1; i > 0; i--) list.push(null);
    return list;
  };

  return {
    push(sample: HistorySample): void {
      samples += 1;
      for (const key of SERIES_KEYS) {
        const value = sample[key];
        if (value === undefined) continue;
        let list = series.get(key);
        if (!list) {
          list = openSeries();
          series.set(key, list);
        }
        append(list, value);
      }
      const seen = new Set<string>();
      for (const gpu of sample.gpus ?? []) {
        const index = String(gpu.index);
        seen.add(index);
        let card = perGpu.get(index);
        if (!card) {
          card = new Map();
          perGpu.set(index, card);
        }
        for (const key of GPU_SERIES_KEYS) {
          const value = gpu[key];
          let list = card.get(key);
          if (!list) {
            // A card never says `util` at all (a driver that will not answer) opens no
            // series, so the card draws nothing instead of a flat line of zeros.
            if (value === undefined || value === null) continue;
            list = openSeries();
            card.set(key, list);
          }
          append(list, value ?? null);
        }
      }
      // A card that vanished between polls keeps its place rather than shifting the rest.
      for (const [index, card] of perGpu) {
        if (seen.has(index)) continue;
        for (const list of card.values()) append(list, null);
      }
    },
    snapshot(): Record<string, unknown> {
      const out: Record<string, unknown> = {};
      for (const [key, list] of series) out[key] = [...list];
      if (perGpu.size) {
        const gpus: Record<string, Record<string, Numeric[]>> = {};
        for (const [index, card] of perGpu) {
          gpus[index] = Object.fromEntries([...card].map(([key, list]) => [key, [...list]]));
        }
        out.gpus = gpus;
      }
      return out;
    },
    reset(): void {
      series.clear();
      perGpu.clear();
      samples = 0;
    },
    length: () => samples,
  };
}

/** One row of the page's Recent requests table, in Strata's key names. */
interface MonitorRequestRow {
  id: number;
  /** The model the request was made to (the config name), so a cloud model's view can
   *  show only its own rows. */
  model: string;
  /** Seconds since the epoch, as Strata's `time`. */
  time: number;
  /** One of Strata's table words: stop, length, cancel, disconnect, error, timeout. */
  finish: string;
  duration_s?: number;
  prompt_tokens?: number;
  reused?: number;
  output_tokens?: number;
  prompt_ms?: number;
  decode_ms?: number;
  /** Set when `decode_ms` is the client clock's span (a cloud request with no engine timing). */
  decode_source?: 'client';
  decode_tok_s?: number;
  hit_rate?: number;
  first_engine_token_s?: number;
  drafts_offered?: number;
  drafts_accepted?: number;
  /** What the provider charged for the request, when it reported a price. */
  cost_usd?: number;
}

/** Strata's own words for how a request ended; anything the engine reports that is not
 *  one of these falls back to the outcome mapping below. */
const FINISH_WORDS = new Set(['stop', 'length', 'cancel', 'disconnect', 'error', 'timeout']);

const FINISH_BY_OUTCOME: Record<RequestOutcome, string> = {
  ok: 'stop',
  error: 'error',
  aborted: 'cancel',
  truncated: 'length',
};

export interface RecordOptions {
  /** A cloud model: the provider sends no engine timings, so decode time is measured on the
   *  client clock, from the first token to the end of the request. */
  clientDecode?: boolean;
}

export interface RequestRing {
  record(capture: RequestCapture, options?: RecordOptions): void;
  /** Newest first, which is how Strata orders `requests` (its `requests[0]` is the last).
   *  With a model name, only the rows made to that model. */
  rows(model?: string): MonitorRequestRow[];
  kept(model?: string): number;
  /** The `totals` block: sums over the kept rows, since this ring opened or was cleared.
   *  With a model name, the sums over that model's rows only. */
  totals(model?: string): Record<string, unknown>;
  /** Forget the rows and start the totals again — the Monitor's Clear. */
  reset(): void;
  /** True once Clear has run, so the page can label the totals "since clear". */
  wasReset(): boolean;
}

const round = (value: number, digits: number): number => Number(value.toFixed(digits));

/**
 * Forge's own finished requests, kept in memory for the page's table and its totals.
 *
 * `requestStatsRow` does the provider key mapping rather than a table of our own: it is
 * the same mapping the session log's `request_stats` rows use, so a provider that changes
 * what it reports changes here and there in one place.
 */
export function createRequestRing(
  cap: number = REQUEST_RING_LENGTH,
  now: () => number = () => Date.now(),
): RequestRing {
  const rows: MonitorRequestRow[] = [];
  let nextId = 1;
  let sinceSeconds = now() / 1000;
  let cleared = false;

  return {
    record(capture: RequestCapture, options: RecordOptions = {}): void {
      const measure = measureRequest(capture, options.clientDecode === true);
      rows.push({
        id: nextId++,
        model: capture.model,
        time: measure.stats.timestamp_ms / 1000,
        finish: finishWord(measure.stats),
        ...tokenColumns(measure),
        ...timingColumns(measure),
        ...throughputColumns(measure),
        ...draftColumns(measure),
        ...costColumns(measure),
      });
      if (rows.length > cap) rows.splice(0, rows.length - cap);
    },
    rows(model?: string): MonitorRequestRow[] {
      const copy = scopedRows(rows, model);
      copy.reverse();
      return copy;
    },
    kept: (model?: string) => scopedRows(rows, model).length,
    totals(model?: string): Record<string, unknown> {
      const kept = scopedRows(rows, model);
      const sum = (list: MonitorRequestRow[], value: (row: MonitorRequestRow) => number): number =>
        list.reduce((total, row) => total + (value(row) || 0), 0);
      // The run average pairs a row's output with its decode time, so only a row whose decode_ms
      // is counted adds to either sum. Without a model the rows are every model's, so a cloud
      // row's client-clock decode time is left out; a single model's rows all count when timed.
      const timed = kept.filter(
        (row) =>
          row.decode_ms !== undefined && (model !== undefined || row.decode_source !== 'client'),
      );
      return {
        since: sinceSeconds,
        requests: kept.length,
        prompt_tokens: sum(kept, (row) => row.prompt_tokens ?? 0),
        reused: sum(kept, (row) => row.reused ?? 0),
        output_tokens: sum(kept, (row) => row.output_tokens ?? 0),
        // The run average's numerator: the output of the timed rows, the ones decode_ms counts.
        decode_output_tokens: sum(timed, (row) => row.output_tokens ?? 0),
        prompt_ms: sum(kept, (row) => row.prompt_ms ?? 0),
        decode_ms: sum(timed, (row) => row.decode_ms ?? 0),
        drafts_offered: sum(kept, (row) => row.drafts_offered ?? 0),
        drafts_accepted: sum(kept, (row) => row.drafts_accepted ?? 0),
      };
    },
    reset(): void {
      rows.length = 0;
      sinceSeconds = now() / 1000;
      cleared = true;
    },
    wasReset: () => cleared,
  };
}

/** The kept rows, or only those made to one model. */
function scopedRows(rows: readonly MonitorRequestRow[], model?: string): MonitorRequestRow[] {
  return model === undefined ? [...rows] : rows.filter((row) => row.model === model);
}

/** What one request measured. Several columns read the same number and the provider's
 *  own keys do not always carry it, so each is derived once here: the token counts fall
 *  back to llama-server's slot counters, which report the same work in their own units. */
interface RequestMeasure {
  stats: ReturnType<typeof requestStatsRow>;
  prompt: number | undefined;
  reused: number | undefined;
  output: number | undefined;
  promptMs: number | undefined;
  decodeMs: number | undefined;
  /** 'client' when `decodeMs` is the client clock's span, not the engine's. */
  decodeSource: 'client' | undefined;
}

/**
 * What one request measured. A cloud request (`clientDecode`) with no engine decode time
 * takes its decode span from the client clock, the same span `cloudState` measures tok/s
 * over; an engine's own `predicted_ms` always wins.
 */
function measureRequest(capture: RequestCapture, clientDecode: boolean): RequestMeasure {
  const stats = requestStatsRow(capture.stats, capture.model, capture.sentAtMs);
  const server = stats.server;
  const clientSpan =
    clientDecode && server?.predicted_ms === undefined ? clientDecodeMs(stats.client) : undefined;
  return {
    stats,
    prompt:
      stats.prompt_tokens ??
      (server?.prompt_n !== undefined ? server.prompt_n + (server.cache_n ?? 0) : undefined),
    reused: stats.cached_tokens ?? server?.cache_n,
    output: stats.completion_tokens ?? server?.predicted_n,
    promptMs: server?.prompt_ms,
    decodeMs: server?.predicted_ms ?? clientSpan,
    decodeSource: clientSpan === undefined ? undefined : 'client',
  };
}

/** From the first token to the end, or undefined when either time is missing or the
 *  request ended at its first token. */
function clientDecodeMs(client: { first_token_ms?: number; total_ms: number }): number | undefined {
  const first = client.first_token_ms;
  return first !== undefined && client.total_ms > first ? client.total_ms - first : undefined;
}

/** How the request ended, in the word the page shows for it. */
function finishWord(stats: ReturnType<typeof requestStatsRow>): string {
  return stats.finish_reason && FINISH_WORDS.has(stats.finish_reason)
    ? stats.finish_reason
    : FINISH_BY_OUTCOME[stats.outcome];
}

/** The token columns: how much the request read, how much of that the cache already
 *  held, and how much came out. */
function tokenColumns(measure: RequestMeasure): Partial<MonitorRequestRow> {
  return {
    ...(measure.prompt !== undefined ? { prompt_tokens: measure.prompt } : {}),
    ...(measure.reused !== undefined ? { reused: measure.reused } : {}),
    ...(measure.output !== undefined ? { output_tokens: measure.output } : {}),
  };
}

/** The time columns: the client's wall clock, the engine's prompt and decode spans, and
 *  when the first token reached the client. */
function timingColumns(measure: RequestMeasure): Partial<MonitorRequestRow> {
  const client = measure.stats.client;
  return {
    ...(client.total_ms !== undefined ? { duration_s: round(client.total_ms / 1000, 3) } : {}),
    ...(measure.promptMs !== undefined ? { prompt_ms: measure.promptMs } : {}),
    ...(measure.decodeMs !== undefined ? { decode_ms: measure.decodeMs } : {}),
    ...(measure.decodeSource !== undefined ? { decode_source: measure.decodeSource } : {}),
    ...(client.first_token_ms !== undefined
      ? { first_engine_token_s: round(client.first_token_ms / 1000, 3) }
      : {}),
  };
}

/** The price the provider reported for the request, when it reported one. */
function costColumns(measure: RequestMeasure): Partial<MonitorRequestRow> {
  const cost = measure.stats.cost_usd;
  return cost !== undefined ? { cost_usd: cost } : {};
}

/** What the request went at: decode tokens per second, and the share of its prompt the
 *  cache served. Both need two measurements, so both are absent when either is missing. */
function throughputColumns(measure: RequestMeasure): Partial<MonitorRequestRow> {
  return {
    ...(measure.decodeMs && measure.output
      ? { decode_tok_s: round((measure.output / measure.decodeMs) * 1000, 3) }
      : {}),
    ...(measure.prompt && measure.reused !== undefined
      ? { hit_rate: round(measure.reused / measure.prompt, 4) }
      : {}),
  };
}

/** The speculative-decoding columns, from the engine's own counters. */
function draftColumns(measure: RequestMeasure): Partial<MonitorRequestRow> {
  const server = measure.stats.server;
  return {
    ...(server?.draft_n !== undefined ? { drafts_offered: server.draft_n } : {}),
    ...(server?.draft_n_accepted !== undefined ? { drafts_accepted: server.draft_n_accepted } : {}),
  };
}

/** Assign only what is known: an absent key is the page's cue to hide the card. */
function put(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== undefined && value !== null) target[key] = value;
}

const finiteValues = (values: readonly (Numeric | undefined)[]): number[] =>
  values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));

const sumOf = (values: readonly (Numeric | undefined)[]): number | undefined => {
  const kept = finiteValues(values);
  return kept.length ? kept.reduce((total, value) => total + value, 0) : undefined;
};

const maxOf = (values: readonly (Numeric | undefined)[]): number | undefined => {
  const kept = finiteValues(values);
  return kept.length ? arrayMax(kept) : undefined;
};

const meanOf = (values: readonly (Numeric | undefined)[]): number | undefined => {
  const sum = sumOf(values);
  return sum === undefined ? undefined : sum / finiteValues(values).length;
};

const firstOf = (values: readonly (Numeric | undefined)[]): number | undefined =>
  finiteValues(values)[0];

const mebibytesToBytes = (mib: Numeric | undefined): number | undefined =>
  mib === undefined || mib === null ? undefined : mib * MIB;

/** Strata's per-card row; `pcie_rx_mb` and `pcie_tx_mb` have no source in `nvidia-smi`
 *  and stay absent, which is what makes the page fall back to its aggregate wording. */
function gpuRow(gpu: GpuInfo): Record<string, unknown> {
  const row: Record<string, unknown> = { index: gpu.index, name: gpu.name };
  put(row, 'util', gpu.utilizationPercent);
  put(row, 'mem_used', mebibytesToBytes(gpu.memoryUsedMb));
  put(row, 'mem_total', mebibytesToBytes(gpu.memoryTotalMb));
  put(row, 'temp', gpu.temperatureC);
  put(row, 'power', gpu.powerDrawW);
  put(row, 'power_limit', gpu.powerLimitW);
  put(row, 'pcie_gen', gpu.pcieGenCurrent);
  put(row, 'pcie_gen_max', gpu.pcieGenMax);
  put(row, 'pcie_width', gpu.pcieWidthCurrent);
  return row;
}

/**
 * Strata's `live` block. llama-server's `/slots` reports each slot's whole context
 * (`n_past`) rather than a prompt and a completion, so the fill goes in as the prompt the
 * slot has read and the gauge is right for the running request either way.
 */
export function llamaLive(
  slots?: SlotStats,
  prometheus?: Record<string, number>,
): Record<string, unknown> | undefined {
  if (!slots && !prometheus) return undefined;
  const live: Record<string, unknown> = {};
  if (slots) {
    live.state = slots.active > 0 ? 'generating' : 'idle';
    live.parallel = slots.total;
    live.running = slots.active;
    const used = sumOf(slots.slots.map((slot) => slot.used));
    if (used !== undefined) {
      live.prompt_tokens = used;
      live.generated = 0;
    }
  }
  put(live, 'queued', prometheus?.['llamacpp:requests_deferred']);
  put(live, 'tok_s', prometheus?.['llamacpp:predicted_tokens_seconds']);
  put(live, 'prefill_tok_s_mean', prometheus?.['llamacpp:prompt_tokens_seconds']);
  return live;
}

export interface LlamaMetricsInput {
  model: string;
  /** The configured context window, used only when `/slots` does not answer. */
  contextLimit?: number | null | undefined;
  slots?: SlotStats | undefined;
  prometheus?: Record<string, number> | undefined;
  /** What the engine read failed with, if it failed. */
  engineError?: string | undefined;
  gpu?: GpuProbeResult | undefined;
  cpu?: CpuStats | undefined;
  cpuPercent?: number | null | undefined;
  ups?: UpsStats | null | undefined;
  forge?: ControlStats | Record<string, unknown> | undefined;
  history?: MetricsHistory | undefined;
  requests?: RequestRing | undefined;
  /** Show only this model's request rows and totals (a cloud model's view). */
  requestModel?: string | undefined;
}

/** The `ups` block of a metrics document: the UPS's values, or undefined when there are none
 *  (no reading yet, or the read failed). Shared by the llama.cpp shape and the Strata fill. */
export function upsBlock(ups: UpsStats | null | undefined): Record<string, string> | undefined {
  return ups && Object.keys(ups.values).length > 0 ? ups.values : undefined;
}

/**
 * Build the whole `/metrics` document for a llama.cpp engine. Keys with no source are
 * absent, so the page hides that card or panel instead of showing a number it was not
 * given — and `conversation_cache`, speculation and routed experts have no source at all
 * in llama.cpp, so they are never invented.
 */
export function buildLlamaMetrics(input: LlamaMetricsInput): MetricsDocument {
  const gpus = input.gpu?.gpus ?? [];
  const live = llamaLive(input.slots, input.prometheus);
  // Nothing to show, and a reason for it: the page says so in the state row.
  if (input.engineError && !live && gpus.length === 0) return { error: input.engineError };

  const metrics: MetricsDocument = {};

  const engine: Record<string, unknown> = { model: input.model };
  const context = maxOf((input.slots?.slots ?? []).map((slot) => slot.size)) ?? undefined;
  put(engine, 'max_context', context ?? input.contextLimit);
  metrics.engine = engine;

  if (live) metrics.live = live;
  metrics.hardware = hardwareBlock(input, gpus);
  metrics.hardware_static = staticsBlock(gpus);

  const ups = upsBlock(input.ups);
  if (ups) metrics.ups = ups;
  if (input.forge) metrics.forge = input.forge;

  if (input.history) {
    const snapshot = input.history.snapshot();
    if (Object.keys(snapshot).length > 0) metrics.history = snapshot;
  }

  if (input.requests) {
    const model = input.requestModel;
    metrics.requests = input.requests.rows(model);
    metrics.requests_kept = input.requests.kept(model);
    metrics.totals = input.requests.totals(model);
    metrics.monitor_totals_reset = input.requests.wasReset();
  }

  return metrics;
}

/**
 * The `hardware` block: the cards and their aggregate, the CPU package sensors, the
 * RAM, and the two throughput counters the engine reported.
 * `disk_read_mb`, `disk_write_mb` and `measured_power` have no source here, so the disk
 * card stays hidden rather than claiming the machine reads nothing.
 */
function hardwareBlock(
  input: LlamaMetricsInput,
  gpus: readonly GpuInfo[],
): Record<string, unknown> {
  const hardware: Record<string, unknown> = {};
  if (gpus.length) {
    hardware.gpus = gpus.map(gpuRow);
    // The aggregate over the cards: mean utilisation, summed memory and power, the
    // hottest temperature. The page draws each card's own line beside these.
    put(hardware, 'gpu_util', meanOf(gpus.map((gpu) => gpu.utilizationPercent)));
    put(hardware, 'gpu_mem_used', sumOf(gpus.map((gpu) => mebibytesToBytes(gpu.memoryUsedMb))));
    put(hardware, 'gpu_mem_total', sumOf(gpus.map((gpu) => mebibytesToBytes(gpu.memoryTotalMb))));
    put(hardware, 'gpu_temp', maxOf(gpus.map((gpu) => gpu.temperatureC)));
    put(hardware, 'gpu_power', sumOf(gpus.map((gpu) => gpu.powerDrawW)));
    put(hardware, 'gpu_power_limit', sumOf(gpus.map((gpu) => gpu.powerLimitW)));
    put(hardware, 'all_gpu_power', sumOf(gpus.map((gpu) => gpu.powerDrawW)));
    put(hardware, 'gpu_pcie_gen', firstOf(gpus.map((gpu) => gpu.pcieGenCurrent)));
    put(hardware, 'gpu_pcie_gen_max', firstOf(gpus.map((gpu) => gpu.pcieGenMax)));
    put(hardware, 'gpu_pcie_width', firstOf(gpus.map((gpu) => gpu.pcieWidthCurrent)));
  }
  put(hardware, 'cpu', input.cpuPercent);
  const ramTotal = os.totalmem();
  hardware.ram_total = ramTotal;
  hardware.ram_used = ramTotal - os.freemem();
  put(hardware, 'cpu_temp', input.cpu?.tempC);
  put(hardware, 'cpu_power', input.cpu?.powerW);
  put(hardware, 'cpu_clock', input.cpu?.clockMhz);
  put(hardware, 'tok_s', input.prometheus?.['llamacpp:predicted_tokens_seconds']);
  put(hardware, 'prefill_tok_s_mean', input.prometheus?.['llamacpp:prompt_tokens_seconds']);
  return hardware;
}

/**
 * The `hardware_static` block: what the machine is, not what it is doing.
 * `psutil` stays absent: the disk card reads it to decide whether "needs psutil" is the
 * honest sub-line, and here it is.
 */
function staticsBlock(gpus: readonly GpuInfo[]): Record<string, unknown> {
  const statics: Record<string, unknown> = {
    os: process.platform === 'win32' ? 'windows' : process.platform,
  };
  if (gpus.length) {
    statics.gpu_name = gpus.map((gpu) => gpu.name).join(' + ');
    statics.gpu_count = gpus.length;
    put(statics, 'gpu_vram_total_mib', sumOf(gpus.map((gpu) => gpu.memoryTotalMb)));
  }
  const cores = os.cpus();
  if (cores.length) {
    statics.threads = cores.length;
    const model = cores[0]?.model;
    put(statics, 'cpu_name', model ? model.trim() : undefined);
  }
  return statics;
}
