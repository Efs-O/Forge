import type { State } from './appState';
import type { AppMessage } from './messageOps';
import { formatDuration } from '../../src/util/formatDuration';

export function appendToConv(state: State, convId: string, msg: AppMessage): State {
  const existing = state.messagesById[convId] ?? [];
  return { ...state, messagesById: { ...state.messagesById, [convId]: [...existing, msg] } };
}

export function updateLastInConv(
  state: State,
  convId: string,
  updater: (last: AppMessage) => AppMessage,
): State {
  const existing = state.messagesById[convId] ?? [];
  if (existing.length === 0) return state;
  const updated = [...existing.slice(0, -1), updater(existing[existing.length - 1])];
  return { ...state, messagesById: { ...state.messagesById, [convId]: updated } };
}

export function resolveConvId(state: State, convId?: string): string {
  return convId ?? state.activeConversationId;
}

export function withoutKey<V>(map: Map<string, V>, id: string): Map<string, V> {
  if (!map.has(id)) return map;
  const next = new Map(map);
  next.delete(id);
  return next;
}

export function withoutId(set: Set<string>, id: string): Set<string> {
  if (!set.has(id)) return set;
  const next = new Set(set);
  next.delete(id);
  return next;
}

export function clearRecoveredBackendStartErrors(state: State, convId: string): State {
  const existing = state.messagesById[convId] ?? [];
  const remaining = existing.filter(
    (message) =>
      message.role !== 'error' ||
      !(
        message.content.startsWith('Backend failed to start:') ||
        message.content === 'Backend start cancelled.'
      ),
  );
  if (remaining.length === existing.length) return state;
  return { ...state, messagesById: { ...state.messagesById, [convId]: remaining } };
}

/**
 * Close an open reasoning span on the conversation's last row.
 *
 * A reasoning-only round ends at a tool call, not at prose, so `TOKEN` alone
 * would leave every thinking-then-tool round unmeasured - which on this agent
 * loop is most of them.
 */
export function sealReasoningSpan(state: State, cid: string): State {
  const rows = state.messagesById[cid] ?? [];
  const last = rows[rows.length - 1];
  if (last?.role !== 'assistant') return state;
  if (last.reasoningStartedAt === undefined || last.reasoningMs !== undefined) return state;
  return updateLastInConv(state, cid, (m) => ({
    ...m,
    reasoningMs: Date.now() - (m.reasoningStartedAt ?? Date.now()),
  }));
}

/**
 * ` · 2.1 s` for a wait worth reporting, and nothing at all for one that is not.
 *
 * The row only exists when the acquire ran past BACKEND_START_NOTICE_MS, so
 * every one of these is at least half a second; the floor here guards the case
 * where the READY frame follows almost immediately after, where a duration says
 * less than no duration would.
 */
export function elapsedSuffix(ms: number): string {
  const elapsed = formatDuration(ms, 500);
  return elapsed ? ` · ${elapsed}` : '.';
}
