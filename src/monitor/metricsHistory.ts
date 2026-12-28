/**
 * The host's side of Strata's metrics history ring: one sample per poll, the series Strata's
 * sparklines draw, and the 60-sample length they are drawn for. Owns one concern — the
 * history — and nothing about the document it is placed in.
 */
/** Strata keeps 60 samples of every history series (`serve/telemetry.py`: `HISTORY = 60`);
 *  its sparklines are drawn for that many points. */
export const HISTORY_LENGTH = 60;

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
