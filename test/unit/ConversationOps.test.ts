import { describe, expect, it } from 'vitest';
import {
  opClearMessages,
  opArchiveLeastRecent,
  opDeleteConversation,
  opNewConversation,
  opRenameConversation,
  opRestoreConversation,
  opSetActiveConversationModel,
  opSetConversationModel,
} from '../../src/sidebar/conversation/ConversationOps';
import type { SidebarRuntime } from '../../src/sidebar/conversation/sessionTypes';
import { UNTITLED_TITLE } from '../../src/sidebar/conversation/sessionTypes';
import { applyCompactionWindow } from '../../src/sidebar/compaction/compactionWindow';
import { freezeTurnContextAndConsumeResumeNote } from '../../src/sidebar/turn/turnContext';
import {
  evictionBlockers,
  isConversationEvictable,
  remoteEvictionSignals,
  retentionBlockState,
  WebviewQueueState,
  type ConversationEvictionSignals,
} from '../../src/sidebar/evictionGate';

function sidebar(): SidebarRuntime {
  return {
    activeConversationId: 'active',
    conversations: [
      {
        id: 'active',
        title: 'Active',
        createdAt: 1,
        updatedAt: 1,
        active_model: 'claude',
        messages: [],
      },
      {
        id: 'other',
        title: 'Other',
        createdAt: 1,
        updatedAt: 1,
        active_model: 'codex',
        messages: [],
      },
    ],
    history: [],
  };
}

describe('opSetActiveConversationModel', () => {
  it('replaces the model pinned to the active conversation only', () => {
    const state = sidebar();
    state.conversations[0]!.contextTrimState = {
      reasoningDropped: 2,
      excerpts: new Map([['old-call', 2_000]]),
    };

    opSetActiveConversationModel(state, 'local-model');

    expect(state.conversations[0]?.active_model).toBe('local-model');
    expect(state.conversations[1]?.active_model).toBe('codex');
    expect(state.conversations[0]?.contextTrimState).toEqual({
      reasoningDropped: 0,
      excerpts: new Map(),
    });
  });

  it('clears the active conversation override when no model is selected', () => {
    const state = sidebar();

    opSetActiveConversationModel(state, null);

    expect(state.conversations[0]).not.toHaveProperty('active_model');
  });

  it('resets trim state when an addressed conversation changes model', () => {
    const state = sidebar();
    state.conversations[1]!.contextTrimState = {
      reasoningDropped: 1,
      excerpts: new Map([['old-call', 12_000]]),
    };

    expect(opSetConversationModel(state, 'other', 'local-model')).toBe(true);

    expect(state.conversations[1]?.contextTrimState).toEqual({
      reasoningDropped: 0,
      excerpts: new Map(),
    });
  });
});

describe('opNewConversation', () => {
  it('pins the supplied default so the tab cannot drift to another tab model', () => {
    const state = sidebar();

    const result = opNewConversation(state, 'codex');

    expect(result.atCap).toBe(false);
    if (result.atCap) return;
    const created = result.sidebar.conversations.find((c) => c.id === result.newId);
    expect(created?.active_model).toBe('codex');
  });

  it('can create without changing the visible active conversation', () => {
    const state = sidebar();
    const activeBefore = state.activeConversationId;
    const result = opNewConversation(state, 'codex', { activate: false });
    if (result.atCap) throw new Error('unexpected cap');
    expect(result.sidebar.activeConversationId).toBe(activeBefore);
    expect(result.newId).not.toBe(activeBefore);
    expect(
      result.sidebar.conversations.find((conv) => conv.id === result.newId)?.active_model,
    ).toBe('codex');
  });

  it('leaves the tab unpinned when there is no default model', () => {
    const state = sidebar();

    const result = opNewConversation(state, null);

    expect(result.atCap).toBe(false);
    if (result.atCap) return;
    const created = result.sidebar.conversations.find((c) => c.id === result.newId);
    expect(created).not.toHaveProperty('active_model');
  });
});

describe('opRestoreConversation', () => {
  it('can restore history without changing the visible active conversation', () => {
    const state = sidebar();
    state.history.push({
      id: 'archived',
      title: 'Archived',
      createdAt: 1,
      updatedAt: 1,
      messages: [{ role: 'user', content: 'remember me' }],
    });
    const result = opRestoreConversation(state, 'archived', { activate: false });
    if (!('ok' in result)) throw new Error('restore failed');
    expect(result.sidebar.activeConversationId).toBe('active');
    expect(result.sidebar.conversations.some((conv) => conv.id === 'archived')).toBe(true);
    expect(result.sidebar.history.some((conv) => conv.id === 'archived')).toBe(false);
  });
});

describe('conversation eviction ledger', () => {
  const clear: ConversationEvictionSignals = {
    streaming: false,
    activeRequestChain: false,
    workerChatActive: false,
    unattended: false,
    pendingApprovalActive: false,
    pendingApprovalQueued: false,
    pendingQuestion: false,
    unattributedRequest: false,
    hostQueue: false,
    webviewQueue: false,
    webviewDraft: false,
    beforeWebviewQueueReport: false,
    beforeWebviewDraftReport: false,
    remoteRuntimeUnavailable: false,
    remoteBinding: false,
    remoteIntakeQueue: false,
    agentAskPending: false,
  };
  const signals: (keyof ConversationEvictionSignals)[] = [
    'streaming',
    'activeRequestChain',
    'workerChatActive',
    'unattended',
    'pendingApprovalActive',
    'pendingApprovalQueued',
    'pendingQuestion',
    'unattributedRequest',
    'hostQueue',
    'webviewQueue',
    'webviewDraft',
    'beforeWebviewQueueReport',
    'beforeWebviewDraftReport',
    'remoteRuntimeUnavailable',
    'remoteBinding',
    'remoteIntakeQueue',
  ];

  it.each(signals)('%s blocks eviction and selects the next eligible chat', (signal) => {
    const state = sidebar();
    state.conversations = state.conversations.map((conversation, index) => ({
      ...conversation,
      id: `candidate-${index}`,
      updatedAt: index,
    }));
    const blocked = { ...clear, [signal]: true } as ConversationEvictionSignals;
    const archived = opArchiveLeastRecent(state, (conversation) =>
      conversation.id === 'candidate-0'
        ? isConversationEvictable(blocked)
        : isConversationEvictable(clear),
    );
    expect(archived?.conversations.map((conversation) => conversation.id)).toEqual(['candidate-0']);
  });

  it('evicts the least recently active chat when every signal is clear', () => {
    expect(isConversationEvictable(clear)).toBe(true);
    const state = sidebar();
    const archived = opArchiveLeastRecent(state, () => isConversationEvictable(clear));
    expect(archived?.conversations.map((conversation) => conversation.id)).toEqual(['other']);
  });

  it('has no undecided-changes signal, so a chat with un-kept changes is evictable', () => {
    // Archiving keeps the checkpoint stack, so "nobody pressed Keep or Undo"
    // stopped being a reason to refuse. A gate that grew the signal back would
    // pin every chat whose agent wrote files, forever.
    expect(clear).not.toHaveProperty('undecidedChanges');
    expect(evictionBlockers(clear)).toEqual([]);
    const state = sidebar();
    const archived = opArchiveLeastRecent(state, () => isConversationEvictable(clear));
    expect(archived?.conversations).toHaveLength(1);
  });

  it('names one label per blocking signal, and none for a clear chat', () => {
    expect(evictionBlockers({ ...clear, streaming: true })).toEqual(['running a turn']);
    expect(evictionBlockers({ ...clear, pendingApprovalActive: true })).toEqual([
      'waiting on a tool approval',
    ]);
    expect(evictionBlockers({ ...clear, remoteBinding: true })).toEqual(['bound to a remote chat']);
    // An unreadable queue state blocks, and says so, rather than reading as
    // free. Production reports it through `beforeWebviewQueueReport` alone;
    // an undefined `hostQueue` still fails closed in the pure function.
    expect(evictionBlockers({ ...clear, beforeWebviewQueueReport: true })).toEqual([
      'not yet reporting a queue',
    ]);
    expect(
      evictionBlockers({ ...clear, hostQueue: undefined, beforeWebviewQueueReport: true }),
    ).toEqual(['with messages queued', 'not yet reporting a queue']);
    // Two signals sharing a label collapse to one count, so the sentence does
    // not report the same chat twice.
    expect(
      evictionBlockers({ ...clear, pendingApprovalActive: true, pendingApprovalQueued: true }),
    ).toEqual(['waiting on a tool approval']);
  });

  it('reads the webview queue as empty with no view, unknown only before its first report', () => {
    // A headless bench window never opens the sidebar after a reload. Reading
    // "no view" as unknown pinned all 12 chats and refused every `say --new`.
    const queue = new WebviewQueueState();
    expect(queue.isQueued('a')).toBe(false);
    queue.viewResolved();
    expect(queue.isQueued('a')).toBeUndefined();
    expect(queue.isDraftBearing('a')).toBeUndefined();
    expect(queue.hasUnreportedRetentionState()).toBe(true);
    queue.report(['a']);
    queue.reportDrafts(['a']);
    expect(queue.isQueued('a')).toBe(true);
    expect(queue.isDraftBearing('a')).toBe(true);
    expect(queue.isQueued('b')).toBe(false);
    expect(queue.hasUnreportedRetentionState()).toBe(false);
    queue.viewDisposed();
    expect(queue.isQueued('a')).toBe(false);
    expect(queue.isDraftBearing('a')).toBe(false);
  });

  it('treats unreported queue or draft state as unknown but a reported draft as a blocker', () => {
    expect(retentionBlockState({ ...clear, beforeWebviewDraftReport: true })).toBe('unknown');
    expect(retentionBlockState({ ...clear, webviewDraft: true })).toBe('blocked');
    expect(retentionBlockState({ ...clear, webviewQueue: true })).toBe('blocked');
  });

  it('names every signal in the gate, so an added one cannot go unexplained', () => {
    for (const signal of signals) {
      expect(
        evictionBlockers({ ...clear, [signal]: true } as ConversationEvictionSignals),
      ).not.toEqual([]);
    }
  });

  it('reads the remote answer as "blocks": an unbound chat is free, a loading store is not', () => {
    // The runtime answers "does remote state pin this chat?". It was once
    // turned into "is it clear?" and fed in as the blocker, so every chat NOT
    // bound to Telegram was pinned and `--new` refused with 12 of 12 blocked.
    expect(isConversationEvictable({ ...clear, ...remoteEvictionSignals(false) })).toBe(true);
    expect(evictionBlockers({ ...clear, ...remoteEvictionSignals(true) })).toEqual([
      'bound to a remote chat',
      'with remote messages queued',
    ]);
    expect(evictionBlockers({ ...clear, ...remoteEvictionSignals(undefined) })).toEqual([
      'with an unreachable remote runtime',
    ]);
  });
});

describe('opClearMessages', () => {
  it('keeps the pinned model so a cleared tab does not fall back to the global', () => {
    const state = sidebar();
    const conv = state.conversations[0]!;
    conv.messages = [{ role: 'user', content: 'hi' }];
    conv.contextTrimState = { reasoningDropped: 1, excerpts: new Map([['old-call', 2_000]]) };

    opClearMessages(conv);

    expect(conv.messages).toEqual([]);
    expect(conv.active_model).toBe('claude');
    expect(conv.contextTrimState).toEqual({ reasoningDropped: 0, excerpts: new Map() });
  });

  it('clears the old compaction window so new requests reach the model', () => {
    const conv = sidebar().conversations[0]!;
    conv.compaction = {
      summary: 'old summary',
      fromIndex: 8,
      generation: 1,
    };
    conv.last_input_tokens = 195_000;
    conv.last_output_tokens = 1_000;

    opClearMessages(conv);
    conv.messages.push({ role: 'user', content: 'first new request' });
    expect(conv.compaction).toBeUndefined();
    expect(conv.last_input_tokens).toBeUndefined();
    expect(conv.last_output_tokens).toBeUndefined();
    expect(applyCompactionWindow(conv.messages, conv.compaction)).toEqual(conv.messages);
    expect(conv.active_model).toBe('claude');
  });

  it('clears the plan so the next frozen turn cannot inherit it', () => {
    const conv = sidebar().conversations[0]!;
    conv.plan = { items: [{ text: 'finish unrelated task', status: 'active' }], updatedAt: 1 };
    conv.messages = [{ role: 'user', content: 'old request' }];

    opClearMessages(conv);
    conv.messages.push({ role: 'user', content: 'new request' });
    freezeTurnContextAndConsumeResumeNote(conv.messages, { plan: conv.plan }, conv.compaction);

    expect(conv.plan).toBeUndefined();
    expect(conv.messages[0]?.turnContext).toBeUndefined();
  });
});

describe('opDeleteConversation', () => {
  it('removes an archived conversation without affecting open tabs', () => {
    const state = sidebar();
    state.history = [
      {
        id: 'old',
        title: 'Old chat',
        createdAt: 1,
        updatedAt: 2,
        messages: [{ role: 'user', content: 'old' }],
      },
    ];

    const result = opDeleteConversation(state, 'old');

    expect(result).toMatchObject({ ok: true });
    if (!('ok' in result)) return;
    expect(result.sidebar.history).toEqual([]);
    expect(result.sidebar.conversations.map((conversation) => conversation.id)).toEqual([
      'active',
      'other',
    ]);
  });

  it('creates a fresh empty chat when the last open conversation is deleted', () => {
    const state = sidebar();
    state.conversations = [state.conversations[0]!];

    const result = opDeleteConversation(state, 'active');

    expect(result).toMatchObject({ ok: true });
    if (!('ok' in result)) return;
    expect(result.sidebar.conversations).toHaveLength(1);
    expect(result.sidebar.conversations[0]?.title).toBe(UNTITLED_TITLE);
    expect(result.sidebar.conversations[0]?.messages).toEqual([]);
    expect(result.sidebar.conversations[0]?.id).not.toBe('active');
    expect(result.sidebar.activeConversationId).toBe(result.sidebar.conversations[0]?.id);
  });
});

describe('opRenameConversation', () => {
  it('renames an archived conversation without restoring it', () => {
    const state = sidebar();
    state.history = [{ id: 'old', title: 'hello man', createdAt: 1, updatedAt: 2, messages: [] }];

    const result = opRenameConversation(state, 'old', 'Background test-suite run');

    expect(result).toMatchObject({ ok: true });
    if (!('ok' in result)) return;
    expect(result.sidebar.history[0]?.title).toBe('Background test-suite run');
  });

  it('leaves updatedAt alone so a rename does not reorder history', () => {
    const state = sidebar();
    state.history = [{ id: 'old', title: 'hello man', createdAt: 1, updatedAt: 2, messages: [] }];

    const result = opRenameConversation(state, 'old', 'Renamed');

    if (!('ok' in result)) throw new Error('expected ok');
    expect(result.sidebar.history[0]?.updatedAt).toBe(2);
  });

  it('renames an open tab and leaves the other tabs untouched', () => {
    const result = opRenameConversation(sidebar(), 'other', 'Renamed tab');

    if (!('ok' in result)) throw new Error('expected ok');
    expect(result.sidebar.conversations.map((c) => c.title)).toEqual(['Active', 'Renamed tab']);
  });

  it("marks a rename from the rename box as the owner's name", () => {
    const state = sidebar();
    state.history = [{ id: 'old', title: 'hello man', createdAt: 1, updatedAt: 2, messages: [] }];

    const result = opRenameConversation(state, 'old', 'Tractor beam work');

    if (!('ok' in result)) throw new Error('expected ok');
    // The default is `user` because the only caller that does not say is the
    // webview rename box, and a name typed there must never be overwritten.
    expect(result.sidebar.history[0]?.title_source).toBe('user');
  });

  it('marks an automatic name as auto, so the daily job does not offer it again', () => {
    const state = sidebar();
    state.history = [{ id: 'old', title: 'hello man', createdAt: 1, updatedAt: 2, messages: [] }];

    const result = opRenameConversation(state, 'old', 'Orbital salvage beam fix', 'auto');

    if (!('ok' in result)) throw new Error('expected ok');
    expect(result.sidebar.history[0]?.title_source).toBe('auto');
    expect(result.sidebar.history[0]?.updatedAt).toBe(2);
  });

  it('reports notFound for an unknown id', () => {
    expect(opRenameConversation(sidebar(), 'nope', 'x')).toEqual({ notFound: true });
  });
});
