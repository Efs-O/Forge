import type { TranscriptRowWindow } from '../../src/sidebar/messageBridge';
import type { AppMessage } from './messageOps';
import type { Action, State } from './appState';
import {
  mergeTailSync,
  olderRowsRejection,
  prependOlderRows,
  trimToTail,
} from './transcriptTailMerge';

/** Reconcile the host's partial session snapshot with the webview's live cache. */
export function applySessionSync(
  state: State,
  action: Extract<Action, { type: 'SESSION_SYNC' }>,
): State {
  const hostStreaming = action.tabs.filter((tab) => tab.streaming).map((tab) => tab.id);
  const liveConversationIds = new Set([...state.streamingIds, ...hostStreaming]);
  // `messagesById` is a PARTIAL update — the host ships only the transcripts
  // that can be rendered right now (active + streaming + anything asked for),
  // because shipping all 52 was costing a second per tab switch. An absent id
  // means "unchanged", never "empty".
  const messagesById: Record<string, AppMessage[]> = { ...state.messagesById };
  const rowWindowById: Record<string, TranscriptRowWindow> = { ...state.rowWindowById };
  const syncedIds = new Set(state.syncedIds);
  for (const [id, rows] of Object.entries(action.messagesById)) {
    const local = state.messagesById[id] ?? [];
    // Stream tokens and tool events are the newest presentation state. A
    // periodic host checkpoint can be older; hydrate an empty/restored webview,
    // but keep an established live transcript until DONE. A cache that only
    // holds live rows - a prompt that reached a chat evicted below - is not
    // established while the host has more rows: keeping it hid the history.
    const established = state.syncedIds.has(id) || rows.length <= local.length;
    if (liveConversationIds.has(id) && local.length > 0 && established) {
      messagesById[id] = local;
    } else {
      const merged = mergeTailSync(
        local,
        state.rowWindowById[id],
        action.rowWindowById[id],
        rows,
        action.attachmentsRoot,
      );
      messagesById[id] = merged.messages;
      if (merged.window) rowWindowById[id] = merged.window;
      else delete rowWindowById[id];
    }
    syncedIds.add(id);
  }
  trimLeftChats(messagesById, rowWindowById, action.activeId, liveConversationIds);
  // Keep the visible active id even during a partial tab-list reconciliation,
  // so an undo the reader can still see files for is never stranded.
  const openIds = new Set([...action.tabs.map((tab) => tab.id), action.activeId]);
  const clankerByConversationId = new Map(state.clankerByConversationId);
  for (const conversationId of clankerByConversationId.keys()) {
    if (!openIds.has(conversationId)) clankerByConversationId.delete(conversationId);
  }
  for (const tab of action.tabs) {
    if (tab.clanker) clankerByConversationId.set(tab.id, true);
    else clankerByConversationId.delete(tab.id);
  }
  const pending = new Set([...state.checkpointPendingIds].filter((id) => openIds.has(id)));
  // A closed conversation is re-sent if it is shown again; bound this cache to
  // open tabs for the lifetime of the webview.
  for (const id of Object.keys(messagesById)) {
    if (!openIds.has(id)) {
      delete messagesById[id];
      delete rowWindowById[id];
    }
  }
  for (const id of syncedIds) {
    if (!(id in messagesById)) syncedIds.delete(id);
  }
  return {
    ...state,
    sessionHydrated: true,
    // Drop ids the host no longer lists (closed tabs): a lost DONE must not leave a
    // conversation showing as generating forever. `hostStreaming` re-adds anything the
    // host still reports live, and an id added on USER_SEND is always an open tab.
    streamingIds: new Set([
      ...[...state.streamingIds].filter((id) => openIds.has(id)),
      ...hostStreaming,
    ]),
    generatingIds: new Set([
      ...[...state.generatingIds].filter((id) => openIds.has(id)),
      ...hostStreaming,
    ]),
    checkpointPendingIds:
      pending.size === state.checkpointPendingIds.size ? state.checkpointPendingIds : pending,
    tabs: action.tabs,
    history: action.history,
    archived: action.archived,
    activeConversationId: action.activeId,
    clankerByConversationId,
    messagesById,
    rowWindowById,
    syncedIds,
  };
}

/** A chat the reader has left, and that is not streaming, keeps only its host tail. */
function trimLeftChats(
  messagesById: Record<string, AppMessage[]>,
  rowWindowById: Record<string, TranscriptRowWindow>,
  activeId: string,
  liveConversationIds: ReadonlySet<string>,
): void {
  for (const id of Object.keys(messagesById)) {
    const window = rowWindowById[id];
    if (id === activeId || liveConversationIds.has(id) || !window) continue;
    const trimmed = trimToTail(messagesById[id] ?? [], window);
    messagesById[id] = trimmed.messages;
    rowWindowById[id] = trimmed.window;
  }
}

/**
 * A `loadOlderRows` answer. Applied only while the held rows still start where
 * the request asked and the epoch has not moved; anything else is dropped, and a
 * `stale` refusal is followed by the host's fresh tail sync.
 */
export function applyOlderRows(
  state: State,
  action: Extract<Action, { type: 'OLDER_ROWS' }>,
): State {
  const { reply } = action;
  const olderRowsPendingIds = new Set(state.olderRowsPendingIds);
  olderRowsPendingIds.delete(reply.conversationId);
  const held = state.rowWindowById[reply.conversationId];
  if (olderRowsRejection(held, reply) !== undefined) {
    return { ...state, olderRowsPendingIds };
  }
  const local = state.messagesById[reply.conversationId] ?? [];
  return {
    ...state,
    olderRowsPendingIds,
    messagesById: {
      ...state.messagesById,
      [reply.conversationId]: prependOlderRows(local, reply.rows, reply.attachmentsRoot),
    },
    rowWindowById: {
      ...state.rowWindowById,
      [reply.conversationId]: {
        firstMsg: reply.firstMsg,
        totalMsgs: reply.totalMsgs,
        epoch: reply.epoch,
      },
    },
  };
}

export function applyOlderRowsRequested(state: State, conversationId: string): State {
  const olderRowsPendingIds = new Set(state.olderRowsPendingIds);
  olderRowsPendingIds.add(conversationId);
  return { ...state, olderRowsPendingIds };
}
