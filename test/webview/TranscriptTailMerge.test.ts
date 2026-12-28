import { describe, expect, it } from 'vitest';
import type { TranscriptRowWindow } from '../../src/sidebar/messageBridge';
import {
  reconstructSyncedRows,
  type AppMessage,
  type SyncedPersistedRow,
} from '../../webview-ui/src/messageOps';
import {
  mergeTailSync,
  olderRowsRejection,
  prependOlderRows,
} from '../../webview-ui/src/transcriptTailMerge';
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

describe('trimming a chat the reader has left', () => {
  const tabOf = (id: string) => ({ id, title: id, createdAt: 0, updatedAt: 0 });
  function syncTo(state: State, activeId: string): State {
    return reducer(state, {
      type: 'SESSION_SYNC',
      activeId,
      tabs: [tabOf('c1'), tabOf('c2')],
      history: [],
      archived: [],
      messagesById: {},
      rowWindowById: {},
    });
  }
  function heldChat(rows: SyncedPersistedRow[], totalMsgs: number): State {
    return stateWith({
      messagesById: { c1: heldOf(rows) },
      rowWindowById: { c1: window(0, totalMsgs, 1) },
      syncedIds: new Set(['c1']),
    });
  }

  it('keeps only the host tail of an idle chat once the reader switches away', () => {
    const next = syncTo(heldChat(indexed(0, 300), 300), 'c2');
    expect(msgIndexes(next.messagesById.c1 ?? [])).toEqual(
      Array.from({ length: 200 }, (_, index) => index + 100),
    );
    expect(next.rowWindowById.c1).toEqual(window(100, 300, 1));
  });

  it('keeps the active chat whole', () => {
    const next = syncTo(heldChat(indexed(0, 300), 300), 'c1');
    expect(next.messagesById.c1).toHaveLength(300);
    expect(next.rowWindowById.c1).toEqual(window(0, 300, 1));
  });

  it('keeps a streaming chat whole even when it is not the active one', () => {
    const state = { ...heldChat(indexed(0, 300), 300), streamingIds: new Set(['c1']) };
    const next = syncTo(state, 'c2');
    expect(next.messagesById.c1).toHaveLength(300);
    expect(next.rowWindowById.c1).toEqual(window(0, 300, 1));
  });

  it('drops index-less rows before the tail and keeps the ones after it', () => {
    const rows = [
      row(undefined, 'early note', 'assistant'),
      ...indexed(0, 250),
      row(undefined, 'late note', 'assistant'),
    ];
    const next = syncTo(heldChat(rows, 250), 'c2');
    const contents = (next.messagesById.c1 ?? []).map((message) => message.content);
    expect(contents).toHaveLength(201);
    expect(contents[0]).toBe('m50');
    expect(contents.at(-1)).toBe('late note');
    expect(contents).not.toContain('early note');
  });

  it('leaves a chat that fits in the tail as it is', () => {
    const next = syncTo(heldChat(indexed(0, 50), 50), 'c2');
    expect(next.messagesById.c1).toHaveLength(50);
    expect(next.rowWindowById.c1).toEqual(window(0, 50, 1));
  });
});

describe('tail sync across an epoch change', () => {
  it('drops the held rows before the tail, so a later load of older rows repeats none', () => {
    // A stray tool row at msgIndex 1 that the tail does not carry: only the epoch-change cut drops it.
    const strayTool: SyncedPersistedRow = {
      role: 'tool',
      content: 'm1',
      toolName: 'edit_file',
      toolCallId: 'a',
      toolResult: 'ok',
      toolResultTotal: 2,
      msgIndex: 1,
    };
    const heldRows = indexed(0, 6);
    heldRows[1] = strayTool;
    const held = heldOf(heldRows);
    const merged = mergeTailSync(held, window(0, 6, 1), window(3, 8, 2), indexed(3, 8));
    expect(msgIndexes(merged.messages)).toEqual([3, 4, 5, 6, 7]);
    expect(merged.messages.some((message) => message.toolCallId === 'a')).toBe(false);
    expect(merged.window).toEqual(window(3, 8, 2));

    const withOlder = prependOlderRows(merged.messages, indexed(0, 3));
    const indexes = msgIndexes(withOlder);
    expect(indexes).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(new Set(indexes).size).toBe(indexes.length);
  });

  it('keeps the held prefix when the epoch holds, and still repeats no msgIndex', () => {
    const held = heldOf(indexed(0, 6));
    const merged = mergeTailSync(held, window(0, 6, 1), window(3, 8, 1), indexed(3, 8));
    const indexes = msgIndexes(merged.messages);
    expect(indexes).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(new Set(indexes).size).toBe(indexes.length);
  });
});
