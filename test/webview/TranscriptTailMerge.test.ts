import { describe, expect, it } from 'vitest';
import type { TranscriptRowWindow } from '../../src/sidebar/messageBridge';
import {
  reconstructSyncedRows,
  type AppMessage,
  type SyncedPersistedRow,
} from '../../webview-ui/src/messageOps';
import { mergeTailSync, olderRowsRejection } from '../../webview-ui/src/transcriptTailMerge';
import { initialState, type State } from '../../webview-ui/src/appState';
import { reducer } from '../../webview-ui/src/reducer';

function row(
  msgIndex: number | undefined,
  content: string,
  role: 'user' | 'assistant' = 'user',
): SyncedPersistedRow {
  return msgIndex === undefined ? { role, content } : { role, content, msgIndex };
}

/** Rows `from` ..< `to`, each `m<index>` so matching is by text as in production. */
function indexed(from: number, to: number): SyncedPersistedRow[] {
  return Array.from({ length: to - from }, (_, offset) => row(from + offset, `m${from + offset}`));
}

function heldOf(rows: SyncedPersistedRow[]): AppMessage[] {
  return reconstructSyncedRows(rows);
}

function msgIndexes(messages: AppMessage[]): Array<number | undefined> {
  return messages.map((message) => message.msgIndex);
}

function window(firstMsg: number, totalMsgs: number, epoch: number): TranscriptRowWindow {
  return { firstMsg, totalMsgs, epoch };
}

describe('mergeTailSync', () => {
  it('keeps held older rows as a prefix and matches only the tail against the host', () => {
    const held = heldOf(indexed(0, 10));
    const merged = mergeTailSync(held, window(0, 10, 7), window(5, 12, 7), indexed(5, 12));
    expect(merged.messages.map((message) => message.content)).toEqual(
      Array.from({ length: 12 }, (_, index) => `m${index}`),
    );
    expect(msgIndexes(merged.messages)).toEqual(Array.from({ length: 12 }, (_, index) => index));
    expect(merged.window).toEqual(window(0, 12, 7));
  });

  it('does not duplicate a repeated "continue" when the cut falls between two of them', () => {
    const held = heldOf([
      row(0, 'continue'),
      row(1, 'ok', 'assistant'),
      row(2, 'continue'),
      row(3, 'done', 'assistant'),
    ]);
    const merged = mergeTailSync(held, window(0, 4, 1), window(2, 4, 1), [
      row(2, 'continue'),
      row(3, 'done', 'assistant'),
    ]);
    expect(merged.messages.map((message) => message.content)).toEqual([
      'continue',
      'ok',
      'continue',
      'done',
    ]);
    expect(msgIndexes(merged.messages)).toEqual([0, 1, 2, 3]);
  });

  it('keeps an index-less row inside the older prefix where it sits', () => {
    const held = heldOf([
      row(0, 'a'),
      row(undefined, 'live note', 'assistant'),
      row(1, 'b'),
      row(2, 'c'),
    ]);
    const merged = mergeTailSync(held, window(0, 3, 1), window(2, 3, 1), [row(2, 'c')]);
    expect(merged.messages.map((message) => message.content)).toEqual(['a', 'live note', 'b', 'c']);
    expect(msgIndexes(merged.messages)).toEqual([0, undefined, 1, 2]);
  });

  it('drops the older prefix when the epoch moved', () => {
    const held = heldOf(indexed(0, 6));
    const merged = mergeTailSync(held, window(0, 6, 1), window(3, 6, 2), indexed(3, 6));
    expect(msgIndexes(merged.messages)).toEqual([3, 4, 5]);
    expect(merged.window).toEqual(window(3, 6, 2));
  });

  it('keeps the held window start when a tail sync moves the tail forward', () => {
    const held = heldOf(indexed(0, 6));
    const merged = mergeTailSync(held, window(0, 6, 1), window(2, 8, 1), indexed(2, 8));
    expect(msgIndexes(merged.messages)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(new Set(msgIndexes(merged.messages)).size).toBe(8);
    expect(merged.window?.firstMsg).toBe(0);
  });

  it('takes the host tail alone when no window was held', () => {
    const merged = mergeTailSync([], undefined, window(4, 6, 1), indexed(4, 6));
    expect(msgIndexes(merged.messages)).toEqual([4, 5]);
    expect(merged.window).toEqual(window(4, 6, 1));
  });
});

describe('olderRowsRejection', () => {
  it('accepts a reply that starts where the held rows start, at the same epoch', () => {
    expect(olderRowsRejection(window(5, 10, 3), { beforeMsg: 5, epoch: 3 })).toBeUndefined();
  });

  it('refuses a reply the host already marked as an error', () => {
    expect(olderRowsRejection(window(5, 10, 3), { beforeMsg: 5, epoch: 3, error: 'stale' })).toBe(
      'stale',
    );
  });

  it('refuses when nothing is held as a window', () => {
    expect(olderRowsRejection(undefined, { beforeMsg: 5, epoch: 3 })).toBe('no-window');
  });

  it('refuses a reply from another epoch', () => {
    expect(olderRowsRejection(window(5, 10, 3), { beforeMsg: 5, epoch: 4 })).toBe('epoch');
  });

  it('refuses a reply whose position is not the held start', () => {
    expect(olderRowsRejection(window(5, 10, 3), { beforeMsg: 4, epoch: 3 })).toBe('position');
  });
});

function stateWith(overrides: Partial<State>): State {
  return { ...initialState, ...overrides };
}

describe('SESSION_SYNC and OLDER_ROWS reducer', () => {
  const tab = { id: 'c1', title: 't', createdAt: 0, updatedAt: 0 };

  it('leaves the window of a live chat alone while its local tail is kept', () => {
    const local = heldOf(indexed(50, 55));
    const state = stateWith({
      messagesById: { c1: local },
      rowWindowById: { c1: window(50, 55, 1) },
      syncedIds: new Set(['c1']),
      streamingIds: new Set(['c1']),
    });
    const next = reducer(state, {
      type: 'SESSION_SYNC',
      activeId: 'c1',
      tabs: [{ ...tab, streaming: true }],
      history: [],
      archived: [],
      messagesById: { c1: indexed(50, 60) },
      rowWindowById: { c1: window(50, 60, 1) },
    });
    expect(next.messagesById.c1).toBe(local);
    expect(next.rowWindowById.c1).toEqual(window(50, 55, 1));
  });

  it('records the synced window for a chat it merges', () => {
    const next = reducer(stateWith({}), {
      type: 'SESSION_SYNC',
      activeId: 'c1',
      tabs: [tab],
      history: [],
      archived: [],
      messagesById: { c1: indexed(200, 205) },
      rowWindowById: { c1: window(200, 205, 9) },
    });
    expect(next.rowWindowById.c1).toEqual(window(200, 205, 9));
    expect(msgIndexes(next.messagesById.c1 ?? [])).toEqual([200, 201, 202, 203, 204]);
  });

  it('prepends an accepted older page and moves the window start down', () => {
    const state = stateWith({
      messagesById: { c1: heldOf(indexed(5, 10)) },
      rowWindowById: { c1: window(5, 10, 3) },
      olderRowsPendingIds: new Set(['c1']),
    });
    const next = reducer(state, {
      type: 'OLDER_ROWS',
      reply: {
        type: 'olderRows',
        conversationId: 'c1',
        beforeMsg: 5,
        firstMsg: 0,
        totalMsgs: 10,
        epoch: 3,
        rows: indexed(0, 5),
      },
    });
    expect(msgIndexes(next.messagesById.c1 ?? [])).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(next.rowWindowById.c1).toEqual(window(0, 10, 3));
    expect(next.olderRowsPendingIds.has('c1')).toBe(false);
  });

  it('drops an older page that no longer starts where it was asked to', () => {
    const local = heldOf(indexed(5, 10));
    const state = stateWith({
      messagesById: { c1: local },
      rowWindowById: { c1: window(5, 10, 3) },
      olderRowsPendingIds: new Set(['c1']),
    });
    const next = reducer(state, {
      type: 'OLDER_ROWS',
      reply: {
        type: 'olderRows',
        conversationId: 'c1',
        beforeMsg: 4,
        firstMsg: 0,
        totalMsgs: 10,
        epoch: 3,
        rows: indexed(0, 4),
      },
    });
    expect(next.messagesById.c1).toBe(local);
    expect(next.rowWindowById.c1).toEqual(window(5, 10, 3));
    expect(next.olderRowsPendingIds.has('c1')).toBe(false);
  });

  it('clears the pending request on a stale refusal and keeps the held rows', () => {
    const local = heldOf(indexed(5, 10));
    const state = stateWith({
      messagesById: { c1: local },
      rowWindowById: { c1: window(5, 10, 3) },
      olderRowsPendingIds: new Set(['c1']),
    });
    const next = reducer(state, {
      type: 'OLDER_ROWS',
      reply: {
        type: 'olderRows',
        conversationId: 'c1',
        beforeMsg: 5,
        firstMsg: 5,
        totalMsgs: 10,
        epoch: 3,
        rows: [],
        error: 'stale',
      },
    });
    expect(next.messagesById.c1).toBe(local);
    expect(next.olderRowsPendingIds.has('c1')).toBe(false);
  });
});
