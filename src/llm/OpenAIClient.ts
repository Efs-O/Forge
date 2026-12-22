import type { ChatCompletionRequest, StreamChunk, ToolCall } from './types';
import {
  ToolCallTruncatedError,
  isTruncationParseError,
  parseErrorColumn,
} from './ToolCallTruncatedError';
import { StreamedToolCallAccumulator, type ToolCallDelta } from './StreamedToolCallAccumulator';
import { imageUnsupportedMessage, isImageUnsupportedError } from './imageUnsupportedError';
import { getLogger } from '../util/logger';
import { wellFormedJsonReplacer } from '../util/codePoints';
import { withDescribedCause } from '../util/describeError';
import { isJsonObject, parseJsonValue } from '../util/jsonInput';
import { StreamWatchdog } from './streamWatchdog';
import { createStallProbe } from './stallProbe';
import { toWireRequest } from './wireRequest';
import { STRATA_LANE_HEADER } from './strataLane';
import {
  createRequestClientClock,
  createRequestStatsReporter,
  type RequestStatsHandler,
} from '../sessions/requestStats';

const log = getLogger();

/** One streamed frame, as this reader takes it: every field optional, because a
 *  provider frame that omits one is still a frame the reader copes with. */
interface StreamFrame {
  choices?: StreamChunk['choices'];
  usage?: StreamChunk['usage'] | null;
  timings?: unknown;
  error?: { message?: string; code?: number } | null;
}

/** The hand-written guard for a hot path: it runs once per streamed chunk, so it
 *  proves only what the reader below can trip on — that the frame is an object,
 *  and that `choices`, the one field it indexes into, is the array it claims.
 *  `id` and `object` are never read, so requiring them would stop a working
 *  stream for nothing. */
function isStreamFrame(value: unknown): value is StreamFrame {
  if (!isJsonObject(value)) return false;
  const choices = value['choices'];
  return choices === undefined || Array.isArray(choices);
}
// one-per-host counter: the log correlation id for every request this host makes.
let requestSequence = 0;
function requestTarget(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return '<invalid-url>';
  }
}

function messageStats(request: ChatCompletionRequest): {
  chars: number;
  imageParts: number;
  toolCalls: number;
} {
  let chars = 0;
  let imageParts = 0;
  let toolCalls = 0;
  for (const message of request.messages) {
    if (typeof message.content === 'string') {
      chars += message.content.length;
    } else if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type === 'text') chars += part.text.length;
        else imageParts += 1;
      }
    }
    toolCalls += message.tool_calls?.length ?? 0;
  }
  return { chars, imageParts, toolCalls };
}

type TokenHandler = (token: string) => void;
type ReasoningHandler = (token: string) => void;
type DoneHandler = (finishReason: string | null) => void;
type ErrorHandler = (err: Error) => void;
type ToolCallsHandler = (calls: ToolCall[]) => void;
export interface ToolCallProgress {
  index: number;
  id: string;
  name: string;
  argChars: number;
  argDeltas: number;
  arguments: string;
}
export type ToolCallProgressHandler = (progress: ToolCallProgress) => void;
export type UsageHandler = (usage: NonNullable<StreamChunk['usage']>) => void;

export interface StreamHandlers {
  onToken: TokenHandler;
  onReasoning?: ReasoningHandler;
  onDone: DoneHandler;
  onError: ErrorHandler;
  /** Fired before onDone when streamed tool deltas completed (finish_reason tool_calls or stop). */
  onToolCalls?: ToolCallsHandler;
  /** Argument-fragment progress, throttled per call with a final event on close. */
  onToolCallProgress?: ToolCallProgressHandler;
  /** Exact usage emitted by servers when stream_options.include_usage is enabled. */
  onUsage?: UsageHandler;
  /** Numbers-only request stats plus the exact body already sent to fetch. */
  onRequestStats?: RequestStatsHandler;
}

/** Some servers (including some Ollama OpenAI-compat paths) emit `finish_reason: ""` on interim chunks — must not terminate the stream. */
function hasTerminalFinishReason(finishReason: string | null | undefined): finishReason is string {
  return typeof finishReason === 'string' && finishReason.trim().length > 0;
}

interface OpenAIStreamSession {
  model: string;
  clientClock: ReturnType<typeof createRequestClientClock>;
  reporter: ReturnType<typeof createRequestStatsReporter>;
  watchdog: StreamWatchdog | undefined;
  toolCalls: StreamedToolCallAccumulator;
  handlers: StreamHandlers;
  terminalFinishReason: string | null;
  textChars: number;
  reasoningChars: number;
  sseFrameCount: number;
  streamSummary: () => string;
  complete: (finishReason: string | null) => void;
  fail: (error: Error) => void;
  raiseIncompleteCall: (reason: string | null, strict: boolean) => boolean;
}

async function handleHttpErrorResponse(
  response: Response,
  model: string,
  requestId: number,
  target: string,
  fail: (error: Error) => void,
): Promise<void> {
  const body = await response.text().catch(() => '');
  const boundedBody = body.length > 4_000 ? `${body.slice(0, 4_000)}…` : body;
  const msg = `HTTP ${response.status}: ${boundedBody}`;
  log.error(`[OpenAIClient] request failed id=${requestId} target=${target} — ${msg}`);
  // llama-server answers 500 when its chat parser chokes on output that
  // stopped mid-argument. That is a size problem, not a protocol problem —
  // hand the caller a typed truncation so it retries smaller instead of
  // deciding the model cannot do native tool calls.
  if (isTruncationParseError(body)) {
    const column = parseErrorColumn(body);
    fail(
      new ToolCallTruncatedError({
        finishReason: 'length',
        ...(column !== undefined ? { approxBytes: column } : {}),
        message: msg,
      }),
    );
    return;
  }
  // Same server, same 500, different cause: no mmproj. Nothing to retry.
  if (isImageUnsupportedError(body)) {
    fail(new Error(imageUnsupportedMessage(model, response.status)));
    return;
  }
  fail(new Error(msg));
}

async function fetchStreamReader(params: {
  requestUrl: string;
  headers: Record<string, string>;
  requestBody: string;
  model: string;
  requestId: number;
  target: string;
  startedAt: number;
  signal: AbortSignal | undefined;
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
  complete: (finishReason: string | null) => void;
  fail: (error: Error) => void;
}): Promise<ReadableStreamDefaultReader<Uint8Array> | undefined> {
  const headerWatchdog = setTimeout(() => {
    log.warn(
      `[OpenAIClient] request still waiting for response headers id=${params.requestId} ` +
        `target=${params.target} elapsed_ms=${Date.now() - params.startedAt}`,
    );
  }, 15_000);
  let response: Response;
  try {
    response = await params.fetchImpl(params.requestUrl, {
      method: 'POST',
      headers: params.headers,
      body: params.requestBody,
      signal: params.signal ?? null,
    });
  } catch (err) {
    clearTimeout(headerWatchdog);
    if (err instanceof Error && err.name === 'AbortError') {
      log.info(
        `[OpenAIClient] request aborted id=${params.requestId} elapsed_ms=${Date.now() - params.startedAt}`,
      );
      params.complete('cancelled');
    } else {
      log.error(
        `[OpenAIClient] request transport failure id=${params.requestId} ` +
          `elapsed_ms=${Date.now() - params.startedAt}`,
        err,
      );
      params.fail(withDescribedCause(err));
    }
    return undefined;
  }
  clearTimeout(headerWatchdog);

  log.info(
    `[OpenAIClient] response headers id=${params.requestId} status=${response.status} ` +
      `content_type=${response.headers.get('content-type') ?? '?'} ` +
      `elapsed_ms=${Date.now() - params.startedAt}`,
  );
  if (!response.ok) {
    await handleHttpErrorResponse(
      response,
      params.model,
      params.requestId,
      params.target,
      params.fail,
    );
    return undefined;
  }
  if (!response.body) {
    log.error(`[OpenAIClient] response body missing id=${params.requestId}`);
    params.fail(new Error('Response body is null'));
    return undefined;
  }
  return response.body.getReader();
}

function handleSseErrorFrame(
  framed: NonNullable<StreamFrame['error']>,
  session: OpenAIStreamSession,
): void {
  const detail = framed.message ?? JSON.stringify(framed);
  log.error(`[OpenAIClient] stream error frame ${session.streamSummary()} — ${detail}`);
  if (isTruncationParseError(detail)) {
    const column = parseErrorColumn(detail);
    session.fail(
      new ToolCallTruncatedError({
        finishReason: 'length',
        ...(column !== undefined ? { approxBytes: column } : {}),
        message: detail,
      }),
    );
  } else if (isImageUnsupportedError(detail)) {
    // No status: the stream is already HTTP 200 and the frame carries none.
    session.fail(new Error(imageUnsupportedMessage(session.model)));
  } else {
    session.fail(new Error(detail));
  }
}

/** Characters of streamed tool-call arguments in one delta, for the Monitor's live speed. */
function streamedArgumentChars(deltas: readonly ToolCallDelta[]): number {
  return deltas.reduce((total, call) => total + (call.function?.arguments?.length ?? 0), 0);
}

function emitChoiceDelta(
  choice: NonNullable<StreamFrame['choices']>[number],
  session: OpenAIStreamSession,
): boolean {
  const delta = choice.delta;
  // Content and reasoning are separate channels, so a single delta can carry
  // both. Reasoning is emitted first: a consumer that strips think markers over
  // the answer must know the engine already split before it sees the content,
  // or it re-splits text the server separated and a quoted tag in the answer
  // flips the channel. The two reasoning spellings are alternatives, never both,
  // so one provider's text is never counted or emitted twice.
  const reasoning =
    typeof delta?.reasoning_content === 'string' && delta.reasoning_content.length > 0
      ? delta.reasoning_content
      : typeof delta?.reasoning === 'string' && delta.reasoning.length > 0
        ? delta.reasoning
        : '';
  if (reasoning.length > 0) {
    session.watchdog?.delta('reasoning');
    session.clientClock.firstToken();
    session.reasoningChars += reasoning.length;
    session.reporter.output(reasoning.length);
    if (session.handlers.onReasoning) session.handlers.onReasoning(reasoning);
    else session.handlers.onToken(reasoning);
  }
  const content = typeof delta?.content === 'string' ? delta.content : '';
  if (content.length > 0) {
    session.watchdog?.delta('content');
    session.clientClock.firstToken();
    session.textChars += content.length;
    session.reporter.output(content.length);
    session.handlers.onToken(content);
  }

  // Accumulate streamed tool_call fragments by index.
  const deltaToolCalls = (choice.delta as { tool_calls?: ToolCallDelta[] }).tool_calls;
  if (deltaToolCalls) {
    if (StreamedToolCallAccumulator.carriesArguments(deltaToolCalls)) {
      session.watchdog?.delta('tool_args');
    }
    session.reporter.output(streamedArgumentChars(deltaToolCalls));
    session.toolCalls.apply(deltaToolCalls);
  }

  if (hasTerminalFinishReason(choice.finish_reason)) {
    // A `length` finish with tool deltas still in flight means generation
    // hit the output ceiling mid-arguments. Flushing that dispatched a
    // half-written call — in practice `{}` — which the dispatcher then
    // reported as malformed, hiding the real cause. Args that still parse
    // are complete and safe to flush, whatever the finish reason says.
    if (session.raiseIncompleteCall(choice.finish_reason, choice.finish_reason === 'length')) {
      return true;
    }
    // Ollama often emits finish_reason "stop" on the terminal chunk even when tool_calls
    // were streamed (OpenAI-style servers usually send "tool_calls"). Flush whenever we
    // have accumulated tool deltas so Forge can still dispatch native tools.
    session.toolCalls.flush();
    session.terminalFinishReason = choice.finish_reason;
  }
  return false;
}

function processSseLine(trimmed: string, session: OpenAIStreamSession): 'continue' | 'done' {
  // llama-server reports a late failure as an SSE frame, sometimes on an
  // `error:` line rather than `data:`. Skipping those ended the turn in
  // silence — no tokens, no message, no error.
  const isErrorLine = trimmed.startsWith('error:');
  if (!trimmed.startsWith('data:') && !isErrorLine) return 'continue';

  const data = trimmed.slice(isErrorLine ? 6 : 5).trim();
  session.sseFrameCount += 1;
  session.clientClock.chunk();
  if (data === '[DONE]') {
    // Some backends (notably Ollama OpenAI-compat) end streams here without a prior
    // finish_reason chunk carrying tool_calls — flush any accumulated deltas first.
    if (session.raiseIncompleteCall(session.terminalFinishReason, false)) return 'done';
    session.toolCalls.flush();
    log.info(`[OpenAIClient] stream done ${session.streamSummary()}`);
    session.complete(session.terminalFinishReason);
    return 'done';
  }

  let chunk: StreamFrame;
  try {
    const parsed = parseJsonValue(data);
    if (!isStreamFrame(parsed)) throw new Error('frame is not an object');
    chunk = parsed;
  } catch {
    session.fail(
      new Error(
        `OpenAI-compatible stream sent malformed JSON (${data.slice(0, 200)}); the reply was stopped there.`,
      ),
    );
    return 'done';
  }

  // Error frames carry no `choices`, so the old `if (!choice) continue`
  // discarded them. Check before that guard, not after.
  if (chunk.error) {
    handleSseErrorFrame(chunk.error, session);
    return 'done';
  }

  const usage = chunk.usage;
  if (usage !== undefined) session.reporter.setUsage(usage);
  if (chunk.timings !== undefined) session.reporter.setTimings(chunk.timings);
  if (
    usage &&
    Number.isFinite(usage.prompt_tokens) &&
    Number.isFinite(usage.completion_tokens) &&
    Number.isFinite(usage.total_tokens)
  ) {
    session.handlers.onUsage?.(usage);
  }

  const choice = chunk.choices?.[0];
  if (!choice) return 'continue';
  return emitChoiceDelta(choice, session) ? 'done' : 'continue';
}

async function readChatCompletionStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  session: OpenAIStreamSession,
  counters: { readCount: number; bytesRead: number },
): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > 0) session.clientClock.firstByte();
      counters.readCount += 1;
      counters.bytesRead += value.byteLength;
      session.watchdog?.activity();

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (processSseLine(line.trim(), session) === 'done') return;
      }
    }
    if (session.watchdog?.stalled) return;
    // Stream ended without [DONE] or a terminal finish_reason (server crash or
    // dropped connection) — settle anyway so the agent loop never hangs.
    if (session.raiseIncompleteCall(session.terminalFinishReason, false)) return;
    session.toolCalls.flush();
    log.warn(`[OpenAIClient] stream ended without terminal frame ${session.streamSummary()}`);
    session.complete(session.terminalFinishReason);
  } catch (err) {
    if (session.watchdog?.stalled) return;
    if (err instanceof Error && err.name === 'AbortError') {
      log.info(`[OpenAIClient] stream aborted ${session.streamSummary()}`);
      session.complete('cancelled');
    } else {
      log.error(`[OpenAIClient] stream failure ${session.streamSummary()}`, err);
      session.fail(withDescribedCause(err));
    }
  } finally {
    session.watchdog?.stop();
    reader.releaseLock();
  }
}

function createOpenAIStreamSession(params: {
  model: string;
  requestId: number;
  startedAt: number;
  requestBody: string;
  requestUrl: string;
  handlers: StreamHandlers;
  signal: AbortSignal | undefined;
  counters: { readCount: number; bytesRead: number };
}): OpenAIStreamSession {
  const clientClock = createRequestClientClock();
  const reporter = createRequestStatsReporter({
    body: params.requestBody,
    url: params.requestUrl,
    model: params.model,
    sentAtMs: Date.now(),
    clientClock,
    handler: params.handlers.onRequestStats,
    isAborted: () => Boolean(params.signal?.aborted),
    onCallbackError: (error) =>
      log.warn(
        `[OpenAIClient] request stats callback failed id=${params.requestId}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      ),
  });
  const session: OpenAIStreamSession = {
    model: params.model,
    clientClock,
    reporter,
    watchdog: undefined,
    toolCalls: new StreamedToolCallAccumulator(
      params.handlers.onToolCallProgress,
      params.handlers.onToolCalls,
    ),
    handlers: params.handlers,
    terminalFinishReason: null,
    textChars: 0,
    reasoningChars: 0,
    sseFrameCount: 0,
    streamSummary: () =>
      `id=${params.requestId} elapsed_ms=${Date.now() - params.startedAt} ` +
      `ttfb_ms=${session.watchdog?.ttfbMs ?? '?'} reads=${params.counters.readCount} ` +
      `sse_frames=${session.sseFrameCount} bytes=${params.counters.bytesRead} text_chars=${session.textChars} ` +
      `reasoning_chars=${session.reasoningChars} tool_deltas=${session.toolCalls.deltas} ` +
      `finish_reason=${session.terminalFinishReason ?? '?'}`,
    complete: (finishReason) => {
      if (finishReason) session.terminalFinishReason = finishReason;
      reporter.complete(finishReason);
      params.handlers.onDone(finishReason);
    },
    fail: (error) => {
      reporter.fail(error);
      params.handlers.onError(error);
    },
    raiseIncompleteCall: (reason, strict) => {
      const cut = session.toolCalls.incompleteCall(strict);
      if (!cut) return false;
      log.warn(
        `[OpenAIClient] truncated tool call ${session.streamSummary()} ` +
          `tool=${cut.name || '?'} approx_arg_chars=${cut.arguments.length}`,
      );
      session.fail(
        new ToolCallTruncatedError({
          toolName: cut.name,
          toolCallId: cut.id,
          partialArguments: cut.arguments,
          ...(reason ? { finishReason: reason } : {}),
        }),
      );
      return true;
    },
  };
  return session;
}

/**
 * Sends a streaming chat completion request to an OpenAI-compatible endpoint
 * and dispatches tokens via callbacks. Uses native fetch + ReadableStream — no
 * additional HTTP library needed.
 */
export async function streamChatCompletion(
  baseUrl: string,
  request: ChatCompletionRequest,
  handlers: StreamHandlers,
  signal?: AbortSignal,
  apiKey?: string,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = fetch,
  /** The chat this request came from, for a local Strata engine's Monitor page.
   *  `ChatClient` only hands one over for such an engine; every other endpoint
   *  receives no header, because a chat title is private. */
  strataLane?: string,
): Promise<void> {
  const requestId = ++requestSequence;
  const startedAt = Date.now();
  const stats = messageStats(request);
  const target = requestTarget(baseUrl);
  const requestUrl = `${baseUrl}/v1/chat/completions`;
  // wellFormedJsonReplacer: a lone surrogate in the history would leave this
  // process as the escape `\ud83d`, and Strata answers HTTP 400 on every retry.
  const requestBody = JSON.stringify(toWireRequest(request), wellFormedJsonReplacer);
  log.info(
    `[OpenAIClient] request start id=${requestId} target=${target} model=${request.model} ` +
      `messages=${request.messages.length} message_chars=${stats.chars} ` +
      `image_parts=${stats.imageParts} prior_tool_calls=${stats.toolCalls} ` +
      `tools=${request.tools?.length ?? 0} max_tokens=${request.max_tokens ?? '?'} ` +
      `reasoning_effort=${request.reasoning_effort ?? '?'}`,
  );
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
  // A local Strata engine learns which chat this request came from, so its Monitor
  // page can label each row and report one figure per chat. Percent-encoded: a
  // title is free-form text and a header value may not carry it raw.
  if (strataLane) headers[STRATA_LANE_HEADER] = encodeURIComponent(strataLane);
  const counters = { readCount: 0, bytesRead: 0 };
  const session = createOpenAIStreamSession({
    model: request.model,
    requestId,
    startedAt,
    requestBody,
    requestUrl,
    handlers,
    signal,
    counters,
  });

  const reader = await fetchStreamReader({
    requestUrl,
    headers,
    requestBody,
    model: request.model,
    requestId,
    target,
    startedAt,
    signal,
    fetchImpl,
    complete: session.complete,
    fail: session.fail,
  });
  if (!reader) return;

  session.watchdog = new StreamWatchdog(
    '[OpenAIClient]',
    startedAt,
    session.streamSummary,
    // Cannot matter: this is the watchdog giving up on a stream it is already
    // failing, and a reader that refuses to cancel changes nothing after `fail`.
    () => void reader.cancel().catch(() => undefined),
    session.fail,
    createStallProbe(baseUrl, fetchImpl),
  );
  await readChatCompletionStream(reader, session, counters);
}
