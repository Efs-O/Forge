/**
 * Forge's own finished requests for the Monitor: the request ring the page's Recent
 * requests table and its totals read, and the mapping from one captured request to a row.
 * Owns the ring and its row shape; the document that carries it lives in llamaMetricsShape.ts.
 */
import {
  requestStatsRow,
  type RequestCapture,
  type RequestOutcome,
} from '../sessions/requestStats';

/** Strata keeps this many finished requests for the table and for "Show all"; Forge keeps
 *  the ones it made since the panel opened. */
export const REQUEST_RING_LENGTH = 150;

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
const FINISH_WORDS = new Set([
  'stop',
  'tool_calls',
  'length',
  'cancel',
  'disconnect',
  'error',
  'timeout',
]);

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
  /** With a model name, only that model's rows made after its Clear (F4). Without one,
   *  every kept row of every model, with no Clear applied (interim callers). */
  rows(model?: string): MonitorRequestRow[];
  kept(model?: string): number;
  /** The `totals` block: sums over the rows `rows(model)` returns. `since` is that model's
   *  Clear time when it was cleared, else the time this ring opened. */
  totals(model?: string): Record<string, unknown>;
  /** The Monitor's Clear for one model: from now on that model's rows, totals and kept count
   *  start again here. Other models' rows are not touched. */
  reset(model: string): void;
  /** True once that model has been cleared, so the page can label its totals "since clear". */
  wasReset(model?: string): boolean;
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
  const sinceSeconds = now() / 1000;
  /** Each model's Clear time, in seconds: its rows at or before it are hidden. */
  const clearedAt = new Map<string, number>();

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
      const copy = visibleRows(model);
      copy.reverse();
      return copy;
    },
    kept: (model?: string) => visibleRows(model).length,
    totals(model?: string): Record<string, unknown> {
      const kept = visibleRows(model);
      const sum = (list: MonitorRequestRow[], value: (row: MonitorRequestRow) => number): number =>
        list.reduce((total, row) => total + (value(row) || 0), 0);
      // The run average pairs a row's output with its decode time, so only a row whose decode_ms
      // is counted adds to either sum. Without a model the rows are every model's, so a cloud
      // row's client-clock decode time is left out; a single model's rows all count when timed.
      const timed = kept.filter(
        (row) =>
          row.decode_ms !== undefined && (model !== undefined || row.decode_source !== 'client'),
      );
      // Prefill average pairs its numerator with its denominator: only a row that has a
      // prompt_ms adds its uncached prompt tokens (prompt − reused) and that time.
      const prefilled = kept.filter((row) => row.prompt_ms !== undefined);
      return {
        since: model === undefined ? sinceSeconds : (clearedAt.get(model) ?? sinceSeconds),
        requests: kept.length,
        prompt_tokens: sum(kept, (row) => row.prompt_tokens ?? 0),
        reused: sum(kept, (row) => row.reused ?? 0),
        output_tokens: sum(kept, (row) => row.output_tokens ?? 0),
        // The run average's numerator: the output of the timed rows, the ones decode_ms counts.
        decode_output_tokens: sum(timed, (row) => row.output_tokens ?? 0),
        prompt_ms: sum(kept, (row) => row.prompt_ms ?? 0),
        prefill_tokens: sum(prefilled, (row) => (row.prompt_tokens ?? 0) - (row.reused ?? 0)),
        prefill_ms: sum(prefilled, (row) => row.prompt_ms ?? 0),
        decode_ms: sum(timed, (row) => row.decode_ms ?? 0),
        drafts_offered: sum(kept, (row) => row.drafts_offered ?? 0),
        drafts_accepted: sum(kept, (row) => row.drafts_accepted ?? 0),
      };
    },
    reset(model: string): void {
      clearedAt.set(model, now() / 1000);
    },
    wasReset: (model?: string) => model !== undefined && clearedAt.has(model),
  };

  /** The kept rows: every model's without a name; with one, that model's rows made after its
   *  Clear (rows are kept, only hidden, so another model's Clear never touches them). */
  function visibleRows(model?: string): MonitorRequestRow[] {
    if (model === undefined) return [...rows];
    const cutoff = clearedAt.get(model);
    return rows.filter((row) => row.model === model && (cutoff === undefined || row.time > cutoff));
  }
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
