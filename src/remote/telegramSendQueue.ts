import { z } from 'zod';
import { sleepOrThrow } from '../util/abortableSleep';
import { readResponseJson } from '../util/jsonInput';
import { logDetachedRejection } from '../util/detachedPromise';
import { sliceCodePoints } from '../util/codePoints';

/**
 * Telegram's own rate-limit reply. `retry_after` is seconds, and it is the only
 * authoritative answer to "how long" -- guessing a backoff instead is what turns
 * one throttled send into a burst of throttled sends.
 */
const TelegramResponseSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  description: z.string().optional(),
  parameters: z.object({ retry_after: z.number().nonnegative().optional() }).optional(),
});

const RATE_LIMIT_STATUS = 429;
/** Bounded: a chat being throttled indefinitely must surface, not stall forever. */
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_RETRY_AFTER_MS = 60_000;
/**
 * Bound calls so a dead connection cannot stall polling and block messages,
 * including Stop. (see 44304619)
 */
const TELEGRAM_CALL_TIMEOUT_MS = 30_000;
/** A long poll is answered after its own `timeout`; this is the margin past it. */
const TELEGRAM_LONG_POLL_GRACE_MS = 10_000;

type Fetch = typeof fetch;

/**
 * A refused Bot API call, carrying Telegram's own reason.
 *
 * The reason decides the caller's next move: a caption Telegram will never
 * accept is permanent, a lost connection is not, and an edit of a message that
 * is gone is over. Before this every failure was the bare HTTP status, so the
 * log, `/status` and the owner all had to guess which one it was.
 *
 * `description` may be empty when the reply carried no reason; it is never the
 * whole reply (see `scrubErrorDescription`).
 */
export class TelegramApiError extends Error {
  constructor(
    readonly status: number,
    readonly description: string,
  ) {
    super(describeTelegramApiError(status, description));
    this.name = 'TelegramApiError';
  }
}

function describeTelegramApiError(status: number, description: string): string {
  const base = `Telegram Bot API HTTP ${status}.`;
  return description === '' ? base : `${base} ${description}`;
}

/** A reason this long is past what a status line shows and past the log's budget. */
const MAX_ERROR_DESCRIPTION_CHARS = 200;
/** The token half of `bot123456789:AAH...` is the secret half; the id is not. */
const BOT_TOKEN_IN_TEXT = /\b(bot\d+:)[A-Za-z0-9_-]+/gu;

/** Telegram's reason, with any bot token in it hidden and the length capped. */
function scrubErrorDescription(description: string): string {
  const scrubbed = description.replace(BOT_TOKEN_IN_TEXT, '$1<token>');
  return sliceCodePoints(scrubbed, MAX_ERROR_DESCRIPTION_CHARS);
}

/** FIFO send lane per Telegram chat, shared by every producer to preserve
 * message order. Calls without `chat_id` (such as `getUpdates`) bypass the
 * queue so a slow send cannot block inbound polling.
 */
export class TelegramChatQueue {
  private readonly lanes = new Map<string, Promise<unknown>>();

  run<T>(chatId: string | undefined, task: () => Promise<T>): Promise<T> {
    if (chatId === undefined) return task();
    // The stored tail never rejects, so one failed send cannot poison the lane
    // behind it. The caller still gets the real rejection from `result`.
    const previous = this.lanes.get(chatId) ?? Promise.resolve();
    const result = previous.then(task);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.lanes.set(chatId, tail);
    logDetachedRejection(
      tail.then(() => {
        // Only the lane's own tail clears it: a later send has already replaced
        // this entry, and deleting it then would let the next call jump the lane.
        if (this.lanes.get(chatId) === tail) this.lanes.delete(chatId);
      }),
      'remote: clear a finished send lane',
    );
    return result;
  }

  /** Chats with a send still in flight or queued. Test and diagnostic use. */
  get pendingChats(): number {
    return this.lanes.size;
  }
}

/**
 * One Bot API call, honouring `retry_after` on a 429.
 *
 * The previous behaviour threw on any non-2xx, which for a rate limit meant the
 * outbox retried it on its own escalating schedule -- landing the message out of
 * order -- while a narration or warning was simply logged and lost. Waiting the
 * interval Telegram names and retrying in place keeps the message, and keeps it
 * in its lane.
 */
async function postTelegramAttempt(
  fetchImpl: Fetch,
  token: string,
  method: string,
  body: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{
  response: Response;
  parsed: z.infer<typeof TelegramResponseSchema> | undefined;
}> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const callSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: callSignal,
    });
    return { response, parsed: safeParse(await readJson(response, callSignal)) };
  } catch (err) {
    if (deadline.aborted && !signal?.aborted) {
      throw new Error(
        `Telegram Bot API ${method} got no answer in ${timeoutMs / 1_000} s; the connection was likely lost.`,
      );
    }
    throw err;
  }
}

export async function postTelegram(
  fetchImpl: Fetch,
  token: string,
  method: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
  options?: { retryRateLimit?: boolean; timeoutMs?: number },
): Promise<unknown> {
  const retries = options?.retryRateLimit === false ? 0 : MAX_RATE_LIMIT_RETRIES;
  const timeoutMs = options?.timeoutMs ?? callTimeoutMs(body);
  for (let attempt = 0; ; attempt += 1) {
    const { response, parsed } = await postTelegramAttempt(
      fetchImpl,
      token,
      method,
      body,
      timeoutMs,
      signal,
    );
    const reason = scrubErrorDescription(parsed?.description ?? '');
    if (response.status === RATE_LIMIT_STATUS) {
      const retryAfterMs = Math.min(
        Math.max(parsed?.parameters?.retry_after ?? 1, 1) * 1_000,
        MAX_RETRY_AFTER_MS,
      );
      if (attempt >= retries) throw new TelegramRateLimitError(retryAfterMs, reason);
      await sleepOrThrow(
        retryAfterMs,
        signal,
        () => new Error('Telegram send aborted while rate-limited.'),
      );
      continue;
    }
    // An edit that changes nothing is refused with a 400, but the message
    // already shows what was asked for: there is nothing to fail.
    if (isNotModified(parsed)) return parsed?.result ?? true;
    if (!response.ok) throw new TelegramApiError(response.status, reason);
    if (!parsed) throw new Error(`Telegram Bot API returned an unreadable ${method} response.`);
    if (!parsed.ok) throw new TelegramApiError(response.status, reason);
    return parsed.result;
  }
}

/**
 * True for the 400 Telegram answers when a message's markup cannot be parsed.
 *
 * It is a property of that chunk, not of the chat: the same text without its tags
 * always goes through, so a caller may resend that one chunk once as plain text.
 */
export function isTelegramParseEntitiesError(err: unknown): boolean {
  return (
    err instanceof TelegramApiError &&
    err.status === 400 &&
    /(?:can'?t|cannot) parse entities/iu.test(err.description)
  );
}

/**
 * A 429 the caller chose not to (or could no longer) wait out in place.
 *
 * It is a `TelegramApiError` like every other refusal, so a caller that only
 * reads the status still classifies it, while a caller that can use the
 * interval -- the live bubble, which waits and then renders its newest state --
 * reads `retryAfterMs`.
 */
class TelegramRateLimitError extends TelegramApiError {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number, description: string) {
    super(RATE_LIMIT_STATUS, description);
    this.name = 'TelegramRateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

/** A throttled or failed call can carry a non-JSON body; that is not an error
 *  worth masking the HTTP status with. */
async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  try {
    return await readResponseJson(response);
  } catch (err) {
    // A body cut off by the deadline is a lost connection, not a bad payload.
    if (signal.aborted) throw err;
    return undefined;
  }
}

/** `getUpdates` carries its own long-poll `timeout` in seconds; others none. */
function callTimeoutMs(body: Record<string, unknown>): number {
  const longPoll = body.timeout;
  return typeof longPoll === 'number' && longPoll > 0
    ? longPoll * 1_000 + TELEGRAM_LONG_POLL_GRACE_MS
    : TELEGRAM_CALL_TIMEOUT_MS;
}

function isNotModified(parsed: z.infer<typeof TelegramResponseSchema> | undefined): boolean {
  return parsed?.ok === false && /message is not modified/i.test(parsed.description ?? '');
}

function safeParse(payload: unknown): z.infer<typeof TelegramResponseSchema> | undefined {
  const parsed = TelegramResponseSchema.safeParse(payload);
  return parsed.success ? parsed.data : undefined;
}
