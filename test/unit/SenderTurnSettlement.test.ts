import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentInbox, type BusTurnEnd, type InboxHost } from '../../src/agentMesh/bus/agentInbox';
import { forgeInboundPrompt } from '../../src/agentMesh/bus/busContent';
import { readVerdictArtifact } from '../../src/agentMesh/state/verdictArtifact';
import { makeAgentReplyLifecycle } from '../../src/agentMesh/links/agentReplyLifecycle';
import { PendingAgentReplies } from '../../src/agentMesh/links/pendingAgentReplies';
import type { AgentSenderMetadata } from '../../src/agentMesh/links/chatAgentLinks';
import type { AskAgentRuntime } from '../../src/agentMesh/links/askAgentService';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';
import type { ForgeRequestOutcome } from '../../src/sidebar/turn/turnOutcome';
import {
  notifyConversationSettled,
  subscribeConversationSettled,
} from '../../src/chat/workerChatWake';
import {
  createAgentBusMidTurnReplies,
  senderTurnHooks,
} from '../../src/agentMesh/links/agentBusMidTurnReplies';

/**
 * One bus turn started by a sender's message, with a second message from the same
 * sender claimed into that turn while it runs. The chain settles through the real
 * `notifyConversationSettled` before `submit` returns, as `runSendChain` does, so the
 * ordering under test is the production one.
 */

const CHAT = 'chat-1';
const WORKSPACE = '/workspace';
const sender: AgentSenderMetadata = {
  kind: 'claude',
  sessionId: '00000000-0000-4000-8000-000000000101',
  title: 'Claude review',
};
const NOT_LIVE_NOTICE =
  'Forge reply was not seen live; it is available with forge.sh read-verdict.';

const temporaryRoots: string[] = [];
const inboxes: AgentInbox[] = [];
const handlerSets: { dispose(): void }[] = [];
const subscriptions: { dispose(): void }[] = [];

afterEach(() => {
  for (const inbox of inboxes.splice(0)) inbox.dispose();
  for (const handlers of handlerSets.splice(0)) handlers.dispose();
  for (const subscription of subscriptions.splice(0)) subscription.dispose();
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

interface Chain {
  /** The outcome the chain settles with, as `notifyConversationSettled` receives it. */
  outcome: ForgeRequestOutcome;
  /** The end `submit` returns to the inbox. */
  end: BusTurnEnd;
  /** A second sender message that arrives while the turn runs; absent means none. */
  midTurnText?: string;
}

/** Each test stubs only the members its path calls. The stub is not checked
 *  against `T`: the lifecycle reads just these members, and a full host facade
 *  would be about 40 members of fixture for no assertion. */
function stub<T>(members: object): T {
  return members as T;
}

function harness(root: string, live: boolean, chain: Chain) {
  const pending = new PendingAgentReplies(root);
  const notices: string[] = [];
  const activity: string[] = [];
  const sendLive = vi.fn(async (...args: unknown[]) => {
    void args;
    return { status: 'completed' as const, finalText: '' };
  });
  const runtime = stub<AskAgentRuntime>({
    isLive: vi.fn(async () => live),
    sendLive,
  });
  const facade = stub<ForgeHostFacade>({
    status: () => ({ conversations: [{ id: CHAT, title: 'Review chat' }] }),
    getAgentLink: () => undefined,
    getConversation: () => ({ id: CHAT }),
    showConversationNotice: (_id: string, notice: string) => notices.push(notice),
    emitHostActivity: (event: { text: string }) => activity.push(event.text),
    restoreConversation: vi.fn(async () => ({ id: CHAT })),
    setRecoveryReplyRoute: vi.fn(),
  });
  const real = makeAgentReplyLifecycle({
    root,
    workspaceRoot: WORKSPACE,
    pending,
    runtime,
    getFacade: () => facade,
    showWarning: vi.fn(),
  });
  // Spies over the real lifecycle, so a test can read which settle path ran.
  const lifecycle = {
    ...real,
    onAgentTurnFinished: vi.fn(real.onAgentTurnFinished),
    onAgentTurnsFinished: vi.fn(real.onAgentTurnsFinished),
  };
  // The inbox needs the mid-turn owner and the owner needs the inbox, so the owner is
  // filled in after the inbox exists.
  const slot: { handlers?: ReturnType<typeof createAgentBusMidTurnReplies> } = {};
  const midTurn = () => slot.handlers;
  const host: InboxHost = {
    laneOf: (options) => options?.targetConversationId,
    isBusy: () => false,
    warn: () => {},
    submit: async () => {
      if (!slot.handlers) throw new Error('the mid-turn owner is not wired');
      if (chain.midTurnText !== undefined) {
        const record = pending.create(sender, CHAT, WORKSPACE);
        acceptSender(inbox, chain.midTurnText, record.exchangeId);
        // The chat reads the second message at its next tool round.
        await slot.handlers.source(CHAT);
      }
      await notifyConversationSettled(CHAT, chain.outcome);
      return chain.end;
    },
  };
  // The production wiring: the lifecycle spread, then the sender-turn hooks.
  const inbox = new AgentInbox(
    { ...host, ...lifecycle, ...senderTurnHooks(lifecycle, midTurn) },
    60_000,
  );
  inboxes.push(inbox);
  const handlers = createAgentBusMidTurnReplies({
    inbox,
    getFacade: () => facade,
    replyLifecycle: lifecycle,
  });
  slot.handlers = handlers;
  handlerSets.push(handlers);
  subscriptions.push(subscribeConversationSettled(handlers.settled));
  return { inbox, pending, lifecycle, notices, activity, sendLive, root };
}

function acceptSender(inbox: AgentInbox, text: string, pendingReplyId: string): void {
  inbox.accept(forgeInboundPrompt('claude', text, sender), 'claude', false, {
    sender,
    targetConversationId: CHAT,
    pendingReplyId,
  });
}

function makeRoot(name: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `forge-${name}-`));
  temporaryRoots.push(root);
  return root;
}

/** The retained answer. The grouped path records the sender's session on its verdict
 *  row; the single-exchange path does not, and its reader presents none. */
function verdictFor(
  root: string,
  exchangeId: string,
  senderSessionId: string | undefined,
): string | undefined {
  return readVerdictArtifact(
    { root, inbox: '', outbox: '', endpoint: '', script: '' },
    exchangeId,
    'claude',
    senderSessionId,
  );
}

describe('sender turn settlement', () => {
  it('answers a turn that claimed a second message with one notice and two retained verdicts', async () => {
    const root = makeRoot('one-turn-two-replies');
    const h = harness(root, false, {
      outcome: { kind: 'completed', finalText: 'Shared answer' },
      end: { kind: 'completed', finalText: 'Shared answer' },
      midTurnText: 'Second question.',
    });
    const first = h.pending.create(sender, CHAT, WORKSPACE);
    acceptSender(h.inbox, 'First question.', first.exchangeId);

    await vi.waitFor(() => expect(h.pending.list()).toEqual([]), { timeout: 5_000 });

    expect(h.notices.filter((notice) => notice === NOT_LIVE_NOTICE)).toHaveLength(1);
    expect(h.activity.filter((text) => text.includes('2 answers are available'))).toHaveLength(1);
    expect(h.lifecycle.onAgentTurnsFinished).toHaveBeenCalledOnce();
    expect(h.lifecycle.onAgentTurnFinished).not.toHaveBeenCalled();
    const exchangeIds = (h.lifecycle.onAgentTurnsFinished.mock.calls[0]?.[0] ?? [])
      .map((turn) => turn.pendingReplyId)
      .filter((id): id is string => id !== undefined);
    expect(exchangeIds).toHaveLength(2);
    for (const exchangeId of exchangeIds)
      expect(verdictFor(root, exchangeId, sender.sessionId)).toContain('Shared answer');
  });

  it('delivers the grouped answer once to a live sender', async () => {
    const root = makeRoot('one-turn-live');
    const h = harness(root, true, {
      outcome: { kind: 'completed', finalText: 'Shared answer' },
      end: { kind: 'completed', finalText: 'Shared answer' },
      midTurnText: 'Second question.',
    });
    const first = h.pending.create(sender, CHAT, WORKSPACE);
    acceptSender(h.inbox, 'First question.', first.exchangeId);

    await vi.waitFor(() => expect(h.pending.list()).toEqual([]), { timeout: 5_000 });

    expect(h.sendLive).toHaveBeenCalledOnce();
    const payload = String(h.sendLive.mock.calls[0]?.[2] ?? '');
    expect(payload).toContain('Shared answer');
    expect(payload).toContain(first.exchangeId);
    expect(h.notices).not.toContain(NOT_LIVE_NOTICE);
  });

  it('keeps a lone message on the single-exchange path with its own notice', async () => {
    const root = makeRoot('lone-message');
    const h = harness(root, false, {
      outcome: { kind: 'completed', finalText: 'Only answer' },
      end: { kind: 'completed', finalText: 'Only answer' },
    });
    const only = h.pending.create(sender, CHAT, WORKSPACE);
    acceptSender(h.inbox, 'Only question.', only.exchangeId);

    await vi.waitFor(() => expect(h.pending.list()).toEqual([]), { timeout: 5_000 });

    expect(h.lifecycle.onAgentTurnFinished).toHaveBeenCalledOnce();
    expect(h.lifecycle.onAgentTurnsFinished).not.toHaveBeenCalled();
    expect(h.notices.filter((notice) => notice === NOT_LIVE_NOTICE)).toHaveLength(1);
    expect(h.activity.some((text) => text.includes('2 answers'))).toBe(false);
    expect(verdictFor(root, only.exchangeId, undefined)).toContain('Only answer');
  });

  it('settles a failed turn that claimed a second message as one group', async () => {
    const root = makeRoot('failed-turn-two-replies');
    const h = harness(root, false, {
      outcome: { kind: 'failed', error: 'boom' },
      end: { kind: 'failed', error: 'boom' },
      midTurnText: 'Second question.',
    });
    const first = h.pending.create(sender, CHAT, WORKSPACE);
    acceptSender(h.inbox, 'First question.', first.exchangeId);

    await vi.waitFor(() => expect(h.pending.list()).toEqual([]), { timeout: 5_000 });

    expect(h.notices.filter((notice) => notice === NOT_LIVE_NOTICE)).toHaveLength(1);
    expect(h.lifecycle.onAgentTurnsFinished).toHaveBeenCalledOnce();
    expect(verdictFor(root, first.exchangeId, sender.sessionId)).toContain('boom');
  });
});
