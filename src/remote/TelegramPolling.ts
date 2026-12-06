import { z } from 'zod';
import { MAX_TELEGRAM_UPDATE_RETRIES, TelegramAlbumCoordinator } from './TelegramAlbumBuffer';
import { TelegramUpdateSchema, telegramUpdateToEvent } from './TelegramInboundMapping';
import type { RemoteInboundDisposition, RemoteInboundEvent } from './types';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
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
  await dependencies.setCursor(TELEGRAM_CURSOR_KEY, String(update.update_id + 1));
  if (disposition.kind === 'handled') await disposition.afterHandled?.();
  return 'handled';
}

/** Polls Telegram while preserving disposition-before-cursor ordering. */
export async function pollTelegramUpdates(
  signal: AbortSignal,
  dependencies: TelegramPollingDependencies,
): Promise<void> {
  let offset = Number(dependencies.getCursor(TELEGRAM_CURSOR_KEY) ?? '0');
  let consecutiveFailures = 0;
  const retryState: UpdateRetryState = { retryingUpdateId: undefined, retryAttempts: 0 };
  if (!Number.isSafeInteger(offset) || offset < 0) offset = 0;
  while (!signal.aborted) {
    let updates: TelegramUpdate[];
    try {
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
      updates = z.array(TelegramUpdateSchema).parse(result);
      consecutiveFailures = 0;
    } catch (err) {
      if (signal.aborted) return;
      consecutiveFailures += 1;
      if (consecutiveFailures === 3) {
        dependencies.onError?.(
          `Forge Telegram polling is retrying: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const delay = Math.min(1_000 * 2 ** Math.min(consecutiveFailures - 1, 5), 30_000);
      await abortableSleep(delay, signal);
      continue;
    }
    if (updates.length === 0 && dependencies.albumCoordinator.hasPending) {
      await dependencies.albumCoordinator.flush(signal);
    }
    for (const update of updates.sort((a, b) => a.update_id - b.update_id)) {
      if (signal.aborted) return;
      if (await dependencies.albumCoordinator.accept(update, signal)) {
        offset = update.update_id + 1;
        continue;
      }
      // A non-album update ends any album in flight before it is handled.
      if (dependencies.albumCoordinator.hasPending) {
        await dependencies.albumCoordinator.flush(signal);
      }
      const outcome = await processSingleUpdate(update, dependencies, retryState, signal);
      if (outcome === 'retry') break;
      offset = update.update_id + 1;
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
