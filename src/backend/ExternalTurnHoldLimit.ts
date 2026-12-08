import type { ExternalTurnHold } from './ExternalTurnHolds';

/** The conversation id `prepareExternalForRequest` writes its load claim under. A
 *  model load is not a chat, so it never takes a place from one. */
export const MODEL_LOAD_CONVERSATION_ID = 'model-load';

export const EXTERNAL_HOLD_CANCELLED = 'External model hold acquisition cancelled.';

/** What a waiting turn is told: the chats holding the places, and how many places the
 *  server has. Called when the wait starts and whenever that list changes. */
export interface ExternalTurnWaitNotice {
  running: ExternalTurnHold[];
  places: number;
}

/** Optional wait behaviour for a turn hold: cancellation, and the notice. */
export interface ExternalTurnWait {
  signal?: AbortSignal | undefined;
  onBlocked?: ((notice: ExternalTurnWaitNotice) => void) | undefined;
}

/** A hold on a server with a known number of places (`readServerPlaces`). */
export interface ExternalTurnLimit extends ExternalTurnWait {
  /** The server's places: how many other chats may hold it at once. */
  places: number;
  /** Whether another managed entry is the same server (same endpoint origin). */
  sameServer(otherModel: string): boolean;
}

/**
 * The other chats holding a place on `model`'s server, one per conversation. A hold
 * counts when it is on this entry or on a sibling entry of the same server. The
 * asking chat never counts against itself, and a model-load claim is not a chat.
 * Holds on other servers do not count. Sorted by title so the notice is stable.
 */
export function chatsUsingServer(
  holds: readonly ExternalTurnHold[],
  model: string,
  conversationId: string,
  sameServer: (otherModel: string) => boolean,
): ExternalTurnHold[] {
  const byChat = new Map<string, ExternalTurnHold>();
  for (const hold of holds) {
    if (hold.conversationId === conversationId) continue;
    if (hold.conversationId === MODEL_LOAD_CONVERSATION_ID) continue;
    if (hold.model !== model && !sameServer(hold.model)) continue;
    if (!byChat.has(hold.conversationId)) byChat.set(hold.conversationId, hold);
  }
  return [...byChat.values()].sort(
    (a, b) => a.title.localeCompare(b.title) || a.conversationId.localeCompare(b.conversationId),
  );
}

/** Sleep for `ms`, or reject at once when `signal` aborts. Leaves no timer behind. */
export function delayUnlessCancelled(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error(EXTERNAL_HOLD_CANCELLED));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error(EXTERNAL_HOLD_CANCELLED));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
