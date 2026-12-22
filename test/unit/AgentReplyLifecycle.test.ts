import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { readVerdictArtifact } from '../../src/agentMesh/state/verdictArtifact';
import { deriveLatestState } from '../../src/agentMesh/state/deliveryState';
import { EXCHANGES_LOG_NAME, readEvents } from '../../src/agentMesh/state/exchangeLog';
import {
  makeAgentReplyLifecycle,
  recordAcceptedInboundReply,
} from '../../src/agentMesh/links/agentReplyLifecycle';
import type { AskAgentRuntime } from '../../src/agentMesh/links/askAgentService';
import {
  PENDING_AGENT_REPLY_TTL_MS,
  PendingAgentReplies,
} from '../../src/agentMesh/links/pendingAgentReplies';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';
import type { AgentLink, AgentSenderMetadata } from '../../src/agentMesh/links/chatAgentLinks';
import type { ChatMessage } from '../../src/llm/types';
import type { RecoveryReplyRoute } from '../../src/agentMesh/links/pendingAgentReplies';
import { mapExchangeState } from '../../src/backend/agentExchangeRoute';

const sender: AgentSenderMetadata = {
  kind: 'claude',
  sessionId: '00000000-0000-4000-8000-000000000101',
  title: 'Claude review',
};

const linked: AgentLink = {
  ...sender,
  cwd: '/workspace',
  linkedAt: 1,
  lastUsedAt: 1,
  origin: 'first-inbound',
};

function fixture(root: string, live: boolean) {
  const pending = new PendingAgentReplies(root, () => 10_000, 90001);
  const notices: string[] = [];
  let recoveryReplyRoute:
    | import('../../src/agentMesh/links/pendingAgentReplies').RecoveryReplyRoute
    | undefined;
  const sendLive = vi.fn(async (_kind, _link, _text, _signal, purpose) => {
    expect(purpose).toBe('reply');
    return { status: 'completed' as const, finalText: '' };
  });
  const runtime = {
    isLive: vi.fn(async () => live),
    sendLive,
  } as unknown as AskAgentRuntime;
  const facade = {
    status: () => ({ conversations: [{ id: 'chat-1', title: 'Review chat' }] }),
    getAgentLink: () => linked,
    showConversationNotice: (_id: string, notice: string) => notices.push(notice),
    restoreConversation: vi.fn(async () => ({ id: 'chat-1', title: 'Review chat' })),
    getConversation: () => ({
      id: 'chat-1',
      recoveryReplyRoute,
      messages: [{ role: 'user', content: 'Owner follow-up', createdAt: 10_001 }],
    }),
    setRecoveryReplyRoute: (_id: string, route: typeof recoveryReplyRoute) => {
      recoveryReplyRoute = route;
      return true;
    },
  } as unknown as ForgeHostFacade;
  const lifecycle = makeAgentReplyLifecycle({
    root,
    workspaceRoot: '/workspace',
    pending,
    runtime,
    getFacade: () => facade,
    showWarning: (message) => notices.push(message),
  });
  return {
    pending,
    lifecycle,
    notices,
    sendLive,
    facade,
    getRecoveryReplyRoute: () => recoveryReplyRoute,
  };
}

/** The events one exchange got, in the order they were written. */
function eventsFor(root: string, exchangeId: string) {
  return readEvents(path.join(root, EXCHANGES_LOG_NAME)).filter(
    (event) => event.exchangeId === exchangeId,
  );
}

describe('inbound agent reply lifecycle', () => {
  it('records a turn ended by stop as cancelled, not as completed work (audit F8)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-stopped-'));
    try {
      const state = fixture(root, true);
      const record = state.pending.create(sender, 'chat-1', '/workspace');
      await recordAcceptedInboundReply(root, record);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'cancelled', error: 'no final answer' },
      );
      // The verdict event used to say `completed` whatever the turn did, so a
      // reader could not tell work that finished from work the user stopped.
      const events = eventsFor(root, record.exchangeId);
      expect(deriveLatestState(events)).toBe('cancelled');
      expect(events.at(-1)?.type).toBe('verdict');
      expect(events.at(-1)?.detail).toContain('cancelled');
      // The answer text still says what happened to the sender that asked.
      expect(state.sendLive.mock.calls[0]?.[2]).toContain('Forge cancelled');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('records a turn interrupted by a steer as cancelled too (audit F8)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-steered-'));
    try {
      const state = fixture(root, true);
      const record = state.pending.create(sender, 'chat-1', '/workspace');
      await recordAcceptedInboundReply(root, record);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'interrupted', error: 'steered' },
      );
      expect(deriveLatestState(eventsFor(root, record.exchangeId))).toBe('cancelled');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps a finished turn completed, with the delivery it actually got', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-completed-'));
    try {
      const state = fixture(root, true);
      const record = state.pending.create(sender, 'chat-1', '/workspace');
      await recordAcceptedInboundReply(root, record);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Forge answer' },
      );
      const events = eventsFor(root, record.exchangeId);
      expect(deriveLatestState(events)).toBe('completed');
      expect(events.at(-1)?.detail).toBe('reply delivered to the live sender session');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('retains a collected answer without live delivery or a not-seen-live notice', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-collected-'));
    try {
      const state = fixture(root, true);
      const record = state.pending.create(sender, 'chat-1', '/workspace', true);
      await recordAcceptedInboundReply(root, record);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Collected answer' },
      );
      const paths = { root, inbox: '', outbox: '', endpoint: '', script: '' };
      expect(
        readVerdictArtifact(paths, record.exchangeId, sender.kind, sender.sessionId),
      ).toContain('Collected answer');
      expect(state.sendLive).not.toHaveBeenCalled();
      expect(state.notices.some((notice) => notice.includes('not seen live'))).toBe(false);
      expect(eventsFor(root, record.exchangeId).at(-1)?.detail).toContain(
        'retained for read-verdict',
      );
      expect(
        mapExchangeState(
          eventsFor(root, record.exchangeId).at(-1)?.state,
          true,
          eventsFor(root, record.exchangeId).at(-1)?.detail,
        ),
      ).toBe('completed');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { kind: 'failed' as const, error: 'model failed', report: 'failed' },
    { kind: 'cancelled' as const, error: 'user stopped', report: 'failed' },
  ])(
    'keeps collected $kind outcome visible to exchange readers',
    async ({ kind, error, report }) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `forge-agent-reply-collected-${kind}-`));
      try {
        const state = fixture(root, true);
        const record = state.pending.create(sender, 'chat-1', '/workspace', true);
        await recordAcceptedInboundReply(root, record);
        await state.lifecycle.onAgentTurnFinished(
          { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
          { kind, error },
        );
        const verdict = eventsFor(root, record.exchangeId).at(-1);
        expect(verdict?.detail).toContain(kind === 'failed' ? 'turn failed (' : 'turn cancelled');
        expect(verdict?.detail).toContain('retained for read-verdict');
        expect(mapExchangeState(verdict?.state, true, verdict?.detail)).toBe(report);
        expect(state.sendLive).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('records a message withdrawn with cancel, instead of leaving it accepted (audit F8)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-cancelled-'));
    try {
      const state = fixture(root, false);
      const record = state.pending.create(sender, 'chat-1', '/workspace');
      await recordAcceptedInboundReply(root, record);
      await state.lifecycle.onAgentTurnCancelled({
        pendingReplyId: record.exchangeId,
        targetConversationId: 'chat-1',
        sender,
      });
      // The pending record is gone either way; the log used to say nothing, so
      // the exchange stayed `accepted` forever and looked like work still
      // queued in a chat that had nothing queued.
      const events = eventsFor(root, record.exchangeId);
      expect(deriveLatestState(events)).toBe('cancelled');
      expect(events.at(-1)?.detail).toContain('cancel');
      expect(state.pending.list()).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('sends a start receipt and delivers the final reply through the live runtime', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-live-'));
    try {
      const state = fixture(root, true);
      const record = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnStarted({
        pendingReplyId: record.exchangeId,
        targetConversationId: 'chat-1',
        sender,
      });
      expect(fs.existsSync(path.join(root, 'outbox', `${record.exchangeId}-received.md`))).toBe(
        false,
      );
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Forge answer' },
      );
      expect(state.sendLive).toHaveBeenCalledOnce();
      expect(state.pending.list()).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('sends a visible completion message when a completed turn has no final text', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-empty-'));
    try {
      const state = fixture(root, true);
      const record = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: '' },
      );
      expect(state.sendLive.mock.calls[0]?.[2]).toBe(
        'Forge (chat "Review chat") finished without a final answer.',
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps an offline reply as a readable verdict and recovers an owner-dead turn', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-offline-'));
    try {
      const state = fixture(root, false);
      const record = state.pending.create(sender, 'chat-1', '/workspace');
      state.pending.markRunning(record.exchangeId);
      const lifecycle = makeAgentReplyLifecycle({
        root,
        workspaceRoot: '/workspace',
        pending: state.pending,
        runtime: {
          isLive: vi.fn(async () => false),
          sendLive: state.sendLive,
        } as unknown as AskAgentRuntime,
        getFacade: () => state.facade,
        isOwnerAlive: () => false,
        showWarning: (message) => state.notices.push(message),
      });
      await lifecycle.recover();
      expect(state.facade.restoreConversation).toHaveBeenCalledWith('chat-1', { activate: false });
      expect(state.sendLive).not.toHaveBeenCalled();
      const paths = { root, inbox: '', outbox: '', endpoint: '', script: '' };
      expect(readVerdictArtifact(paths, record.exchangeId, 'claude')).toContain(
        'Forge restarted before answering.',
      );
      expect(eventsFor(root, record.exchangeId).at(-1)?.detail).toBe(
        'turn failed (Forge restarted before answering); retained for read-verdict',
      );
      expect(state.getRecoveryReplyRoute()).toEqual({
        exchangeId: record.exchangeId,
        sender,
        conversationId: 'chat-1',
        workspace: '/workspace',
        createdAt: record.createdAt,
      });
      expect(state.notices).toContain(
        'Forge restarted before answering. The next message you send in this chat will send its answer back to the Claude session "Claude review".',
      );
      expect(() =>
        readVerdictArtifact(
          paths,
          record.exchangeId,
          'claude',
          '00000000-0000-4000-8000-000000000199',
        ),
      ).toThrow('session and exchange');
      expect(state.pending.list()).toEqual([]);
      expect(state.notices.some((notice) => notice.includes('not seen live'))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses a kept recovery route once and records the resumed answer against its exchange', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-resumed-'));
    try {
      const state = fixture(root, false);
      const original = state.pending.create(sender, 'chat-1', '/workspace');
      state.pending.markRunning(original.exchangeId);
      await makeAgentReplyLifecycle({
        root,
        workspaceRoot: '/workspace',
        pending: state.pending,
        runtime: {
          isLive: vi.fn(async () => false),
          sendLive: state.sendLive,
        } as unknown as AskAgentRuntime,
        getFacade: () => state.facade,
        isOwnerAlive: () => false,
        showWarning: (message) => state.notices.push(message),
      }).recover();
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'Finished plan',
      });
      expect(state.getRecoveryReplyRoute()).toBeUndefined();
      expect(
        readVerdictArtifact(
          { root, inbox: '', outbox: '', endpoint: '', script: '' },
          original.exchangeId,
          'claude',
        ),
      ).toBe('Finished plan\n');
      expect(eventsFor(root, original.exchangeId).at(-1)).toMatchObject({
        exchangeId: original.exchangeId,
        type: 'verdict',
        eventId: `recovery-verdict-${original.exchangeId}`,
      });
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'A second turn',
      });
      expect(
        readVerdictArtifact(
          { root, inbox: '', outbox: '', endpoint: '', script: '' },
          original.exchangeId,
          'claude',
        ),
      ).toBe('Finished plan\n');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('retains a collected recovery answer without live delivery', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-recovery-collect-'));
    try {
      const state = fixture(root, true);
      const record = state.pending.create(sender, 'chat-1', '/workspace', true);
      await recordAcceptedInboundReply(root, record);
      state.facade.setRecoveryReplyRoute('chat-1', {
        exchangeId: record.exchangeId,
        sender,
        conversationId: 'chat-1',
        workspace: '/workspace',
        createdAt: 10_000,
        collect: true,
      });
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'Recovered collected answer',
      });
      const verdict = eventsFor(root, record.exchangeId).at(-1);
      expect(verdict?.detail).toContain('retained for read-verdict');
      expect(mapExchangeState(verdict?.state, true, verdict?.detail)).toBe('completed');
      expect(state.sendLive).not.toHaveBeenCalled();
      expect(
        fs.readFileSync(path.join(root, 'verdicts', `${record.exchangeId}.md`), 'utf8'),
      ).toContain('Recovered collected answer');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('sends the usual cancelled outcome through a kept recovery route', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-resumed-cancel-'));
    try {
      const state = fixture(root, true);
      const original = state.pending.create(sender, 'chat-1', '/workspace');
      state.pending.markRunning(original.exchangeId);
      await makeAgentReplyLifecycle({
        root,
        workspaceRoot: '/workspace',
        pending: state.pending,
        runtime: {
          isLive: vi.fn(async () => false),
          sendLive: state.sendLive,
        } as unknown as AskAgentRuntime,
        getFacade: () => state.facade,
        isOwnerAlive: () => false,
        showWarning: (message) => state.notices.push(message),
      }).recover();
      await state.lifecycle.onConversationTurnFinished('chat-1', { kind: 'cancelled' });
      expect(state.sendLive.mock.calls.at(-1)?.[2]).toBe(
        'Forge (chat "Review chat") replied:\n\nForge cancelled: no final answer',
      );
      expect(state.getRecoveryReplyRoute()).toBeUndefined();
      expect(
        readVerdictArtifact(
          { root, inbox: '', outbox: '', endpoint: '', script: '' },
          original.exchangeId,
          'claude',
        ),
      ).toBe('Forge cancelled: no final answer\n');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses an expired recovery route and a route associated with another chat', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-route-refusal-'));
    try {
      const state = fixture(root, false);
      const expiredPending = new PendingAgentReplies(root, () => PENDING_AGENT_REPLY_TTL_MS, 90001);
      const expiredLifecycle = makeAgentReplyLifecycle({
        root,
        workspaceRoot: '/workspace',
        pending: expiredPending,
        runtime: {
          isLive: vi.fn(async () => false),
          sendLive: state.sendLive,
        } as unknown as AskAgentRuntime,
        getFacade: () => state.facade,
        showWarning: (message) => state.notices.push(message),
      });
      state.facade.setRecoveryReplyRoute('chat-1', {
        exchangeId: '00000000-0000-4000-8000-000000000303',
        sender,
        conversationId: 'chat-1',
        workspace: '/workspace',
        createdAt: 0,
      });
      await expiredLifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'expired',
      });
      expect(state.getRecoveryReplyRoute()).toBeUndefined();
      expect(state.sendLive).not.toHaveBeenCalled();

      state.facade.setRecoveryReplyRoute('chat-1', {
        exchangeId: '00000000-0000-4000-8000-000000000304',
        sender,
        conversationId: 'another-chat',
        workspace: '/workspace',
        createdAt: PENDING_AGENT_REPLY_TTL_MS,
      });
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'misrouted',
      });
      expect(state.getRecoveryReplyRoute()).toBeUndefined();
      expect(state.sendLive).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('skips another workspace and warns for an unknown chat without stopping recovery', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-workspace-'));
    try {
      const state = fixture(root, false);
      const foreign = state.pending.create(sender, 'chat-1', '/workspace-b');
      const unknown = state.pending.create(sender, 'missing-chat', '/workspace');
      const warnings: string[] = [];
      const lifecycle = makeAgentReplyLifecycle({
        root,
        workspaceRoot: '/workspace',
        pending: state.pending,
        runtime: {
          isLive: vi.fn(async () => false),
          sendLive: state.sendLive,
        } as unknown as AskAgentRuntime,
        getFacade: () => state.facade,
        isOwnerAlive: () => false,
        showWarning: (message) => warnings.push(message),
      });
      await lifecycle.recover();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('missing-chat');
      expect(new Set(state.pending.list().map((record) => record.exchangeId))).toEqual(
        new Set([foreign.exchangeId, unknown.exchangeId]),
      );
      expect(state.facade.restoreConversation).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  /** A window starting now, with the session live again: the same bus folder,
   *  a runtime that can reach the session, and nothing else. */
  function startingWindow(
    root: string,
    state: ReturnType<typeof fixture>,
    sendLive = state.sendLive,
    live = true,
  ) {
    return makeAgentReplyLifecycle({
      root,
      workspaceRoot: '/workspace',
      pending: state.pending,
      runtime: {
        isLive: vi.fn(async () => live),
        sendLive,
      } as unknown as AskAgentRuntime,
      getFacade: () => state.facade,
      showWarning: (message) => state.notices.push(message),
    });
  }

  /** The state a session that never saw its answer leaves behind: the accepted
   *  row, the retained artifact, and the verdict event saying it was kept. */
  async function retainedFor(state: ReturnType<typeof fixture>, root: string): Promise<string> {
    const record = state.pending.create(sender, 'chat-1', '/workspace');
    await recordAcceptedInboundReply(root, record);
    await state.lifecycle.onAgentTurnFinished(
      { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
      { kind: 'failed', error: 'Forge restarted before answering' },
    );
    return record.exchangeId;
  }

  it('announces a retained answer to the session this window links, at start-up', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-announce-'));
    try {
      const state = fixture(root, false);
      const exchangeId = await retainedFor(state, root);
      expect(state.sendLive).not.toHaveBeenCalled();
      await startingWindow(root, state).announceWaitingVerdicts();
      expect(state.sendLive).toHaveBeenCalledTimes(1);
      // The same sentence the client prints, so the two paths cannot drift.
      expect(state.sendLive.mock.calls[0]?.[2]).toBe(
        `An answer is waiting for you from chat "Review chat" (exchange ${exchangeId}), not seen live. Read it with: forge.sh read-verdict claude ${exchangeId}`,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves a waiting answer alone when the link here names a different session', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-announce-foreign-'));
    try {
      const state = fixture(root, false);
      await retainedFor(state, root);
      // Another window holds this session now, or the chat moved to a different
      // Claude session: either way this window cannot reach the one to tell.
      state.facade.getAgentLink = vi.fn(() => ({
        ...linked,
        sessionId: '00000000-0000-4000-8000-000000000202',
      })) as unknown as ForgeHostFacade['getAgentLink'];
      await startingWindow(root, state).announceWaitingVerdicts();
      expect(state.sendLive).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('attempts a start-up notice once and stays silent when the delivery fails', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-announce-fails-'));
    try {
      const state = fixture(root, false);
      await retainedFor(state, root);
      const sendLive = vi.fn(async () => {
        throw new Error('the session refused');
      });
      // Not thrown out of the start-up task: the routes announce the same answer
      // on every call the session makes, so a failed attempt here is nothing.
      await expect(
        startingWindow(root, state, sendLive).announceWaitingVerdicts(),
      ).resolves.toBeUndefined();
      expect(sendLive).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// `BUS_REPLY_AFTER_BACKGROUND_WAKE_PLAN.md`: a bus turn that ends while the
// chat still has a background job running keeps a `background-job` route, and
// the answer the job's exit notice wakes is delivered to the same sender.
// ---------------------------------------------------------------------------

/** The sentence decision 3 appends to the first reply after arming, pinned once
 *  here so each test can compare the whole delivered text. */
const BACKGROUND_PROMISE =
  'Forge: this chat still has a background job running. The answer it writes when the job finishes will be delivered here too.';

/** The stored user turn a finished job's exit notice leaves behind, in the shape
 *  `routeSidebarPrompt` → `appendUserPrompt` writes it: Forge's own notice, and
 *  marked as such rather than recognised from its wording (decision 4). */
function exitWake(jobId: string, createdAt: number): ChatMessage {
  return {
    role: 'user',
    content: `[Forge notice — not a message from the user] Background job ${jobId} finished.`,
    createdAt,
    internal: true,
    origin: { kind: 'background-exit', jobId },
  };
}

/** The sender of a message that took over a chat's next turn: a different
 *  session of the same kind, the shape a CI hold from another lane has. */
const newerAgentSender: AgentSenderMetadata = {
  kind: 'claude',
  sessionId: '00000000-0000-4000-8000-000000000202',
  title: 'Claude lane 2',
};

/** The same window as `fixture`, plus the two things this feature needs and the
 *  older fixture does not carry: the set of running job ids the lifecycle is
 *  told about through its injected check, and a transcript the test writes, so
 *  its last user message can be a job's exit wake or the owner's own turn. */
function wakeFixture(root: string, options: { live?: boolean; clock?: () => number } = {}) {
  const notices: string[] = [];
  const running = new Set<string>();
  let recoveryReplyRoute: RecoveryReplyRoute | undefined;
  let messages: ChatMessage[] = [];
  const sendLive = vi.fn(async (_kind, _link, _text, _signal, purpose) => {
    expect(purpose).toBe('reply');
    return { status: 'completed' as const, finalText: '' };
  });
  const live = options.live ?? true;
  const runtime = {
    isLive: vi.fn(async () => live),
    sendLive,
  } as unknown as AskAgentRuntime;
  const facade = {
    status: () => ({ conversations: [{ id: 'chat-1', title: 'Review chat' }] }),
    getAgentLink: () => linked,
    showConversationNotice: (_id: string, notice: string) => notices.push(notice),
    getConversation: () => ({ id: 'chat-1', recoveryReplyRoute, messages }),
    setRecoveryReplyRoute: (_id: string, route: RecoveryReplyRoute | undefined) => {
      recoveryReplyRoute = route;
      return true;
    },
  } as unknown as ForgeHostFacade;
  const pending = new PendingAgentReplies(root, options.clock ?? Date.now, 90001);
  const lifecycle = makeAgentReplyLifecycle({
    root,
    workspaceRoot: '/workspace',
    pending,
    runtime,
    getFacade: () => facade,
    hasRunningBackgroundJobs: (conversationId) => conversationId === 'chat-1' && running.size > 0,
    showWarning: (message) => notices.push(message),
  });
  return {
    pending,
    lifecycle,
    notices,
    sendLive,
    facade,
    getRoute: () => recoveryReplyRoute,
    setRoute: (route: RecoveryReplyRoute | undefined) => {
      recoveryReplyRoute = route;
    },
    setMessages: (next: ChatMessage[]) => {
      messages = next;
    },
    setRunning: (...ids: string[]) => {
      running.clear();
      for (const id of ids) running.add(id);
    },
    finishJob: (id: string) => running.delete(id),
  };
}

/** Settle the bus turn that starts the job, through the single-exchange path. */
async function settleBusTurn(
  state: ReturnType<typeof wakeFixture>,
  finalText = 'Started the run; I will report when it finishes.',
) {
  const record = state.pending.create(sender, 'chat-1', '/workspace');
  await state.lifecycle.onAgentTurnFinished(
    { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
    { kind: 'completed', finalText },
  );
  return record;
}

describe('the background-job reply route', () => {
  it('arms the route and ends the first reply with the promise of the later answer', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-arm-'));
    try {
      const state = wakeFixture(root);
      state.setRunning('exec-1');
      const record = await settleBusTurn(state);
      expect(state.getRoute()).toEqual({
        exchangeId: record.exchangeId,
        sender,
        conversationId: 'chat-1',
        workspace: '/workspace',
        createdAt: expect.any(Number),
        reason: 'background-job',
      });
      // Whole text: this is what the sender reads, and the sentence is the only
      // thing that tells it the exchange is not closed yet.
      expect(state.sendLive.mock.calls[0]?.[2]).toBe(
        'Forge (chat "Review chat") replied:\n\n' +
          'Started the run; I will report when it finishes.\n\n' +
          BACKGROUND_PROMISE,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('delivers the answer a job exit wake writes to the same sender, and clears the route when nothing is left', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-deliver-'));
    try {
      const state = wakeFixture(root);
      state.setRunning('exec-1');
      const record = await settleBusTurn(state);
      state.finishJob('exec-1');
      state.setMessages([exitWake('exec-1', Date.now() + 60_000)]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'The run finished clean: 3 files changed.',
      });
      expect(state.sendLive.mock.calls[1]?.[2]).toBe(
        'Forge (chat "Review chat") replied:\n\nThe run finished clean: 3 files changed.',
      );
      const events = eventsFor(root, record.exchangeId);
      const background = events.filter(
        (event) =>
          event.type === 'verdict' && String(event.eventId).startsWith('background-verdict-'),
      );
      expect(background).toHaveLength(1);
      expect(background[0]).toMatchObject({
        exchangeId: record.exchangeId,
        detail: 'background-job reply delivered to the live sender session',
      });
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps the route for a second job and clears it only after the last wake', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-two-jobs-'));
    let clock = 1_000_000;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const state = wakeFixture(root, { clock: () => clock });
      state.setRunning('exec-1', 'exec-2');
      const record = await settleBusTurn(state);
      const armedAt = state.getRoute()?.createdAt;
      expect(armedAt).toBe(clock);
      state.finishJob('exec-1');
      clock += 5_000;
      state.setMessages([exitWake('exec-1', clock)]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'First job done.',
      });
      // Still armed, and its 24-hour clock counts from this delivery (decision 6):
      // the refresh stamp moved to `expiresAt` (round-5 finding 2), so the
      // qualification baseline `createdAt` stays at the arming moment.
      expect(state.getRoute()).toMatchObject({
        reason: 'background-job',
        createdAt: armedAt,
        expiresAt: clock,
      });
      expect(state.sendLive).toHaveBeenCalledTimes(2);
      state.finishJob('exec-2');
      clock += 5_000;
      state.setMessages([exitWake('exec-2', clock)]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'Second job done.',
      });
      expect(state.getRoute()).toBeUndefined();
      expect(state.sendLive.mock.calls.slice(1).map((call) => call[2])).toEqual([
        'Forge (chat "Review chat") replied:\n\nFirst job done.',
        'Forge (chat "Review chat") replied:\n\nSecond job done.',
      ]);
      // One row per delivery: a single event id per exchange would let the log's
      // dedupe swallow the second answer.
      const ids = eventsFor(root, record.exchangeId)
        .filter((event) => String(event.eventId).startsWith('background-verdict-'))
        .map((event) => event.eventId);
      expect(new Set(ids).size).toBe(2);
    } finally {
      now.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not send an owner-typed turn to the sender while the route is armed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-owner-'));
    try {
      const state = wakeFixture(root);
      state.setRunning('exec-1');
      await settleBusTurn(state);
      state.setMessages([
        { role: 'user', content: 'Actually, stop watching it.', createdAt: Date.now() + 60_000 },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'Stopped.',
      });
      expect(state.sendLive).toHaveBeenCalledTimes(1); // only the settled bus turn
      expect(state.getRoute()?.reason).toBe('background-job');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('retains a background wake for read-verdict when the sender is not live', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-offline-'));
    try {
      const state = wakeFixture(root, { live: false });
      state.setRunning('exec-1');
      const record = await settleBusTurn(state);
      state.finishJob('exec-1');
      state.setMessages([exitWake('exec-1', Date.now() + 60_000)]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'The run finished clean.',
      });
      expect(state.sendLive).not.toHaveBeenCalled();
      const paths = { root, inbox: '', outbox: '', endpoint: '', script: '' };
      expect(readVerdictArtifact(paths, record.exchangeId, 'claude')).toContain(
        'The run finished clean.',
      );
      expect(eventsFor(root, record.exchangeId).at(-1)?.detail).toBe(
        'background-job reply retained for read-verdict',
      );
      expect(state.notices.some((notice) => notice.includes('not seen live'))).toBe(true);
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('arms nothing and sends nothing extra when the chat has no running job', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-idle-'));
    try {
      const state = wakeFixture(root);
      const record = await settleBusTurn(state, 'All done, nothing running.');
      expect(state.getRoute()).toBeUndefined();
      expect(state.sendLive.mock.calls[0]?.[2]).toBe(
        'Forge (chat "Review chat") replied:\n\nAll done, nothing running.',
      );
      expect(
        eventsFor(root, record.exchangeId).filter((event) =>
          String(event.eventId).startsWith('background-verdict-'),
        ),
      ).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['cancelled', { kind: 'cancelled' as const, error: 'stopped by the owner' }],
    ['failed', { kind: 'failed' as const, error: 'provider failed' }],
  ])('arms nothing for a %s bus turn, which promises no later answer', async (_kind, end) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `forge-agent-reply-wake-${_kind}-`));
    try {
      const state = wakeFixture(root);
      state.setRunning('exec-1');
      const record = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
        end,
      );
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves a restart route to the owner: a job wake message does not answer it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-restart-'));
    try {
      const state = wakeFixture(root);
      state.setRunning('exec-1');
      const record = await settleBusTurn(state);
      // Downgrade to what restart recovery writes: the same route, no `reason`.
      state.setRoute({ ...state.getRoute()!, reason: undefined });
      state.setMessages([exitWake('exec-1', Date.now() + 60_000)]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'not for the sender',
      });
      expect(state.sendLive).toHaveBeenCalledTimes(1); // only the settled bus turn
      expect(state.getRoute()?.reason).toBeUndefined();
      // The owner's own newer turn is what a restart route answers, unchanged.
      state.setMessages([
        { role: 'user', content: 'Owner follow-up', createdAt: Date.now() + 90_000 },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'for the sender',
      });
      expect(state.sendLive.mock.calls[1]?.[2]).toBe(
        'Forge (chat "Review chat") replied:\n\nfor the sender',
      );
      expect(state.getRoute()).toBeUndefined();
      expect(eventsFor(root, record.exchangeId).at(-1)?.detail).toBe(
        'recovery reply delivered to the live sender session',
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('arms the route the same way through the batch/cohort settle path', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-cohort-'));
    let clock = 1_000_000;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const state = wakeFixture(root, { clock: () => clock });
      state.setRunning('exec-1');
      const first = state.pending.create(sender, 'chat-1', '/workspace');
      clock += 1_000;
      const second = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnsFinished(
        [
          { pendingReplyId: first.exchangeId, targetConversationId: 'chat-1', sender },
          { pendingReplyId: second.exchangeId, targetConversationId: 'chat-1', sender },
        ],
        { kind: 'completed', finalText: 'one answer for both' },
      );
      // The newest member is the exchange the sender is still waiting on, and
      // every member of the group shares this chat and sender.
      expect(state.getRoute()).toMatchObject({
        exchangeId: second.exchangeId,
        reason: 'background-job',
      });
      expect(state.sendLive.mock.calls[0]?.[2]).toBe(
        `Forge (chat "Review chat") settled 2 exchanges (completed):\n` +
          `${first.exchangeId}\n${second.exchangeId}\n\none answer for both\n\n` +
          BACKGROUND_PROMISE,
      );
    } finally {
      now.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('answers the turn a newer agent message started once the last job finished, to the sender the route was armed for', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-takeover-'));
    try {
      const state = wakeFixture(root);
      state.setRunning('exec-1');
      const record = await settleBusTurn(state);
      // Another agent's message starts the next turn, and the job finishes
      // inside it: the turn's answer is the one the route waits for. The turn's
      // own sender already received it through the normal path.
      state.finishJob('exec-1');
      state.setMessages([
        {
          role: 'user',
          content: 'Per the standing rules: STOP what you are doing NOW.',
          createdAt: Date.now() + 60_000,
          agentSender: newerAgentSender,
        },
        // The job finished inside this turn: its notice drained as a mid-turn
        // tell, the row rule 1 reads to qualify the turn (round 4).
        { ...exitWake('exec-1', Date.now() + 70_000), midTurn: true },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'The lane report: 3 files changed.',
      });
      // Two deliveries: the settled bus turn, then the route's answer to A.
      expect(state.sendLive).toHaveBeenCalledTimes(2);
      expect(state.sendLive.mock.calls[1]?.[1]).toMatchObject({ sessionId: sender.sessionId });
      expect(state.sendLive.mock.calls[1]?.[2]).toBe(
        'Forge (chat "Review chat") replied:\n\nThe lane report: 3 files changed.',
      );
      const background = eventsFor(root, record.exchangeId).filter(
        (event) =>
          event.type === 'verdict' && String(event.eventId).startsWith('background-verdict-'),
      );
      expect(background).toHaveLength(1);
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('answers the turn whose mid-turn exit tell the route was waiting for, even with another job still running', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-midturn-'));
    try {
      const state = wakeFixture(root);
      state.setRunning('exec-1', 'exec-2');
      const record = await settleBusTurn(state);
      // The exit notice was read mid-turn instead of starting a wake: the
      // drained tell carries the marker, and the second job keeps the route.
      state.finishJob('exec-1');
      state.setMessages([
        {
          role: 'user',
          content: 'Per the standing rules: STOP what you are doing NOW.',
          createdAt: Date.now() + 60_000,
          agentSender: newerAgentSender,
        },
        {
          role: 'user',
          content: '[Forge notice — not a message from the user] Background job exec-1 finished.',
          createdAt: Date.now() + 90_000,
          midTurn: true,
          internal: true,
          origin: { kind: 'background-exit', jobId: 'exec-1' },
        },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'First job done.',
      });
      expect(state.sendLive).toHaveBeenCalledTimes(2);
      expect(state.sendLive.mock.calls[1]?.[1]).toMatchObject({ sessionId: sender.sessionId });
      expect(state.sendLive.mock.calls[1]?.[2]).toBe(
        'Forge (chat "Review chat") replied:\n\nFirst job done.',
      );
      const background = eventsFor(root, record.exchangeId).filter(
        (event) =>
          event.type === 'verdict' && String(event.eventId).startsWith('background-verdict-'),
      );
      expect(background).toHaveLength(1);
      expect(state.getRoute()?.reason).toBe('background-job');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not re-arm the route to a newer sender whose turn ends while a job still runs', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-rearm-'));
    try {
      const state = wakeFixture(root);
      state.setRunning('exec-1');
      const record = await settleBusTurn(state);
      expect(state.getRoute()?.sender.sessionId).toBe(sender.sessionId);
      // The newer sender's turn ends while the job is still running: its own
      // reply goes to it without the promise, and the route keeps its owner.
      const bRecord = state.pending.create(newerAgentSender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        {
          pendingReplyId: bRecord.exchangeId,
          targetConversationId: 'chat-1',
          sender: newerAgentSender,
        },
        { kind: 'completed', finalText: 'Hold noted; CI may proceed.' },
      );
      expect(state.getRoute()?.sender.sessionId).toBe(sender.sessionId);
      expect(state.getRoute()?.exchangeId).toBe(record.exchangeId);
      expect(state.sendLive.mock.calls.at(-1)?.[2]).toBe(
        'Forge (chat "Review chat") replied:\n\nHold noted; CI may proceed.',
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('answers the route once when a follow-up turn from the route sender drains an exit tell while another job runs', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-double-'));
    try {
      const state = wakeFixture(root);
      state.setRunning('exec-1', 'exec-2');
      await settleBusTurn(state);
      expect(state.getRoute()?.reason).toBe('background-job');
      // The sender's follow-up starts a turn, and exec-1 exits inside it: the
      // drained tell carries the marker (decision 4), and exec-2 keeps running.
      const followUp = state.pending.create(sender, 'chat-1', '/workspace');
      state.finishJob('exec-1');
      const t = Date.now() + 60_000;
      state.setMessages([
        { role: 'user', content: 'follow-up from the sender', createdAt: t, agentSender: sender },
        {
          role: 'user',
          content: '[Forge notice — not a message from the user] Background job exec-1 finished.',
          createdAt: t + 1000,
          midTurn: true,
          internal: true,
          origin: { kind: 'background-exit', jobId: 'exec-1' },
        },
      ]);
      // Production records the claimed sender when the turn starts; rule 2's
      // ledger reads that record so the route does not deliver a second copy.
      await state.lifecycle.onAgentTurnStarted({
        pendingReplyId: followUp.exchangeId,
        targetConversationId: 'chat-1',
        sender,
      });
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: followUp.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Both answers in one: report.' },
      );
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'Both answers in one: report.',
      });
      // The normal path answered both turns of this sender, and the route must
      // not send the follow-up's text a second time: the turn it judges is the
      // follow-up's, and its starting message is the route's own sender.
      expect(state.sendLive).toHaveBeenCalledTimes(2);
      expect(state.sendLive.mock.calls[1]?.[2]).toBe(
        'Forge (chat "Review chat") replied:\n\nBoth answers in one: report.',
      );
      // exec-2 is still running, so the route waits for its wake, unchanged.
      expect(state.getRoute()?.reason).toBe('background-job');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not answer the route for an owner turn when an older agent message is still newer than the route', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'forge-agent-reply-wake-owner-after-agent-'),
    );
    try {
      const state = wakeFixture(root);
      state.setRunning('exec-1');
      const record = await settleBusTurn(state);
      // Another agent's message started a turn while the job ran; that turn
      // ended with the job still running, and the route kept its owner.
      const t0 = Date.now();
      state.setMessages([
        {
          role: 'user',
          content: 'Per the standing rules: STOP what you are doing NOW.',
          createdAt: t0 + 10_000,
          agentSender: newerAgentSender,
        },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'Hold noted.',
      });
      expect(state.sendLive).toHaveBeenCalledTimes(1); // only the settled bus turn
      // The job ends with no wake, and the owner types a turn of their own.
      state.finishJob('exec-1');
      state.setMessages([
        {
          role: 'user',
          content: 'Per the standing rules: STOP what you are doing NOW.',
          createdAt: t0 + 10_000,
          agentSender: newerAgentSender,
        },
        { role: 'user', content: 'Owner private follow-up', createdAt: t0 + 20_000 },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'Owner-only answer text.',
      });
      // The finished turn is the owner's: the older agent message belongs to a
      // turn that already ended, and must not pull the route into this one.
      expect(state.sendLive).toHaveBeenCalledTimes(1);
      expect(state.getRoute()?.reason).toBe('background-job');
      expect(
        eventsFor(root, record.exchangeId).filter((event) =>
          String(event.eventId).startsWith('background-verdict-'),
        ),
      ).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('clears a spent route once the sender own follow-up drained the exit tell and no job is left', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-stale-'));
    try {
      const state = wakeFixture(root);
      state.setRunning('exec-1');
      await settleBusTurn(state);
      expect(state.getRoute()?.reason).toBe('background-job');
      // The sender own follow-up drains the job exit tell mid-turn, and the
      // finished job was the last one: the normal path answered the turn, so
      // the route owes nothing further and clears.
      const followUp = state.pending.create(sender, 'chat-1', '/workspace');
      state.finishJob('exec-1');
      const t = Date.now() + 60_000;
      state.setMessages([
        { role: 'user', content: 'follow-up from the sender', createdAt: t, agentSender: sender },
        { ...exitWake('exec-1', t + 1000), midTurn: true },
      ]);
      // Production records the claimed sender when the turn starts; rule 2's
      // ledger reads that record so the route does not deliver a second copy.
      await state.lifecycle.onAgentTurnStarted({
        pendingReplyId: followUp.exchangeId,
        targetConversationId: 'chat-1',
        sender,
      });
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: followUp.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Follow-up answer with the job result.' },
      );
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'Follow-up answer with the job result.',
      });
      expect(state.getRoute()).toBeUndefined();
      // A later turn from another agent, with no job running, must not inherit
      // the spent route: its answer goes to that sender only.
      const bRecord = state.pending.create(newerAgentSender, 'chat-1', '/workspace');
      state.setMessages([
        { role: 'user', content: 'follow-up from the sender', createdAt: t, agentSender: sender },
        { ...exitWake('exec-1', t + 1000), midTurn: true },
        {
          role: 'user',
          content: 'unrelated lane 2 message',
          createdAt: t + 50_000,
          agentSender: newerAgentSender,
        },
      ]);
      await state.lifecycle.onAgentTurnFinished(
        {
          pendingReplyId: bRecord.exchangeId,
          targetConversationId: 'chat-1',
          sender: newerAgentSender,
        },
        { kind: 'completed', finalText: 'Unrelated answer.' },
      );
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'Unrelated answer.',
      });
      // Three answers in all: the armed turn, the follow-up, and this turn to
      // its own sender — none of them a second delivery to the route sender.
      expect(state.sendLive).toHaveBeenCalledTimes(3);
      expect(state.sendLive.mock.calls.at(-1)?.[1]).toMatchObject({
        sessionId: newerAgentSender.sessionId,
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('answers the route for a wake turn whose last row is a mid-turn bus claim without a date', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-claim-last-'));
    try {
      const state = wakeFixture(root);
      state.setRunning('exec-1');
      await settleBusTurn(state);
      state.finishJob('exec-1');
      // The wake starts the turn; an agent message claimed at a tool gap lands
      // after it: midTurn, and no date to gate on.
      state.setMessages([
        exitWake('exec-1', Date.now() + 60_000),
        { role: 'user', content: 'message claimed at a tool gap', midTurn: true },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'Report for the route sender.',
      });
      expect(state.sendLive).toHaveBeenCalledTimes(2);
      expect(state.sendLive.mock.calls[1]?.[1]).toMatchObject({ sessionId: sender.sessionId });
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('answers the route for a turn another agent started whose last row is an undated elapsed-time note', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-elapsed-last-'));
    try {
      const state = wakeFixture(root);
      state.setRunning('exec-1', 'exec-2');
      await settleBusTurn(state);
      state.finishJob('exec-1');
      const t = Date.now() + 60_000;
      state.setMessages([
        { role: 'user', content: 'hold from lane 2', createdAt: t, agentSender: newerAgentSender },
        exitWake('exec-1', t + 1000),
        // The elapsed-time note lands mid-turn and carries no date: the last
        // row of the finished turn.
        {
          role: 'user',
          content: '[elapsed-time note] 10 minutes passed',
          internal: true,
          midTurn: true,
        },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'First job done.',
      });
      expect(state.sendLive).toHaveBeenCalledTimes(2);
      expect(state.sendLive.mock.calls[1]?.[2]).toBe(
        'Forge (chat "Review chat") replied:\n\nFirst job done.',
      );
      // exec-2 still runs: the route stays armed for its wake.
      expect(state.getRoute()?.reason).toBe('background-job');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('answers the route for a turn another agent started whose last row is an undated thinking nudge', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-nudge-last-'));
    try {
      const state = wakeFixture(root);
      state.setRunning('exec-1', 'exec-2');
      await settleBusTurn(state);
      state.finishJob('exec-1');
      const t = Date.now() + 60_000;
      state.setMessages([
        { role: 'user', content: 'hold from lane 2', createdAt: t, agentSender: newerAgentSender },
        exitWake('exec-1', t + 1000),
        // The thinking nudge lands last: a user row, internal, and neither
        // midTurn nor dated.
        { role: 'user', content: 'thinking nudge', internal: true },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'First job done.',
      });
      expect(state.sendLive).toHaveBeenCalledTimes(2);
      expect(state.sendLive.mock.calls[1]?.[2]).toBe(
        'Forge (chat "Review chat") replied:\n\nFirst job done.',
      );
      // exec-2 still runs: the route stays armed for its wake.
      expect(state.getRoute()?.reason).toBe('background-job');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('answers the route for a stopped wake turn whose last row is the turn-end note', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-stopped-'));
    try {
      const state = wakeFixture(root);
      state.setRunning('exec-1');
      await settleBusTurn(state);
      state.finishJob('exec-1');
      state.setMessages([
        exitWake('exec-1', Date.now() + 60_000),
        // The turn-end note lands last: internal, and neither midTurn nor dated.
        { role: 'user', content: '[Forge] Your last turn was stopped.', internal: true },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'cancelled',
        error: 'stopped by the owner',
      });
      expect(state.sendLive).toHaveBeenCalledTimes(2);
      expect(state.sendLive.mock.calls[1]?.[1]).toMatchObject({ sessionId: sender.sessionId });
      // A wake the owner stopped owes nothing further, and clears the route.
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('delivers an owner turn answer to the route sender once when the turn drained the exit tell mid-turn', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-wake-owner-tell-'));
    try {
      const state = wakeFixture(root);
      state.setRunning('exec-1');
      await settleBusTurn(state);
      // The owner types while the job runs; the job exits inside the owner
      // turn and its notice is drained as a mid-turn tell.
      state.finishJob('exec-1');
      const t = Date.now() + 60_000;
      state.setMessages([
        { role: 'user', content: 'owner question', createdAt: t },
        { ...exitWake('exec-1', t + 1000), midTurn: true },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'Owner answer.',
      });
      // The job answer is what the sender waits for: sent once here, and the
      // route clears with no job left.
      expect(state.sendLive).toHaveBeenCalledTimes(2);
      expect(state.sendLive.mock.calls[1]?.[1]).toMatchObject({ sessionId: sender.sessionId });
      expect(state.sendLive.mock.calls[1]?.[2]).toBe(
        'Forge (chat "Review chat") replied:\n\nOwner answer.',
      );
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Plan A6: the reply follows the record's sender, not the chat's current link.
// A takeover moved the link to another session; the sender of the admitted
// message still gets its answer live, on all three delivery paths.
// ---------------------------------------------------------------------------

/** The link a takeover left on the chat: another session's, same shape. */
const takeoverLink: AgentLink = {
  ...linked,
  sessionId: '00000000-0000-4000-8000-000000000202',
  title: 'Other session',
};

describe('reply delivery follows the record sender after a takeover', () => {
  it('delivers the single-exchange answer to the record sender, not the current link', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-takeover-single-'));
    try {
      const state = fixture(root, true);
      state.facade.getAgentLink = vi.fn(
        () => takeoverLink,
      ) as unknown as ForgeHostFacade['getAgentLink'];
      const record = state.pending.create(sender, 'chat-1', '/workspace');
      await recordAcceptedInboundReply(root, record);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Forge answer' },
      );
      expect(state.sendLive).toHaveBeenCalledOnce();
      // The link it went through is built from the record: its sender session,
      // the workspace as cwd, the sender's admission title, first-inbound origin.
      expect(state.sendLive.mock.calls[0]?.[1]).toMatchObject({
        sessionId: sender.sessionId,
        cwd: '/workspace',
        title: sender.title,
        origin: 'first-inbound',
      });
      expect(eventsFor(root, record.exchangeId).at(-1)?.detail).toBe(
        'reply delivered to the live sender session',
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('delivers a recovery answer to the route sender, not the current link', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-takeover-recovery-'));
    try {
      const state = fixture(root, true);
      state.facade.getAgentLink = vi.fn(
        () => takeoverLink,
      ) as unknown as ForgeHostFacade['getAgentLink'];
      const exchangeId = '00000000-0000-4000-8000-000000000301';
      state.facade.setRecoveryReplyRoute('chat-1', {
        exchangeId,
        sender,
        conversationId: 'chat-1',
        workspace: '/workspace',
        createdAt: 9_000,
      });
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'Recovered answer',
      });
      expect(state.sendLive).toHaveBeenCalledOnce();
      expect(state.sendLive.mock.calls[0]?.[1]).toMatchObject({ sessionId: sender.sessionId });
      expect(eventsFor(root, exchangeId).at(-1)?.detail).toBe(
        'recovery reply delivered to the live sender session',
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('delivers a settled group to the record sender, not the current link', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-takeover-cohort-'));
    try {
      const state = wakeFixture(root);
      state.facade.getAgentLink = vi.fn(
        () => takeoverLink,
      ) as unknown as ForgeHostFacade['getAgentLink'];
      const first = state.pending.create(sender, 'chat-1', '/workspace');
      const second = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnsFinished(
        [
          { pendingReplyId: first.exchangeId, targetConversationId: 'chat-1', sender },
          { pendingReplyId: second.exchangeId, targetConversationId: 'chat-1', sender },
        ],
        { kind: 'completed', finalText: 'one answer for both' },
      );
      expect(state.sendLive).toHaveBeenCalledOnce();
      expect(state.sendLive.mock.calls[0]?.[1]).toMatchObject({ sessionId: sender.sessionId });
      expect(state.sendLive.mock.calls[0]?.[2]).toContain('settled 2 exchanges');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('still collects without a live delivery when the record collects', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-reply-takeover-collect-'));
    try {
      const state = fixture(root, true);
      state.facade.getAgentLink = vi.fn(
        () => takeoverLink,
      ) as unknown as ForgeHostFacade['getAgentLink'];
      const record = state.pending.create(sender, 'chat-1', '/workspace', true);
      await recordAcceptedInboundReply(root, record);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Collected answer' },
      );
      expect(state.sendLive).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
