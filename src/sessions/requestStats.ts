import { performance } from 'perf_hooks';
import { readCachedPromptTokens } from '../llm/promptCacheStats';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import { isJsonObject } from '../util/jsonInput';

const log = getLogger();

export type RequestOutcome = 'ok' | 'error' | 'aborted' | 'truncated';

interface RequestClientMetrics {
  ttfb_ms?: number;
  first_token_ms?: number;
  total_ms: number;
  chunks: number;
}

interface OllamaDurationsNs {
  load_duration?: unknown;
  prompt_eval_duration?: unknown;
  eval_duration?: unknown;
  total_duration?: unknown;
}

/** What one HTTP client knows when an agent-loop request has settled. */
export interface RequestStatsInput {
  outcome: RequestOutcome;
  finishReason?: string | null;
  usage?: unknown;
  timings?: unknown;
  ollamaDurations?: OllamaDurationsNs;
  client: RequestClientMetrics;
}

export interface RequestStatsRow {
  type: 'request_stats';
  outcome: RequestOutcome;
  finish_reason?: string;
  prompt_tokens?: number;
  completion_tokens?: number;
  cached_tokens?: number;
  /** Reasoning tokens the provider billed inside `completion_tokens` (OpenRouter and
   *  OpenAI report them under `completion_tokens_details`). Absent when not reported. */
  reasoning_tokens?: number;
  /** The provider's own cost for this request, in USD (OpenRouter's `usage.cost`).
   *  Absent when the provider does not report one. */
  cost_usd?: number;
  server?: {
    prompt_n?: number;
    prompt_ms?: number;
    cache_n?: number;
    predicted_n?: number;
    predicted_ms?: number;
    draft_n?: number;
    draft_n_accepted?: number;
  };
  ollama?: {
    load_ms?: number;
    prompt_eval_ms?: number;
    eval_ms?: number;
    total_ms?: number;
  };
  client: RequestClientMetrics;
  timestamp_ms: number;
  model: string;
}

/** The body and endpoint exactly as sent, plus the finished numbers-only row. */
export interface RequestCapture {
  body: string;
  url: string;
  model: string;
  sentAtMs: number;
  stats: RequestStatsInput;
}

export type RequestStatsHandler = (capture: RequestCapture) => void;

/** Independent live readers receive finished requests without replacing the session-log writer. */
const captureSinks = new Set<RequestStatsHandler>();

/** Subscribe to finished requests; the returned function unsubscribes. */
export function subscribeRequestCaptures(sink: RequestStatsHandler): () => void {
  captureSinks.add(sink);
  return () => {
    captureSinks.delete(sink);
  };
}

/** Text a request has just streamed, or its end. `request` is one identity per request. */
export interface RequestOutputEvent {
  request: symbol;
  model: string;
  chars: number;
  done: boolean;
}

export type RequestOutputHandler = (event: RequestOutputEvent) => void;

/** Live readers of streamed output (the Monitor's speed): they hear text as it arrives. */
const outputSinks = new Set<RequestOutputHandler>();

/** Subscribe to streamed output and request ends; the returned function unsubscribes. */
export function subscribeRequestOutput(sink: RequestOutputHandler): () => void {
  outputSinks.add(sink);
  return () => {
    outputSinks.delete(sink);
  };
}

/** Never throws, and returns at once with no reader: this runs on every streamed delta. */
function notifyRequestOutput(event: RequestOutputEvent): void {
  if (outputSinks.size === 0) return;
  for (const sink of outputSinks) {
    try {
      sink(event);
    } catch (err) {
      log.warn(`[requestStats] output reader failed: ${describeError(err)}`);
    }
  }
}

/** Never throws: a live reader that failed must not cost the session log its row. */
function notifyRequestCaptures(capture: RequestCapture): void {
  if (captureSinks.size === 0) return;
  for (const sink of captureSinks) {
    try {
      sink(capture);
    } catch (err) {
      // Reader failure loses only its aggregate capture; the session-log row is independent.
      log.warn(`[requestStats] capture reader failed: ${describeError(err)}`);
    }
  }
}

export interface RequestStatsReporter {
  complete(finishReason: string | null): void;
  fail(error: Error): void;
  setUsage(usage: unknown): void;
  setTimings(timings: unknown): void;
  setOllamaDurations(durations: OllamaDurationsNs): void;
  /** Characters the reply has just streamed (reasoning, content or tool arguments). */
  output(chars: number): void;
}

export interface RequestClientClock {
  firstByte(): void;
  firstToken(): void;
  chunk(): void;
  finish(): RequestClientMetrics;
}

/** Monotonic client timings, measured only around the HTTP stream. */
export function createRequestClientClock(
  now: () => number = () => performance.now(),
): RequestClientClock {
  const started = now();
  let firstByteAt: number | undefined;
  let firstTokenAt: number | undefined;
  let chunks = 0;
  const elapsed = (at: number): number => Math.max(0, at - started);
  return {
    firstByte: () => {
      firstByteAt ??= elapsed(now());
    },
    firstToken: () => {
      firstTokenAt ??= elapsed(now());
    },
    chunk: () => {
      chunks += 1;
    },
    finish: () => {
      const total = elapsed(now());
      return {
        ...(firstByteAt !== undefined ? { ttfb_ms: firstByteAt } : {}),
        ...(firstTokenAt !== undefined ? { first_token_ms: Math.min(firstTokenAt, total) } : {}),
        total_ms: total,
        chunks,
      };
    },
  };
}

const SERVER_TIMING_KEYS = [
  'prompt_n',
  'prompt_ms',
  'cache_n',
  'predicted_n',
  'predicted_ms',
  'draft_n',
  'draft_n_accepted',
] as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return isJsonObject(value) ? value : undefined;
}

/** The finish reason a `ToolCallTruncatedError` carries, when it carries one. */
function truncatedFinishReason(error: unknown): string | undefined {
  return error instanceof Error &&
    error.name === 'ToolCallTruncatedError' &&
    'finishReason' in error &&
    typeof error.finishReason === 'string'
    ? error.finishReason
    : undefined;
}

function finiteNumber(
  source: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = source?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readServerTimings(value: unknown): RequestStatsRow['server'] | undefined {
  const source = record(value);
  if (!source) return undefined;
  const timings: NonNullable<RequestStatsRow['server']> = {};
  for (const key of SERVER_TIMING_KEYS) {
    const field = finiteNumber(source, key);
    if (field !== undefined) timings[key] = field;
  }
  return timings;
}

function nsToMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.round((value / 1_000_000) * 10) / 10;
}

function readOllamaDurations(
  value: OllamaDurationsNs | undefined,
): RequestStatsRow['ollama'] | undefined {
  const source = record(value);
  if (!source) return undefined;
  const durations: NonNullable<RequestStatsRow['ollama']> = {};
  const fields = [
    ['load_duration', 'load_ms'],
    ['prompt_eval_duration', 'prompt_eval_ms'],
    ['eval_duration', 'eval_ms'],
    ['total_duration', 'total_ms'],
  ] as const;
  for (const [from, to] of fields) {
    const milliseconds = nsToMs(source[from]);
    if (milliseconds !== undefined) durations[to] = milliseconds;
  }
  return durations;
}

/** Build the safe session-log row; never copy provider text or unknown keys. */
export function requestStatsRow(
  input: RequestStatsInput,
  model: string,
  timestampMs: number,
): RequestStatsRow {
  const usage = record(input.usage);
  const row: RequestStatsRow = {
    type: 'request_stats',
    outcome: input.outcome,
    client: input.client,
    timestamp_ms: timestampMs,
    model,
  };
  if (input.finishReason) row.finish_reason = input.finishReason;
  const prompt = finiteNumber(usage, 'prompt_tokens');
  if (prompt !== undefined) row.prompt_tokens = prompt;
  const completion = finiteNumber(usage, 'completion_tokens');
  if (completion !== undefined) row.completion_tokens = completion;
  const cached = readCachedPromptTokens(input.usage);
  if (cached !== undefined) row.cached_tokens = cached;
  const reasoning = finiteNumber(record(usage?.['completion_tokens_details']), 'reasoning_tokens');
  if (reasoning !== undefined) row.reasoning_tokens = reasoning;
  const cost = finiteNumber(usage, 'cost');
  if (cost !== undefined) row.cost_usd = cost;
  const server = readServerTimings(input.timings);
  if (server !== undefined) row.server = server;
  const ollama = readOllamaDurations(input.ollamaDurations);
  if (ollama !== undefined) row.ollama = ollama;
  return row;
}

function requestOutcome(
  finishReason: string | null | undefined,
  error?: unknown,
  aborted = false,
): RequestOutcome {
  if (
    aborted ||
    finishReason === 'cancelled' ||
    (error instanceof Error && error.name === 'AbortError')
  )
    return 'aborted';
  if (
    finishReason === 'length' ||
    (error instanceof Error && error.name === 'ToolCallTruncatedError')
  ) {
    return 'truncated';
  }
  return error === undefined ? 'ok' : 'error';
}

/** Drop query strings and origins before any endpoint is written to disk. */
function endpointPath(url: string): string {
  const match = /^(?:[a-z][a-z0-9+.-]*:\/\/[^/?#]*)?([^?#]*)/iu.exec(url);
  const path = match?.[1] ?? '';
  return path.startsWith('/') ? path : `/${path}`;
}

/** Collects one request's terminal metadata and emits it before done/error. */
export function createRequestStatsReporter(input: {
  body: string;
  url: string;
  model: string;
  sentAtMs: number;
  clientClock: RequestClientClock;
  handler?: RequestStatsHandler | undefined;
  isAborted?: (() => boolean) | undefined;
  onCallbackError: (error: unknown) => void;
}): RequestStatsReporter {
  let finishReason: string | null = null;
  let usage: unknown;
  let timings: unknown;
  let ollamaDurations: OllamaDurationsNs | undefined;
  let reported = false;
  const request = Symbol('request');
  const emit = (error?: unknown): void => {
    if (reported) return;
    reported = true;
    // Before the capture: a reader that builds on the capture already sees the request ended.
    notifyRequestOutput({ request, model: input.model, chars: 0, done: true });
    const errorFinishReason = truncatedFinishReason(error);
    const terminal = finishReason ?? errorFinishReason;
    const capture: RequestCapture = {
      body: input.body,
      url: endpointPath(input.url),
      model: input.model,
      sentAtMs: input.sentAtMs,
      stats: {
        outcome: requestOutcome(terminal, error, input.isAborted?.()),
        ...(terminal && terminal !== 'cancelled' ? { finishReason: terminal } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(timings !== undefined ? { timings } : {}),
        ...(ollamaDurations !== undefined ? { ollamaDurations } : {}),
        client: input.clientClock.finish(),
      },
    };
    // Every finished request also reaches the live readers, whether or not this call
    // site has a session-log writer: the Monitor's table reads the same rows.
    notifyRequestCaptures(capture);
    if (!input.handler) return;
    try {
      input.handler(capture);
    } catch (callbackError) {
      input.onCallbackError(callbackError);
    }
  };
  return {
    complete: (reason) => {
      if (reason) finishReason = reason;
      emit();
    },
    fail: (error) => emit(error),
    setUsage: (value) => {
      usage = value;
    },
    setTimings: (value) => {
      timings = value;
    },
    setOllamaDurations: (value) => {
      ollamaDurations = value;
    },
    output: (chars) => {
      if (reported || chars <= 0) return;
      notifyRequestOutput({ request, model: input.model, chars, done: false });
    },
  };
}
