import { describe, expect, it } from 'vitest';
import { buildSessionSyncMessage } from '../../src/sidebar/sidebarPayloads';
import {
  SessionSyncRowTracker,
  forgetHeldRowsOnReady,
  recordingSessionSyncPost,
  rowSignatureOf,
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
    // Fixed, so a chat rebuilt for the next sync keeps its signature; an unset epoch
    // is seeded from the clock and two builds can land a millisecond apart.
    transcriptEpoch: 1,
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
  const signatureOf = (id: string) => rowSignatureOf(sidebar, id);
  const post = recordingSessionSyncPost(
    tracker,
    () => hasView,
    signatureOf,
    (msg: SessionSyncMsg) => {
      received = msg;
    },
  );
  post(
    buildSessionSyncMessage(sidebar, streaming, {
      sessionActiveMs: () => 0,
      rowsHeld: (id) => tracker.omitsRows(id, streaming, openIds, signatureOf(id)),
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
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual([]);
  });

  it('still sends a streaming chat synced with zero rows, so it hydrates', () => {
    const tracker = new SessionSyncRowTracker();
    const sidebar = session(
      [chat('a'), { ...chat('c'), messages: [] } as ConversationRuntime],
      'a',
    );
    const streaming = new Set(['c']);
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual(['a', 'c']);
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual(['c']);
  });

  it('sends a streaming chat again after it left the open tabs and came back', () => {
    const tracker = new SessionSyncRowTracker();
    const streaming = new Set(['c']);
    syncOnce(tracker, session([chat('a'), chat('c')], 'a'), streaming);
    expect(ids(syncOnce(tracker, session([chat('a')], 'a'), streaming))).toEqual([]);
    expect(ids(syncOnce(tracker, session([chat('a'), chat('c')], 'a'), streaming))).toEqual(['c']);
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
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual(['c']);
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual([]);
  });

  it('leaves out an idle active chat whose rows are unchanged, and sends it again after an append', () => {
    const tracker = new SessionSyncRowTracker();
    const active = chat('a');
    const sidebar = session([active, chat('c')], 'a');
    const streaming = new Set(['c']);
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual(['a', 'c']);
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual([]);
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual([]);
    active.messages.push({ role: 'assistant', content: 'reply' });
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual(['a']);
    expect(ids(syncOnce(tracker, sidebar, streaming))).toEqual([]);
  });

  it('sends an idle chat again when a non-append change moves its epoch', () => {
    const tracker = new SessionSyncRowTracker();
    const active = chat('a');
    const sidebar = session([active], 'a');
    expect(ids(syncOnce(tracker, sidebar, new Set()))).toEqual(['a']);
    expect(ids(syncOnce(tracker, sidebar, new Set()))).toEqual([]);
    active.transcriptEpoch = (active.transcriptEpoch ?? 0) + 1;
    expect(ids(syncOnce(tracker, sidebar, new Set()))).toEqual(['a']);
  });

  it('sends an idle chat again after a mid-turn tell was consumed for it', () => {
    const tracker = new SessionSyncRowTracker();
    const sidebar = session([chat('a')], 'a');
    syncOnce(tracker, sidebar, new Set());
    tracker.markTellConsumed('a');
    expect(ids(syncOnce(tracker, sidebar, new Set()))).toEqual(['a']);
  });

  it('a webview ready message clears the held rows, and other messages do not', () => {
    const tracker = new SessionSyncRowTracker();
    const sidebar = session([chat('a')], 'a');
    syncOnce(tracker, sidebar, new Set());
    forgetHeldRowsOnReady(tracker, { type: 'loadOlderRows' });
    expect(ids(syncOnce(tracker, sidebar, new Set()))).toEqual([]);
    forgetHeldRowsOnReady(tracker, { type: 'webviewReady' });
    expect(ids(syncOnce(tracker, sidebar, new Set()))).toEqual(['a']);
  });
});
