import type { RemoteOutboxRecord, RemoteRequestRecord } from './types';
import { OUTBOX_STATE_ROLE, type RemoteStoreState } from './RemoteStoreSchemas';

export function remoteDedupKey(channel: string, chatId: string, messageId: string): string {
  return `${channel}\u0000${chatId}\u0000${messageId}`;
}

export function pendingOutbox(
  state: RemoteStoreState,
  channel?: RemoteOutboxRecord['channel'],
): RemoteOutboxRecord[] {
  return state.outbox.filter(
    (item) =>
      OUTBOX_STATE_ROLE[item.state] === 'deliverable' &&
      (channel === undefined || item.channel === channel),
  );
}

export function outboxHealth(state: RemoteStoreState): {
  pending: number;
  sending: number;
  abandoned: number;
} {
  const roleCount = (role: 'deliverable' | 'in_flight') =>
    state.outbox.filter((item) => OUTBOX_STATE_ROLE[item.state] === role).length;
  return {
    pending: roleCount('deliverable'),
    sending: roleCount('in_flight'),
    abandoned: state.outbox.filter((item) => item.state === 'abandoned').length,
  };
}

export function requestHealth(state: RemoteStoreState): {
  queued: number;
  running: number;
  unknown: number;
} {
  return {
    queued: state.requests.filter((item) => item.state === 'queued').length,
    running: state.requests.filter((item) => item.state === 'running').length,
    unknown: state.requests.filter((item) => item.state === 'unknown').length,
  };
}

/** How far back `/status` counts a chat's abandoned replies. Older rows are kept but not shown. */
export const ABANDONED_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Replies to one chat that were given up on inside the window. Scoped to the chat the card
 * is for (channel and chat id), so another chat's abandoned rows never appear on it.
 */
export function abandonedForChat(
  state: RemoteStoreState,
  channel: RemoteOutboxRecord['channel'],
  chatId: string,
  now: number,
): number {
  const since = now - ABANDONED_WINDOW_MS;
  return state.outbox.filter(
    (item) =>
      item.state === 'abandoned' &&
      item.channel === channel &&
      item.chatId === chatId &&
      item.updatedAt >= since,
  ).length;
}

/**
 * Replies to one chat that are still waiting to be delivered. Scoped like `abandonedForChat`,
 * so the `/status` card for a chat counts only that chat's notifications.
 */
export function pendingForChat(
  state: RemoteStoreState,
  channel: RemoteOutboxRecord['channel'],
  chatId: string,
): number {
  return state.outbox.filter(
    (item) =>
      OUTBOX_STATE_ROLE[item.state] === 'deliverable' &&
      item.channel === channel &&
      item.chatId === chatId,
  ).length;
}

export function requestHealthForConversation(
  state: RemoteStoreState,
  conversationId: string,
): { queued: number; running: number; unknown: number } {
  const count = (status: RemoteRequestRecord['state']) =>
    state.requests.filter(
      (item) =>
        typeof item.conversationId === 'string' &&
        item.conversationId.length > 0 &&
        item.conversationId === conversationId &&
        item.state === status,
    ).length;
  return { queued: count('queued'), running: count('running'), unknown: count('unknown') };
}
