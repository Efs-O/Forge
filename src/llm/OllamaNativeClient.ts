import type { ModelConfig } from '../config/types';
import { getLogger } from '../util/logger';
import { wellFormedJsonReplacer } from '../util/codePoints';
import type { ChatCompletionRequest, ChatMessage, ContentPart, ToolCall } from './types';
import type { StreamHandlers } from './OpenAIClient';
import { wireMessageContent } from './wireRequest';
import { StreamWatchdog } from './streamWatchdog';
import { withDescribedCause } from '../util/describeError';
import { ToolCallTruncatedError, argumentsAreIncomplete } from './ToolCallTruncatedError';
import { isJsonObject, parseJson, parseJsonValue } from '../util/jsonInput';
import { createRequestClientClock, createRequestStatsReporter } from '../sessions/requestStats';
import {
  reportOllamaUsage,
  safeResponseBody,
  streamedChars,
  type OllamaStreamChunk,
  type OllamaToolCallChunk,
} from './ollamaResponse';

const log = getLogger();

/** The hand-written guard for a hot path: it runs once per streamed Ollama line.
 *  Every field of `OllamaStreamChunk` is optional, so an object is all the frame
 *  has to be — what the guard rules out is a number, string or array arriving
 *  where the reader expects a frame. */
function isOllamaStreamChunk(value: unknown): value is OllamaStreamChunk {
  return isJsonObject(value);
}

interface OllamaChatMessage {
  role: ChatMessage['role'];
  content: string;
  images?: string[];
  tool_name?: string;
  tool_calls?: Array<{
    function: {
      name: string;
      arguments: Record<string, unknown>;
    };
  }>;
}

function toOllamaThink(model: ModelConfig): boolean | 'high' | 'medium' | 'low' | undefined {
  if (model.think === false || model.reasoning_effort === 'none') return false;
  if (model.think === true) {
    if (
      model.reasoning_effort === 'high' ||
      model.reasoning_effort === 'medium' ||
      model.reasoning_effort === 'low'
    ) {
      return model.reasoning_effort;
    }
    return true;
  }
  return undefined;
}

function parseDataUrlImage(url: string): string | null {
  const match = /^data:image\/[^;]+;base64,(.+)$/i.exec(url);
  return match?.[1] ?? null;
}

function contentPartsToOllama(parts: ContentPart[]): { content: string; images?: string[] } {
  const textParts: string[] = [];
  const images: string[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      textParts.push(part.text);
      continue;
    }
    const image = parseDataUrlImage(part.image_url.url);
    if (image) {
      images.push(image);
    } else {
      textParts.push(`[image omitted: unsupported URL source ${part.image_url.url}]`);
    }
  }
  return {
    content: textParts.join('\n').trim(),
    ...(images.length > 0 ? { images } : {}),
  };
}

function parseToolArguments(argumentsJson: string): Record<string, unknown> {
  if (!argumentsJson.trim()) return {};
  const parsed = parseJson(argumentsJson);
  return parsed.ok && isJsonObject(parsed.value) ? parsed.value : {};
}

function toOllamaMessage(message: ChatMessage): OllamaChatMessage {
  const wireContent = wireMessageContent(message);
  if (message.tool_calls?.length) {
    return {
      role: message.role,
      content: typeof wireContent === 'string' ? wireContent : '',
      tool_calls: message.tool_calls.map((call) => ({
        function: {
          name: call.function.name,
          arguments: parseToolArguments(call.function.arguments),
        },
      })),
    };
  }
  if (message.role === 'tool') {
    if (Array.isArray(message.content)) {
      return {
        role: 'tool',
        ...contentPartsToOllama(message.content),
        ...(message.name ? { tool_name: message.name } : {}),
      };
    }
    return {
      role: 'tool',
      content: typeof message.content === 'string' ? message.content : '',
      ...(message.name ? { tool_name: message.name } : {}),
    };
  }
  if (Array.isArray(message.content)) {
    return { role: message.role, ...contentPartsToOllama(message.content) };
  }
  return {
    role: message.role,
    content: typeof wireContent === 'string' ? wireContent : '',
  };
}

function buildOllamaOptions(
  request: ChatCompletionRequest,
  model: ModelConfig,
): Record<string, unknown> | undefined {
  const repeatPenalty = request.repeat_penalty ?? request.repetition_penalty;
  const stop = Array.isArray(request.stop)
    ? request.stop
    : request.stop !== undefined
      ? [request.stop]
      : undefined;
  const options = {
    ...(model.num_ctx !== undefined ? { num_ctx: model.num_ctx } : {}),
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.top_p !== undefined ? { top_p: request.top_p } : {}),
    ...(request.top_k !== undefined ? { top_k: request.top_k } : {}),
    ...(request.min_p !== undefined ? { min_p: request.min_p } : {}),
    ...(request.max_tokens !== undefined ? { num_predict: request.max_tokens } : {}),
    ...(request.seed !== undefined ? { seed: request.seed } : {}),
    ...(request.presence_penalty !== undefined
      ? { presence_penalty: request.presence_penalty }
      : {}),
    ...(request.frequency_penalty !== undefined
      ? { frequency_penalty: request.frequency_penalty }
      : {}),
    ...(repeatPenalty !== undefined ? { repeat_penalty: repeatPenalty } : {}),
    ...(request.repeat_last_n !== undefined ? { repeat_last_n: request.repeat_last_n } : {}),
    ...(stop !== undefined ? { stop } : {}),
  };
  return Object.keys(options).length > 0 ? options : undefined;
}

/** One tool call being rebuilt from stream frames. */
interface OllamaToolCallAccumulator {
  name: string;
  arguments: string;
}

/**
 * True when `value` is a whole argument object rather than a text fragment.
 *
 * Ollama's native API hands back parsed arguments (`map[string]any` in its own
 * `api.ToolCallFunction`), so an object means "this frame carries whole
 * arguments", while a string is what a fragmenting provider sends. That
 * difference is what makes a repeated tool name tellable apart from a new call.
 */
function argumentsAreWhole(value: unknown): boolean {
  return typeof value === 'object' && value !== null;
}

/** True when accumulated text is a complete, non-empty argument object. */
function argumentsAreComplete(argumentsText: string): boolean {
  if (!argumentsText || argumentsText === '{}') return false;
  return parseJson(argumentsText).ok;
}

/** Detect a new call when Ollama reuses an index; repeated partial headers remain the same call. */
function opensNewCall(
  acc: OllamaToolCallAccumulator,
  incomingName: string | undefined,
  incomingArguments: unknown,
): boolean {
  if (incomingName && acc.name && acc.name !== incomingName) return true;
  return (
    argumentsAreWhole(incomingArguments) &&
    argumentsAreComplete(acc.arguments) &&
    JSON.stringify(incomingArguments) !== acc.arguments
  );
}

/** Next slot key past `from` that no accumulated call occupies. */
function freeSlotKey(toolAccum: Map<number, OllamaToolCallAccumulator>, from: number): number {
  let key = from;
  while (toolAccum.has(key)) key += 1;
  return key;
}

// Ollama-native delivers whole tool arguments, so there are no argument deltas
// to report through onToolCallProgress.
function accumulateToolCalls(
  chunks: OllamaToolCallChunk[] | undefined,
  toolAccum: Map<number, OllamaToolCallAccumulator>,
): void {
  if (!chunks?.length) return;
  const seenInFrame = new Set<string>();
  chunks.forEach((toolCall, position) => {
    const incomingName = toolCall.function?.name;
    const incomingArguments = toolCall.function?.arguments;
    const declaredIndex = toolCall.function?.index ?? position;
    const occurrence = `${declaredIndex}:${JSON.stringify([incomingName, incomingArguments])}`;
    const repeatedInFrame = seenInFrame.has(occurrence);
    seenInFrame.add(occurrence);
    let key = declaredIndex;
    const current = toolAccum.get(key);
    if (current && (repeatedInFrame || opensNewCall(current, incomingName, incomingArguments))) {
      key = freeSlotKey(toolAccum, declaredIndex);
    }
    let acc = toolAccum.get(key);
    if (!acc) {
      acc = { name: '', arguments: '' };
      toolAccum.set(key, acc);
    }
    // Only `arguments` fragments across frames; the name arrives whole in the
    // frame that opens the call. Appending every name frame assumed otherwise,
    // so a provider that repeats the name produced "search_codesearch_code" —
    // an unknown tool, every time. Genuine fragmentation still concatenates:
    // only a repeat of what is already accumulated is dropped.
    if (incomingName && !acc.name.includes(incomingName)) acc.name += incomingName;
    if (incomingArguments !== undefined) {
      if (typeof incomingArguments === 'string') {
        acc.arguments += incomingArguments;
      } else {
        // Whole-object arguments repair or confirm the slot, never concatenate:
        // two `{...}` payloads glued together are not parseable JSON.
        const incomingText = JSON.stringify(incomingArguments);
        if (!argumentsAreComplete(acc.arguments) || incomingText === acc.arguments) {
          acc.arguments = incomingText;
        }
      }
    }
  });
}

function flushToolCalls(
  toolAccum: Map<number, OllamaToolCallAccumulator>,
  onToolCalls: StreamHandlers['onToolCalls'],
): void {
  if (!onToolCalls || toolAccum.size === 0) return;
  const calls: ToolCall[] = [...toolAccum.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, acc]) => ({
      id: `call_ollama_${index}`,
      type: 'function',
      function: {
        name: acc.name,
        arguments: acc.arguments,
      },
    }));
  onToolCalls(calls);
}

interface OllamaStreamSession {
  clientClock: ReturnType<typeof createRequestClientClock>;
  reporter: ReturnType<typeof createRequestStatsReporter>;
  watchdog: StreamWatchdog | undefined;
  toolAccum: Map<number, OllamaToolCallAccumulator>;
  handlers: StreamHandlers;
  textChars: number;
  reasoningChars: number;
  toolDeltaCount: number;
  streamSummary: () => string;
  complete: (finishReason: string | null) => void;
  fail: (error: Error) => void;
}

function createOllamaStreamSession(params: {
  model: string;
  startedAt: number;
  requestUrl: string;
  requestBody: string;
  handlers: StreamHandlers;
  signal: AbortSignal | undefined;
  counters: { readCount: number; bytesRead: number };
}): OllamaStreamSession {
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
        `[OllamaNativeClient] request stats callback failed: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      ),
  });
  const session: OllamaStreamSession = {
    clientClock,
    reporter,
    watchdog: undefined,
    toolAccum: new Map<number, OllamaToolCallAccumulator>(),
    handlers: params.handlers,
    textChars: 0,
    reasoningChars: 0,
    toolDeltaCount: 0,
    streamSummary: () =>
      `[OllamaNativeClient] model=${params.model} elapsed_ms=${Date.now() - params.startedAt} ` +
      `ttfb_ms=${session.watchdog?.ttfbMs ?? '?'} reads=${params.counters.readCount} ` +
      `bytes=${params.counters.bytesRead} text_chars=${session.textChars} ` +
      `reasoning_chars=${session.reasoningChars} tool_deltas=${session.toolDeltaCount}`,
    complete: (finishReason) => {
      reporter.complete(finishReason);
      params.handlers.onDone(finishReason);
    },
    fail: (error) => {
      reporter.fail(error);
      params.handlers.onError(error);
    },
  };
  return session;
}

async function fetchOllamaStreamReader(params: {
  baseUrl: string;
  requestUrl: string;
  model: string;
  requestBody: string;
  signal: AbortSignal | undefined;
  complete: (finishReason: string | null) => void;
  fail: (error: Error) => void;
}): Promise<ReadableStreamDefaultReader<Uint8Array> | undefined> {
  let response: Response;
  try {
    response = await fetch(params.requestUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: params.requestBody,
      signal: params.signal ?? null,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      params.complete('cancelled');
    } else {
      const error = err instanceof Error ? err : new Error(String(err));
      log.error(
        `[OllamaNativeClient] request failed endpoint=${params.baseUrl}/api/chat model=${params.model}: ${error.message}`,
      );
      params.fail(error);
    }
    return undefined;
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const safeBody = safeResponseBody(body);
    const message = `HTTP ${response.status}: ${safeBody}`;
    log.error(
      `[OllamaNativeClient] request failed endpoint=${params.baseUrl}/api/chat model=${params.model}: ${message}`,
    );
    params.fail(new Error(message));
    return undefined;
  }

  if (!response.body) {
    params.fail(new Error('Response body is null'));
    return undefined;
  }
  return response.body.getReader();
}

function emitOllamaMessageDelta(
  message: NonNullable<OllamaStreamChunk['message']>,
  session: OllamaStreamSession,
): void {
  // Before any handler runs: the Monitor's live speed counts what the frame streamed.
  session.reporter.output(streamedChars(message));
  if (typeof message.thinking === 'string' && message.thinking.length > 0) {
    session.watchdog?.delta('reasoning');
    session.clientClock.firstToken();
    session.reasoningChars += message.thinking.length;
    if (session.handlers.onReasoning) session.handlers.onReasoning(message.thinking);
    else session.handlers.onToken(message.thinking);
  }
  if (typeof message.content === 'string' && message.content.length > 0) {
    session.watchdog?.delta('content');
    session.clientClock.firstToken();
    session.textChars += message.content.length;
    session.handlers.onToken(message.content);
  }
  session.toolDeltaCount += message.tool_calls?.length ?? 0;
  if (message.tool_calls?.some((call) => Boolean(call.function?.arguments))) {
    session.watchdog?.delta('tool_args');
  }
  accumulateToolCalls(message.tool_calls, session.toolAccum);
}

function handleOllamaStreamFrame(
  raw: string,
  session: OllamaStreamSession,
): 'continue' | 'terminal' | 'error' {
  session.clientClock.chunk();
  let chunk: OllamaStreamChunk;
  try {
    const parsed = parseJsonValue(raw);
    if (!isOllamaStreamChunk(parsed)) throw new Error('frame is not an object');
    chunk = parsed;
  } catch {
    session.fail(
      new Error(
        `Ollama stream sent malformed JSON (${raw.slice(0, 200)}); the reply was stopped there.`,
      ),
    );
    return 'error';
  }
  if (chunk.error) {
    session.fail(new Error(chunk.error));
    return 'error';
  }
  if (chunk.message) emitOllamaMessageDelta(chunk.message, session);
  if (!chunk.done) return 'continue';
  flushToolCalls(session.toolAccum, session.handlers.onToolCalls);
  session.reporter.setUsage(reportOllamaUsage(chunk, session.handlers));
  session.reporter.setOllamaDurations(chunk);
  session.complete(chunk.done_reason ?? null);
  return 'terminal';
}

function settleOllamaStreamEnd(buffer: string, session: OllamaStreamSession): void {
  if (buffer.trim()) {
    const handled = handleOllamaStreamFrame(buffer.trim(), session);
    if (handled === 'terminal' || handled === 'error') return;
  }
  if (session.watchdog?.stalled) return;
  const incomplete = [...session.toolAccum.entries()].find(([, acc]) =>
    argumentsAreIncomplete(acc.arguments),
  );
  if (incomplete) {
    const [index, acc] = incomplete;
    session.fail(
      new ToolCallTruncatedError({
        toolName: acc.name,
        toolCallId: `call_ollama_${index}`,
        partialArguments: acc.arguments,
      }),
    );
    return;
  }
  flushToolCalls(session.toolAccum, session.handlers.onToolCalls);
  session.complete(null);
}

async function readOllamaStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  session: OllamaStreamSession,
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
        const trimmed = line.trim();
        if (!trimmed) continue;

        const handled = handleOllamaStreamFrame(trimmed, session);
        if (handled === 'terminal' || handled === 'error') return;
      }
    }

    settleOllamaStreamEnd(buffer, session);
  } catch (err) {
    if (session.watchdog?.stalled) return;
    if (err instanceof Error && err.name === 'AbortError') {
      session.complete('cancelled');
    } else {
      session.fail(withDescribedCause(err));
    }
  } finally {
    session.watchdog?.stop();
    reader.releaseLock();
  }
}

export async function streamOllamaChatCompletion(
  baseUrl: string,
  request: ChatCompletionRequest,
  model: ModelConfig,
  handlers: StreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const options = buildOllamaOptions(request, model);
  const explicitThink = (request as ChatCompletionRequest & { think?: boolean }).think;
  const think = explicitThink ?? toOllamaThink(model);
  const startedAt = Date.now();
  const requestUrl = `${baseUrl}/api/chat`;
  // wellFormedJsonReplacer keeps a lone surrogate in the history from leaving
  // this process as the escape `\ud83d` (HTTP 400 on every retry from Strata).
  const requestBody = JSON.stringify(
    {
      model: request.model,
      messages: request.messages.map(toOllamaMessage),
      stream: true,
      ...(request.tools ? { tools: request.tools } : {}),
      ...(options ? { options } : {}),
      ...(think !== undefined ? { think } : {}),
    },
    wellFormedJsonReplacer,
  );
  const counters = { readCount: 0, bytesRead: 0 };
  const session = createOllamaStreamSession({
    model: request.model,
    startedAt,
    requestUrl,
    requestBody,
    handlers,
    signal,
    counters,
  });
  const reader = await fetchOllamaStreamReader({
    baseUrl,
    requestUrl,
    model: request.model,
    requestBody,
    signal,
    complete: session.complete,
    fail: session.fail,
  });
  if (!reader) return;
  // Same idle budget as the OpenAI route (FIRST_BYTE_STALL_TIMEOUT_MS /
  // STREAM_STALL_TIMEOUT_MS, owned by streamWatchdog). Without it a model that
  // wedged after its headers left the turn hanging: no tokens, no error, no
  // way out but a restart.
  session.watchdog = new StreamWatchdog(
    '[OllamaNativeClient]',
    startedAt,
    session.streamSummary,
    // Cannot matter: this is the watchdog giving up on a stream it is already
    // failing, and a reader that refuses to cancel changes nothing after `fail`.
    () => void reader.cancel().catch(() => undefined),
    session.fail,
    undefined,
  );
  await readOllamaStream(reader, session, counters);
}
