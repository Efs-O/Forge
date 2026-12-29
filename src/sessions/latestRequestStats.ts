import { splitModelProfile } from '../config/ConfigResolver';
import { requestStatsRow, type RequestCapture, type RequestStatsRow } from './requestStats';

/** The server numbers of one finished request, as its `request_stats` row carries them. */
export interface LatestServerRequest {
  /** When the request was sent, epoch ms (the row's `timestamp_ms`). */
  sentAtMs: number;
  predictedN: number;
  predictedMs: number;
  promptN: number;
  promptMs: number;
}

type LatestServerRequestResult =
  | { kind: 'found'; request: LatestServerRequest }
  | { kind: 'none'; reason: 'no-finished-request' | 'no-engine-timings' };

/** Newest finished (`ok`) request per base model, kept in memory since this process started. */
export interface LatestRequestMemory {
  /** Feed every finished request; only an `ok` one for a model it is newer than replaces that model's entry. */
  record(capture: RequestCapture): void;
  latest(model: string): LatestServerRequestResult;
}

/**
 * The newest finished request for each model, taken from the same capture bus the session log
 * and the Monitor read. Keeping one row per model makes the lookup a map read: it never touches
 * the session logs on disk, which can run to gigabytes. Rows are built by `requestStatsRow`, so
 * the provider key mapping is the one the session log uses. Matching is on the base model name
 * (`@profile` folded), and the reason for "none" says this process has seen no such request yet.
 */
export function createLatestRequestMemory(): LatestRequestMemory {
  const newest = new Map<string, { row: RequestStatsRow; sentAtMs: number }>();
  return {
    record(capture: RequestCapture): void {
      const row = requestStatsRow(capture.stats, capture.model, capture.sentAtMs);
      if (row.outcome !== 'ok') return;
      const base = splitModelProfile(capture.model).base;
      const prior = newest.get(base);
      if (prior && prior.sentAtMs > row.timestamp_ms) return;
      newest.set(base, { row, sentAtMs: row.timestamp_ms });
    },
    latest(model: string): LatestServerRequestResult {
      const found = newest.get(splitModelProfile(model).base);
      if (!found) return { kind: 'none', reason: 'no-finished-request' };
      return decodeRow(found.row, found.sentAtMs);
    },
  };
}

/** Only the newest row is judged: a cloud or timing-less request answers "no engine timings" for the model. */
function decodeRow(row: RequestStatsRow, sentAtMs: number): LatestServerRequestResult {
  const server = row.server;
  const predictedN = finiteCount(server?.predicted_n);
  const predictedMs = finiteCount(server?.predicted_ms);
  if (predictedN === undefined || predictedMs === undefined || predictedMs <= 0) {
    return { kind: 'none', reason: 'no-engine-timings' };
  }
  return {
    kind: 'found',
    request: {
      sentAtMs,
      predictedN,
      predictedMs,
      promptN: finiteCount(server?.prompt_n) ?? 0,
      promptMs: finiteCount(server?.prompt_ms) ?? 0,
    },
  };
}

function finiteCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
