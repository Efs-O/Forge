/** Builds the Monitor document for llama.cpp from available engine and host
 * metrics. Leave unavailable values absent; use null only for known gaps in a
 * history series.
 */
import * as os from 'os';
import { arrayMax } from '../util/arrayMax';
import type { ControlStats } from '../backend/controlStats';
import type { GpuInfo } from '../system/systemProbes';
import type {
  CpuStats,
  GpuProbeResult,
  MetricsDocument,
  SlotStats,
  UpsStats,
} from './monitorTypes';
import type { MetricsHistory } from './metricsHistory';
import type { RequestRing } from './monitorRequestRing';

const MIB = 1048576;

type Numeric = number | null;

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
 * One slot in Strata's `live.slots` shape. llama-server's `/slots` reports a slot's whole
 * context (`n_past`) rather than a prompt and a completion, so `used` goes in as the prompt
 * the slot has read; `generated` is 0 because `/slots` does not split it out.
 */
function strataSlot(slot: SlotStats['slots'][number]): Record<string, unknown> {
  const row: Record<string, unknown> = { slot: slot.id, state: slot.state };
  put(row, 'n_ctx', slot.size);
  put(row, 'prompt_tokens', slot.used);
  row.generated = 0;
  return row;
}

/**
 * Strata's `live` block. The aggregate keys (`prompt_tokens`, `generated`) keep their sums
 * for the page's other readers; the context gauge reads `slots`, one entry per slot, so a
 * single slot's context is never summed against one slot's `n_ctx`. `tok_s` is the decode
 * speed `decodeTokS` measured from `/slots` deltas, absent when it is null (no slot working).
 */
export function llamaLive(
  slots?: SlotStats,
  prometheus?: Record<string, number>,
  decodeTokS?: number | null,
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
    if (slots.slots.length > 0) live.slots = slots.slots.map(strataSlot);
  }
  put(live, 'queued', prometheus?.['llamacpp:requests_deferred']);
  put(live, 'tok_s', decodeTokS);
  put(live, 'prefill_tok_s_mean', prometheus?.['llamacpp:prompt_tokens_seconds']);
  return live;
}

export interface LlamaMetricsInput {
  model: string;
  /** The configured context window, used only when `/slots` does not answer. */
  contextLimit?: number | null | undefined;
  slots?: SlotStats | undefined;
  prometheus?: Record<string, number> | undefined;
  /** Decode tokens/s from /slots n_decoded deltas; null when no slot is working. */
  decodeTokS?: number | null | undefined;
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

/** The `ups` block of a metrics document: `{error}` when the UPS read failed (the page shows
 *  the card as "Error"), else the UPS's values, or undefined when there are none (no reading
 *  yet). Shared by the llama.cpp shape and the Strata fill. */
export function upsBlock(ups: UpsStats | null | undefined): Record<string, string> | undefined {
  if (ups?.error !== undefined) return { error: ups.error };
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
  const live = llamaLive(input.slots, input.prometheus, input.decodeTokS);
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
    metrics.monitor_totals_reset = input.requests.wasReset(model);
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
