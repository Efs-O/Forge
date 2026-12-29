import { getLogger } from '../util/logger';
import { withDescribedCause } from '../util/describeError';
import {
  ToolCallTruncatedError,
  isTruncationParseError,
  parseErrorColumn,
} from './ToolCallTruncatedError';
import { imageUnsupportedMessage, isImageUnsupportedError } from './imageUnsupportedError';

const log = getLogger();

/** Turns a non-2xx response into the error the caller sees. */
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

/** POSTs the request and hands back a reader, or reports why there is none. */
export async function fetchStreamReader(params: {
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
