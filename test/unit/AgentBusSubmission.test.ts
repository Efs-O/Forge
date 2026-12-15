import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  commands: { executeCommand: vi.fn() },
  window: {
    createOutputChannel: () => ({
      appendLine: () => undefined,
      clear: () => undefined,
      show: () => undefined,
      dispose: () => undefined,
    }),
  },
}));

import type { HostToWebview } from '../../src/sidebar/messageBridge';
import type { ForgeHostFacade, ForgeConversationSummary } from '../../src/sidebar/ForgeHostFacade';
import type {
  ConversationRuntime,
  SidebarRuntime,
} from '../../src/sidebar/conversation/sessionTypes';
import { displayTranscriptRows } from '../../src/sidebar/conversation/sessionProjections';
import {
  persistedToRuntime,
  runtimeToPersisted,
} from '../../src/sidebar/conversation/sessionPersistence';
import { appendDisplayNotice } from '../../src/sidebar/conversation/displayNotices';
import { ToolApprovalService } from '../../src/sidebar/approval/ToolApprovalService';
import { chatClankerRecords } from '../../src/sidebar/chatClanker';
import { armBusChat, openBusChat, submitBusMessage } from '../../src/vscode/agentBusSubmission';

function summary(id: string, clanker = false): ForgeConversationSummary {
  return {
    id,
    title: id,
    activeModel: null,
    archived: false,
    updatedAt: 0,
    requestCount: 0,
    toolCallCount: 0,
    compactCount: 0,
    activeMs: 0,
    clanker,
  };
}

function fixture() {
  const chats = new Map<string, ConversationRuntime>();
  // The chat a bus prompt with `targetConversationId` addresses: a real
  // conversation object, so a durable row written on it can be read back.
  chats.set('elsewhere', {
    id: 'elsewhere',
    title: 'elsewhere',
    createdAt: 0,
    updatedAt: 0,
    messages: [],
  } as ConversationRuntime);
  const posted: HostToWebview[] = [];
  const notices: Array<{ id: string; message: string }> = [];
  /** Chats the fake saved after a durable row was written on one. */
  const persisted: string[] = [];
  const order: string[] = [];
  const approvals = new ToolApprovalService(
    (message) => posted.push(message),
    () => undefined,
    undefined,
    undefined,
    chatClankerRecords((id) => chats.get(id)),
  );
  let nextId = 0;
  const setConversationModel = vi.fn(async () => {
    order.push('pin');
  });
  const send = vi.fn<ForgeHostFacade['send']>(
    async (id: string, _text: string, _attachments, _options) => {
      order.push('send');
      return approvals
        .request('write_file', 'workspace-external write', false, id)
        .then((result) => {
          expect(result).toBe('approved');
          return { kind: 'completed' as const, finalText: '' };
        });
    },
  );
  const emitHostActivity = vi.fn();
  const facade = {
    createConversation: vi.fn(async () => {
      const id = `bus-${++nextId}`;
      chats.set(id, {
        id,
        title: id,
        createdAt: 0,
        updatedAt: 0,
        messages: [],
      } as ConversationRuntime);
      order.push('create');
      return summary(id);
    }),
    setConversationModel,
    setClankerMode: vi.fn((id: string, enabled: boolean) => {
      order.push('arm');
      approvals.setClankerMode(id, enabled);
    }),
    showConversationNotice: vi.fn((id: string, message: string) => {
      order.push('notice');
      notices.push({ id, message });
    }),
    recordConversationNotice: vi.fn((id: string, message: string) => {
      const conversation = chats.get(id);
      if (!conversation) return false;
      // The real transcript owner writes the row, so what these tests read is
      // the row the app persists and the webview projection renders.
      appendDisplayNotice(conversation, message);
      persisted.push(id);
      return true;
    }),
    restoreConversation: vi.fn(async (id: string) => summary(id, chats.get(id)?.clanker === true)),
    send,
    emitHostActivity,
    status: vi.fn(() => ({
      activeConversationId: `bus-${nextId}`,
      conversations: [...chats.keys()].map((id) => summary(id, chats.get(id)?.clanker === true)),
      requestChains: [],
      streamingConversationIds: [],
      modelDemandConversationIds: [],
    })),
  } as unknown as ForgeHostFacade;
  return {
    facade,
    chats,
    posted,
    notices,
    persisted,
    order,
    setConversationModel,
    send,
    emitHostActivity,
  };
}

/** The durable rows a reloaded window would show for one chat, notices included. */
function projectedRows(conversation: ConversationRuntime) {
  return displayTranscriptRows(
    conversation.messages,
    [],
    undefined,
    [],
    conversation.displayNotices ?? [],
  );
}

/** Save the chat as the session store would, load it back, and return it. */
function reload(conversation: ConversationRuntime): ConversationRuntime {
  const session = {
    activeConversationId: conversation.id,
    conversations: [conversation],
    history: [],
  } as SidebarRuntime;
  return persistedToRuntime(runtimeToPersisted(session).conversations[0]!);
}

const notice = (sender: string) =>
  `Clanker is on: ${sender} started this chat over the agent bus. Clanker still asks you before destructive actions, Forge guard files, skill writes, and a secret read followed by egress. Turn it off with /clanker.`;

describe('bus-opened Clanker chats', () => {
  it.each(['claude', 'codex'])(
    'arms a --new chat from %s before its first turn',
    async (sender) => {
      const state = fixture();

      await submitBusMessage(state.facade, 'first prompt', {
        newChat: true,
        from: sender,
        model: 'qwen',
      });

      const chat = state.chats.get('bus-1');
      expect(chat?.clanker).toBe(true);
      expect(state.notices[0]?.id).toBe('bus-1');
      expect(state.notices[0]?.message).toBe(notice(sender));
      expect(state.posted).toContainEqual({
        type: 'clankerChanged',
        enabled: true,
        conversationId: 'bus-1',
      });
      expect(state.order).toEqual(['create', 'pin', 'arm', 'notice', 'send']);
      expect(state.posted.some((message) => message.type === 'confirmRequest')).toBe(false);
    },
  );

  it('does not change Clanker when a bus message targets an existing chat', async () => {
    const state = fixture();
    state.chats.set('off', {
      id: 'off',
      title: 'off',
      createdAt: 0,
      updatedAt: 0,
      messages: [],
      clanker: false,
    } as ConversationRuntime);
    state.chats.set('on', {
      id: 'on',
      title: 'on',
      createdAt: 0,
      updatedAt: 0,
      messages: [],
      clanker: true,
    } as ConversationRuntime);
    state.send.mockImplementation(async () => ({ kind: 'completed' as const, finalText: '' }));

    await submitBusMessage(state.facade, 'follow up', {
      from: 'claude',
      targetConversationId: 'off',
    });
    await submitBusMessage(state.facade, 'follow up', {
      from: 'claude',
      targetConversationId: 'on',
    });

    expect(state.chats.get('off')?.clanker).toBe(false);
    expect(state.chats.get('on')?.clanker).toBe(true);
    expect(state.facade.setClankerMode).not.toHaveBeenCalled();
    expect(state.notices).toEqual([]);
  });

  it('shows the chat a bus prompt went to, not the one that was last on screen', async () => {
    const state = fixture();
    state.chats.set('elsewhere', {
      id: 'elsewhere',
      title: 'elsewhere',
      createdAt: 0,
      updatedAt: 0,
      messages: [],
      clanker: true,
    } as ConversationRuntime);

    await submitBusMessage(state.facade, 'follow up', {
      from: 'claude',
      targetConversationId: 'elsewhere',
    });

    // The bus submit reveals the sidebar before it delivers the prompt, so the
    // window comes forward for THIS prompt. A sidebar that comes forward showing
    // the chat that happened to be on screen shows the owner nothing of the work
    // they just asked for.
    expect(state.facade.restoreConversation).toHaveBeenCalledWith('elsewhere', {
      activate: true,
    });
  });

  it('does not arm or announce a chat when pinning its model fails', async () => {
    const state = fixture();
    state.setConversationModel.mockRejectedValueOnce(new Error('pin failed'));

    await expect(
      openBusChat(state.facade, { sender: 'claude', model: 'missing' }),
    ).resolves.toEqual({
      ok: false,
      id: 'bus-1',
      error: 'pin failed',
    });

    expect(state.chats.get('bus-1')?.clanker).toBeUndefined();
    expect(state.facade.setClankerMode).not.toHaveBeenCalled();
    expect(state.notices).toEqual([]);
  });

  it('arms Clanker and announces it when armBusChat runs on its own', async () => {
    // A `--new` from a linked session opens its chat through the agent-link path
    // and calls nothing but this, so the arm and the notice must come from here.
    const state = fixture();
    const created = await state.facade.createConversation({ activate: true });

    armBusChat(state.facade, created.id, 'codex');

    expect(state.chats.get(created.id)?.clanker).toBe(true);
    expect(state.facade.setClankerMode).toHaveBeenCalledWith(created.id, true);
    expect(state.notices[0]?.id).toBe(created.id);
    expect(state.notices[0]?.message).toBe(notice('codex'));
    expect(state.posted).toContainEqual({
      type: 'clankerChanged',
      enabled: true,
      conversationId: created.id,
    });
  });
});

/**
 * The submission boundary is the only place that knows a bus prompt is not the
 * owner's draft, and the only place that can prove the turn really began.
 * `ProviderTurn` and `cloudProviderTurn` hand a failed prompt back to the
 * composer only when it carries no origin and no sender — a cross-window wake
 * that failed at backend start used to land in the owner's input line, and the
 * sender was told nothing about it.
 */
describe('what a bus prompt carries into the turn', () => {
  it('tags a peer prompt as machine-origin, with no sender to preserve', async () => {
    const state = fixture();
    state.send.mockResolvedValue({ kind: 'completed' as const, finalText: '' });

    await submitBusMessage(state.facade, 'Run the eval.', {
      from: 'peer Worker',
      targetConversationId: 'elsewhere',
    });

    expect(state.send).toHaveBeenCalledWith(
      'elsewhere',
      'Run the eval.',
      undefined,
      expect.objectContaining({ origin: { kind: 'chat' } }),
    );
    const options = state.send.mock.calls[0]![3] as Record<string, unknown>;
    expect(options.sender).toBeUndefined();
  });

  it("keeps a CLI sender's own metadata and does not invent a chat origin for it", async () => {
    const state = fixture();
    state.send.mockResolvedValue({ kind: 'completed' as const, finalText: '' });
    const sender = {
      kind: 'codex' as const,
      sessionId: '00000000-0000-4000-8000-000000000072',
      title: 'Codex task',
    };

    await submitBusMessage(state.facade, 'follow up', {
      from: 'codex',
      targetConversationId: 'elsewhere',
      sender,
    });

    const options = state.send.mock.calls[0]![3] as Record<string, unknown>;
    expect(options.sender).toEqual(sender);
    expect(options.origin).toBeUndefined();
  });

  it('settles the admission receipt from the accurate startup hook, not from the queue', async () => {
    const state = fixture();
    const onAdmission = vi.fn();
    state.send.mockImplementation(async (_id, _text, _attachments, options) => {
      // The queue's own `onAgentTurnStarted` already fired before `submit`; only
      // this hook runs after the backend was acquired and the prompt committed.
      expect(onAdmission).not.toHaveBeenCalled();
      (options as { onStarted?: () => void }).onStarted?.();
      expect(onAdmission).toHaveBeenCalledWith({ kind: 'admitted' });
      return { kind: 'completed' as const, finalText: '' };
    });

    await submitBusMessage(state.facade, 'Run the eval.', {
      from: 'peer Worker',
      targetConversationId: 'elsewhere',
      onAdmission,
    });

    expect(onAdmission).toHaveBeenCalledTimes(1);
  });

  it('records an addressed, source-labelled failure when the turn dies before the prompt was committed', async () => {
    // Suppressing the composer restore is right, and it is also the only way this
    // prompt could vanish: a local backend failure happens before the prompt
    // reaches the transcript, so something has to say what was asked and why
    // nothing is running.
    const state = fixture();
    state.send.mockResolvedValue({
      kind: 'failed' as const,
      error: 'Backend failed to start: Multi is serving another chat',
    });

    const end = await submitBusMessage(state.facade, 'Run the eval.', {
      from: 'peer Worker',
      targetConversationId: 'elsewhere',
    });

    expect(end.kind).toBe('failed');
    // The row lives on the conversation, written by the transcript owner and
    // saved with the chat — not merely posted at a webview that may be gone.
    expect(state.persisted).toEqual(['elsewhere']);
    const conversation = state.chats.get('elsewhere')!;
    const row = conversation.displayNotices?.[0];
    expect(row?.message).toContain('agent bus sender "peer Worker"');
    expect(row?.message).toContain('Multi is serving another chat');
    expect(row?.message).toContain('Run the eval.');
    expect(row?.message).not.toMatch(/Nothing is running/);
    expect(row?.createdAt).toBeGreaterThan(0);
    // A reloaded window with no remote transport subscribed still shows it.
    expect(projectedRows(conversation).filter((r) => r.role === 'system')).toHaveLength(1);
    expect(reload(conversation).displayNotices?.[0]?.message).toContain('Run the eval.');
    // And it is not shown twice: the live notice is only the fallback.
    expect(state.notices).toEqual([]);
    expect(state.emitHostActivity).toHaveBeenCalledWith({
      conversationId: 'elsewhere',
      kind: 'failure',
      text: expect.stringContaining('Multi is serving another chat'),
    });
  });

  it('falls back to a live notice when this window cannot save the row', async () => {
    const state = fixture();
    state.send.mockResolvedValue({ kind: 'failed' as const, error: 'no model slot' });
    (
      state.facade as unknown as { recordConversationNotice: () => boolean }
    ).recordConversationNotice = () => false;

    await submitBusMessage(state.facade, 'Run the eval.', {
      from: 'peer Worker',
      targetConversationId: 'elsewhere',
    });

    expect(state.notices).toHaveLength(1);
    expect(state.notices[0]!.message).toContain('no model slot');
  });

  it('names the job as the source when an unattended job delivered the prompt', async () => {
    const state = fixture();
    state.send.mockResolvedValue({ kind: 'failed' as const, error: 'no model slot' });

    await submitBusMessage(state.facade, 'nightly check', {
      from: 'forge-job',
      targetConversationId: 'elsewhere',
      unattended: true,
      jobId: 'job-7',
      jobName: 'nightly check',
    });

    expect(state.chats.get('elsewhere')?.displayNotices?.[0]?.message).toContain(
      'job "nightly check"',
    );
    expect(state.persisted).toEqual(['elsewhere']);
  });

  it('says nothing when the turn admitted before it failed', async () => {
    // The prompt is in the transcript and the owner can see the failed turn: a
    // second record would be a duplicate of news already delivered.
    const state = fixture();
    state.send.mockImplementation(async (_id: string, _text: string, _a: unknown, options) => {
      (options as { onStarted?: () => void }).onStarted?.();
      return { kind: 'failed' as const, error: 'the model stopped mid-answer' };
    });

    await submitBusMessage(state.facade, 'Run the eval.', {
      from: 'peer Worker',
      targetConversationId: 'elsewhere',
    });

    expect(state.notices).toEqual([]);
    expect(state.emitHostActivity).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'failure' }),
    );
  });

  it('records the failure and still lets a throw reach the queue', async () => {
    const state = fixture();
    state.send.mockRejectedValue(new Error('sidebar is not ready'));

    await expect(
      submitBusMessage(state.facade, 'Run the eval.', {
        from: 'peer Worker',
        targetConversationId: 'elsewhere',
      }),
    ).rejects.toThrow('sidebar is not ready');

    expect(state.chats.get('elsewhere')?.displayNotices?.[0]?.message).toContain(
      'sidebar is not ready',
    );
    expect(
      projectedRows(state.chats.get('elsewhere')!).filter((r) => r.role === 'system'),
    ).toHaveLength(1);
  });
});
