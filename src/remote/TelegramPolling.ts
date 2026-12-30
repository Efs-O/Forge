import { z } from 'zod';
import { MAX_TELEGRAM_UPDATE_RETRIES, TelegramAlbumCoordinator } from './TelegramAlbumBuffer';
import { TelegramUpdateSchema, telegramUpdateToEvent } from './TelegramInboundMapping';
import { TelegramApiError } from './telegramSendQueue';
import type { RemoteInboundDisposition, RemoteInboundEvent } from './types';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import { logDetachedRejection } from '../util/detachedPromise';
import { abortableSleep } from '../util/abortableSleep';

const log = getLogger();

const SLOW_ACKNOWLEDGEMENT_MS = 3_000;

type TelegramCall = (
  method: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<unknown>;
type TextOrVoiceEvent = Extract<
  RemoteInboundEvent,
  { kind: 'text' | 'voice' | 'unsupported_media' }
>;

export interface TelegramPollingDependencies {
  call: TelegramCall;
  getCursor: (key: string) => string | undefined;
  setCursor: (key: string, value: string) => Promise<void>;
  getHandler: () => ((event: RemoteInboundEvent) => Promise<RemoteInboundDisposition>) | undefined;
  acknowledge: (
    event: TextOrVoiceEvent,
    disposition: RemoteInboundDisposition,
    signal: AbortSignal,
  ) => Promise<void>;
  albumCoordinator: TelegramAlbumCoordinator;
  onError?: ((message: string) => void) | undefined;
}

export const TELEGRAM_CURSOR_KEY = 'telegram:update-offset';

type TelegramUpdate = z.infer<typeof TelegramUpdateSchema>;

interface UpdateRetryState {
  retryingUpdateId: number | undefined;
  retryAttempts: number;
}

/**
 * One poller run's state, shared so a failure mid-batch leaves the cursor where
 * the failure landed, and so a standing refusal is named once instead of on every
 * pass.
 */
interface PollLoopState {
  offset: number;
  /**
   * Consecutive failed poll iterations, a fetch or a batch alike, and the only
   * thing the backoff schedule reads. It is cleared by a whole iteration that
   * succeeded, so a batch that keeps throwing escalates 1 s -> 30 s instead of
   * being reset by the fetch that follows it.
   */
  consecutiveFailures: number;
  /**
   * Consecutive failed `getUpdates` calls, kept apart from batch failures: an
   * outage is named once three fetches have passed, and a batch failing beside
   * it must not hide that notice or shorten its schedule.
   */
  fetchFailures: number;
  /** This batch's failure has been named; cleared when a batch completes. */
  batchFaultNamed: boolean;
  tokenRejected: boolean;
  conflictNamed: boolean;
}

/** The stored cursor, or 0 when it is missing or not a usable offset. */
function cursorOffset(cursor: string | undefined): number {
  const offset = Number(cursor ?? '0');
  return Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
}

const TelegramWebhookSchema = z.object({ url: z.string() });

/**
 * One diagnostic at poll start: a webhook holds this bot, so `getUpdates` answers
 * 409 and no message arrives by polling. Forge never deletes it -- whether the
 * webhook or the poller wins is the owner's decision.
 */
async function reportWebhookIfNeeded(
  dependencies: TelegramPollingDependencies,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  try {
    const parsed = TelegramWebhookSchema.safeParse(
      await dependencies.call('getWebhookInfo', {}, signal),
    );
    if (!parsed.success || parsed.data.url === '') return;
    dependencies.onError?.(
      `Forge Telegram has a webhook set at ${parsed.data.url}; remove it to deliver messages by polling.`,
    );
  } catch (err) {
    // A diagnostic that cannot be read must not cost the poller its updates.
    log.warn(`[remote:telegram] getWebhookInfo failed: ${describeError(err)}`);
  }
}

/**
 * Names a refusal that will not fix itself, and answers whether polling should
 * stop. A rejected token never starts working on its own, so retrying it forever
 * only hides the fix; a conflicting poller or webhook may go away, so that one
 * keeps trying on the backoff schedule.
 */
function nameStandingFailure(
  err: unknown,
  dependencies: TelegramPollingDependencies,
  state: PollLoopState,
): boolean {
  if (!(err instanceof TelegramApiError)) return false;
  if (err.status === 401) {
    if (!state.tokenRejected) {
      state.tokenRejected = true;
      dependencies.onError?.(
        'Forge Telegram polling stopped: the bot token was rejected. Set it again with "Forge: Pair Telegram".',
      );
    }
    return true;
  }
  if (err.status === 409 && !state.conflictNamed) {
    state.conflictNamed = true;
    dependencies.onError?.(
      `Forge Telegram cannot deliver updates: another poller or a webhook holds this bot (${describeError(err)}).`,
    );
  }
  return false;
}

/** Waits out the existing 1 s -> 30 s schedule, from the failure count. */
async function backOff(state: PollLoopState, signal: AbortSignal): Promise<void> {
  const delay = Math.min(1_000 * 2 ** Math.min(state.consecutiveFailures - 1, 5), 30_000);
  await abortableSleep(delay, signal);
}

/** One `getUpdates` call and its parse. */
async function fetchUpdates(
  offset: number,
  dependencies: TelegramPollingDependencies,
  signal: AbortSignal,
): Promise<TelegramUpdate[]> {
  const result = await dependencies.call(
    'getUpdates',
    {
      offset,
      // Give a photo group a short chance to deliver its next update.
      // Telegram may split one album across long-poll responses.
      timeout: dependencies.albumCoordinator.hasPending ? 1 : 25,
      allowed_updates: ['message', 'callback_query'],
    },
    signal,
  );
  return z.array(TelegramUpdateSchema).parse(result);
}

/**
 * One batch of updates, in id order. A throw leaves `state.offset` where the
 * failure landed, so the update that threw is fetched again and the ones already
 * handled are not replayed.
 */
async function runBatch(
  updates: TelegramUpdate[],
  state: PollLoopState,
  dependencies: TelegramPollingDependencies,
  retryState: UpdateRetryState,
  signal: AbortSignal,
): Promise<void> {
  if (updates.length === 0 && dependencies.albumCoordinator.hasPending) {
    await dependencies.albumCoordinator.flush(signal);
    return;
  }
  for (const update of updates.sort((a, b) => a.update_id - b.update_id)) {
    if (signal.aborted) return;
    if (await dependencies.albumCoordinator.accept(update, signal)) {
      state.offset = update.update_id + 1;
      continue;
    }
    // A non-album update ends any album in flight before it is handled.
    if (dependencies.albumCoordinator.hasPending) {
      await dependencies.albumCoordinator.flush(signal);
    }
    const outcome = await processSingleUpdate(update, dependencies, retryState, signal);
    if (outcome === 'retry') return;
    state.offset = update.update_id + 1;
  }
}

async function acknowledgeUpdateOutcome(
  update: TelegramUpdate,
  event: ReturnType<typeof telegramUpdateToEvent>,
  disposition: RemoteInboundDisposition,
  dependencies: TelegramPollingDependencies,
  signal: AbortSignal,
): Promise<void> {
  // A rejection for an unsupported media type is the whole point of that
  // update, so it goes through the same acknowledgement path as a text or
  // voice rejection and gets armed for transient deletion.
  if (
    event &&
    (event.kind === 'text' || event.kind === 'voice' || event.kind === 'unsupported_media')
  ) {
    const acknowledgementStartedAt = Date.now();
    await dependencies.acknowledge(event, disposition, signal);
    const acknowledgementMs = Date.now() - acknowledgementStartedAt;
    if (acknowledgementMs >= SLOW_ACKNOWLEDGEMENT_MS) {
      log.info(
        `[remote:telegram] acknowledgement for update ${update.update_id} took ${acknowledgementMs} ms`,
      );
    }
  }
  if (update.callback_query) {
    const callbackAnswer =
      disposition.kind === 'rejected'
        ? disposition.reason.slice(0, 200)
        : event === undefined || (event.kind === 'selection' && event.action === 'noop')
          ? undefined
          : 'Received';
    await dependencies
      .call(
        'answerCallbackQuery',
        {
          callback_query_id: update.callback_query.id,
          ...(callbackAnswer ? { text: callbackAnswer } : {}),
        },
        signal,
      )
      .catch((error: unknown) => {
        // The update is already handled; this only tells Telegram's client
        // to stop showing its "waiting" spinner, so it cannot change the
        // answer, but a lost one is worth seeing.
        log.warn(`[telegram] answerCallbackQuery failed: ${describeError(error)}`);
      });
  }
}

async function processSingleUpdate(
  update: TelegramUpdate,
  dependencies: TelegramPollingDependencies,
  retryState: UpdateRetryState,
  signal: AbortSignal,
): Promise<'handled' | 'retry'> {
  const updateLagMs =
    update.message?.date === undefined
      ? undefined
      : Math.max(0, Date.now() - update.message.date * 1_000);
  const event = telegramUpdateToEvent(update);
  let disposition: RemoteInboundDisposition = event
    ? { kind: 'retry', reason: 'remote event handler is unavailable' }
    : { kind: 'handled' };
  const handler = dependencies.getHandler();
  if (event && handler) {
    try {
      disposition = await handler(event);
    } catch (err) {
      disposition = {
        kind: 'retry',
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }
  if (disposition.kind === 'retry') {
    if (update.update_id === retryState.retryingUpdateId) retryState.retryAttempts += 1;
    else {
      retryState.retryingUpdateId = update.update_id;
      retryState.retryAttempts = 1;
    }
    if (retryState.retryAttempts >= MAX_TELEGRAM_UPDATE_RETRIES) {
      disposition = { kind: 'rejected', reason: disposition.reason };
      retryState.retryingUpdateId = undefined;
      retryState.retryAttempts = 0;
    }
  } else if (update.update_id === retryState.retryingUpdateId) {
    retryState.retryingUpdateId = undefined;
    retryState.retryAttempts = 0;
  }
  await acknowledgeUpdateOutcome(update, event, disposition, dependencies, signal);
  logTelegramUpdate(update, disposition, updateLagMs);
  if (disposition.kind === 'retry') return 'retry';
  // The cursor moves before the tail runs, so a crash between the two replays the
  // update rather than losing its tail. A throw from `setCursor` propagates: the
  // offset stays where it was and Telegram delivers this update again.
  await dependencies.setCursor(TELEGRAM_CURSOR_KEY, String(update.update_id + 1));
  if (disposition.kind !== 'handled') return 'handled';
  try {
    await disposition.afterHandled?.();
  } catch (err) {
    // The update is handled and its cursor has moved, so replaying it would run
    // the tail a second time. Report it once and keep polling.
    dependencies.onError?.(
      `Forge Telegram could not finish update ${update.update_id}: ${describeError(err)}`,
    );
  }
  return 'handled';
}

/** Polls Telegram while preserving disposition-before-cursor ordering. */
export async function pollTelegramUpdates(
  signal: AbortSignal,
  dependencies: TelegramPollingDependencies,
): Promise<void> {
  const state: PollLoopState = {
    offset: cursorOffset(dependencies.getCursor(TELEGRAM_CURSOR_KEY)),
    consecutiveFailures: 0,
    fetchFailures: 0,
    batchFaultNamed: false,
    tokenRejected: false,
    conflictNamed: false,
  };
  const retryState: UpdateRetryState = { retryingUpdateId: undefined, retryAttempts: 0 };
  // Detached on purpose: the diagnostic explains a 409 it cannot prevent, so it
  // must never hold up the first update behind a slow or missing answer.
  logDetachedRejection(
    reportWebhookIfNeeded(dependencies, signal),
    'remote: Telegram webhook diagnostic',
  );
  while (!signal.aborted) {
    let updates: TelegramUpdate[];
    try {
      updates = await fetchUpdates(state.offset, dependencies, signal);
      state.fetchFailures = 0;
    } catch (err) {
      if (signal.aborted) return;
      if (nameStandingFailure(err, dependencies, state)) return;
      // An outage repeats every second, so it is named once three fetches have
      // passed; the schedule below keeps retrying it either way.
      state.consecutiveFailures += 1;
      state.fetchFailures += 1;
      // A conflict already named above is not named again here: the owner was
      // told what to fix, and a vaguer "retrying" line adds noise and nothing.
      const alreadyNamed =
        err instanceof TelegramApiError && err.status === 409 && state.conflictNamed;
      if (state.fetchFailures === 3 && !alreadyNamed) {
        dependencies.onError?.(`Forge Telegram polling is retrying: ${describeError(err)}`);
      }
      await backOff(state, signal);
      continue;
    }
    try {
      await runBatch(updates, state, dependencies, retryState, signal);
      // A whole iteration succeeded, so the schedule starts over and the next
      // failure backs off from one second again.
      state.consecutiveFailures = 0;
      state.batchFaultNamed = false;
    } catch (err) {
      // Nothing here ends the poll: the batch is retried from the cursor it
      // reached, so one update that cannot be handled cannot stop the others.
      if (signal.aborted) return;
      if (nameStandingFailure(err, dependencies, state)) return;
      state.consecutiveFailures += 1;
      if (!state.batchFaultNamed) {
        state.batchFaultNamed = true;
        dependencies.onError?.(
          `Forge Telegram stopped mid-batch and will retry from its last good update: ${describeError(err)}`,
        );
      }
      await backOff(state, signal);
    }
  }
}

function logTelegramUpdate(
  update: z.infer<typeof TelegramUpdateSchema>,
  disposition: RemoteInboundDisposition,
  lagMs: number | undefined,
): void {
  const lag = lagMs === undefined ? 'n/a' : String(lagMs);
  const message = update.message;
  const callback = update.callback_query?.data;
  const command = message?.text?.trim().match(/^(\/[A-Za-z0-9_]+)/u)?.[1];
  const what = command
    ? `cmd ${command}`
    : callback !== undefined
      ? `callback ${callback.split(':', 1)[0]}`
      : message?.voice
        ? 'voice'
        : message?.photo || message?.document || message?.caption
          ? 'media'
          : message?.text !== undefined
            ? `text(${message.text.length} chars)`
            : 'other';
  const reason =
    disposition.kind === 'rejected' || disposition.kind === 'retry'
      ? `: ${disposition.reason}`
      : '';
  log.info(
    `[remote:telegram] update ${update.update_id} ${what} lag=${lag} -> ${disposition.kind}${reason}`,
  );
}
