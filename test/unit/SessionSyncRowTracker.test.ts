import { describe, expect, it } from 'vitest';
import { buildSessionSyncMessage } from '../../src/sidebar/sidebarPayloads';
import {
  SessionSyncRowTracker,
  recordingSessionSyncPost,
} from '../../src/sidebar/sessionSyncRowTracker';
import type { SessionSyncMsg } from '../../src/sidebar/messageBridge';
import type {
  ConversationRuntime,
  SidebarRuntime,
} from '../../src/sidebar/conversation/sessionTypes';

const chat = (id: string, text = id): ConversationRuntime =>
  ({
    id,
    title: id,
    createdAt: 0,
    updatedAt: 0,
    messages: [{ role: 'user', content: text }],
  }) as ConversationRuntime;

const session = (
  conversations: ConversationRuntime[],
  activeConversationId: string,
): SidebarRuntime => ({
  activeConversationId,
  conversations,
  history: [],
});

/**
 * One host sync through the same path `SidebarProvider.postSessionSync` uses:
 * retain the open ids, build with the held-rows predicate, post through the recorder.
 * Returns the message the view received, or undefined when no view was there.
 */
function syncOnce(
  tracker: SessionSyncRowTracker,
  sidebar: SidebarRuntime,
  streaming: ReadonlySet<string>,
  hasView = true,
): SessionSyncMsg | undefined {
  const openIds = new Set([
    ...sidebar.conversations.map((c) => c.id),
    sidebar.activeConversationId,
  ]);
  tracker.retainOpen(openIds);
  let received: SessionSyncMsg | undefined;
  const post = recordingSessionSyncPost(
    tracker,
    () => hasView,
    (msg: SessionSyncMsg) => {
      received = msg;
    },
  );
  post(
    buildSessionSyncMessage(sidebar, streaming, {
      sessionActiveMs: () => 0,
      rowsHeld: (id) => tracker.omitsRows(id, streaming, openIds),
    }),
  );
  return received;
}

const ids = (msg: SessionSyncMsg | undefined): string[] =>
  Object.keys(msg?.messagesById ?? {}).sort();

describe('SessionSyncRowTracker: which rows a sync leaves out', () => {
  it('leaves out a streaming open chat once the panel holds its rows', () => {
    const tracker = new SessionSyncRowTracker();
    const sidebar = session([chat('a'), chat('c')], 'a');
    const streaming = new Set(['c']);
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual(['a', 'c']);
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual(['a']);
  });

  it('still sends a streaming chat synced with zero rows, so it hydrates', () => {
    const tracker = new SessionSyncRowTracker();
    const sidebar = session(
      [chat('a'), { ...chat('c'), messages: [] } as ConversationRuntime],
      'a',
    );
    const streaming = new Set(['c']);
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual(['a', 'c']);
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual(['a', 'c']);
  });

  it('sends a streaming chat again after it left the open tabs and came back', () => {
    const tracker = new SessionSyncRowTracker();
    const streaming = new Set(['c']);
    syncOnce(tracker, session([chat('a'), chat('c')], 'a'), streaming);
    expect(ids(syncOnce(tracker, session([chat('a')], 'a'), streaming))).toEqual(['a']);
    expect(ids(syncOnce(tracker, session([chat('a'), chat('c')], 'a'), streaming))).toEqual([
      'a',
      'c',
    ]);
  });

  it('records nothing when no view received the sync', () => {
    const tracker = new SessionSyncRowTracker();
    const sidebar = session([chat('a'), chat('c')], 'a');
    const streaming = new Set(['c']);
    expect(syncOnce(tracker, sidebar, streaming, false)).toBeUndefined();
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual(['a', 'c']);
  });

  it('sends the active streaming chat again after the webview reports ready', () => {
    const tracker = new SessionSyncRowTracker();
    const sidebar = session([chat('a')], 'a');
    const streaming = new Set(['a']);
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual(['a']);
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual([]);
    tracker.reset();
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual(['a']);
  });

  it('sends a streaming chat once, after a mid-turn tell was consumed for it', () => {
    const tracker = new SessionSyncRowTracker();
    const sidebar = session([chat('a'), chat('c')], 'a');
    const streaming = new Set(['c']);
    syncOnce(tracker, sidebar, streaming);
    tracker.markTellConsumed('c');
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual(['a', 'c']);
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual(['a']);
  });

  it('never leaves out a chat that is not streaming', () => {
    const tracker = new SessionSyncRowTracker();
    const sidebar = session([chat('a'), chat('b')], 'a');
    expect(ids(syncOnce(tracker, sidebar, new Set()))).toEqual(['a']);
    expect(ids(syncOnce(tracker, sidebar, new Set()))).toEqual(['a']);
  });
});
