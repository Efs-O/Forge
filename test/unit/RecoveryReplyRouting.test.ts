/**
 * Recovery-reply routing, round 4: the explicit-state rules that replaced the
 * transcript-guessing verdict (`backgroundTurnQualifies` /
 * `backgroundRouteVerdict`) in `recoveryReplySettlement.ts`.
 *
 * The rules under test:
 *  1. A `background-job` route answers a finished turn if and only if a
 *     `background-exit` message dated after `route.createdAt` reached that
 *     turn, as the starter or as a drained mid-turn tell — whoever started it.
 *  2. The normal reply path records the senders it answered in this turn; a
 *     route whose sender is among them counts as answered without delivering
 *     a second copy.
 *  3. The route clears only when no job is running and no background-exit
 *     notice is still queued for the chat; otherwise it is kept, with its
 *     24 h clock refreshed.
 *  4. A restart route keeps HEAD's behaviour exactly, last-row gate included.
 *
 * Ported from the validator's probes in `.forge/tmp/revalidate-bug1/`
 * (probe, stale, compare, stale-lifecycle, r3-*). Expectations that round 4
 * changed against the validator's round-3 table are named in each test:
 *  - S11, Stale 1, Stale 2: 0, was 1 at round 3 — the judged turn is read from
 *    its own starting message onward, and a B-started turn with no exit notice
 *    after it does not qualify (rule 1).
 *  - S13: 1, was expected 0 at round 3 — an undated internal note no longer
 *    outranks the wake starter; the turn is judged from `finishedTurnStart`.
 *  - R1: the route is kept, not cleared — a turn that does not qualify leaves
 *    the route untouched (the old `spent` rule is gone).
 *  - R8/R9: asserted as 0 directly (HEAD's count), no HEAD copy to compare.
 *  - P7: the transcript now carries the drained exit tell — rule 5 needs the
 *    job's exit to reach B's turn for the route to answer it once.
 *  - stale-lifecycle: the route clears at the sender own turn (rule 2 answered
 *    + rule 3 clear), so the later B turn answers B only.
 *
 * Round 5 (`.forge/tmp/revalidate-bug1-r4/`) added the finding probes below:
 *  - C, C2: a failed single-exchange end retires the chat's answered-sender
 *    record, so a turn that never settled cannot leak into the next wake.
 *  - F, F2, F3: rule 3 refreshes only the expiry stamp (`expiresAt`); the
 *    qualification baseline stays the moment the route was armed.
 *  - H: a stale background route (its job ended with no wake) yields to a new
 *    sender's promise; H2 and H3 pin the two keep branches of rule 3's test.
 *
 * Round 6 (`.forge/tmp/revalidate-bug1-r5/`) added the finding-1 probes and the
 * persistence round trip:
 *  - R5-3a, R5-3b, R5-3d: a cancelled turn and a busy-requeue end leave the
 *    answered-sender record behind, so the next wake counts the route answered
 *    without delivering; both ends now retire it. The control pins the gate: a
 *    withdrawal before the turn started records nothing, and retires nothing.
 *  - R5-1a, R5-1b: the `expiresAt` stamp survives runtime -> persisted ->
 *    runtime, and a route written before the change expires from `createdAt`.
 *
 * Round 7 (`.forge/tmp/revalidate-bug1-r6/`) re-keyed the ledger by exchange:
 *  - R6-1, R6-1b: a same-sender follow-up cancelled while the sender's other
 *    turn runs must not erase the running turn's record; both orders
 *    (finish-then-settle and settle-then-finish) answer A exactly once.
 *  - R6-4, R6-4b: the busy-requeue retire still works per exchange — the wake
 *    report arrives, and a retried turn settles itself with no second copy.
 *  - R6-5, R6-6: the failed-end clear and the companion-record keeps stay
 *    correct under the new keying.
 *  - R6-7 (guard): one sender with two recorded exchanges still counts as
 *    answered — the rule-2 read scans every row of the chat.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { makeAgentReplyLifecycle } from '../../src/agentMesh/links/agentReplyLifecycle';
import { settleRecoveryReply } from '../../src/agentMesh/links/recoveryReplySettlement';
import type { AskAgentRuntime } from '../../src/agentMesh/links/askAgentService';
import {
  PENDING_AGENT_REPLY_TTL_MS,
  PendingAgentReplies,
  recoveryReplyRouteSchema,
  type RecoveryReplyRoute,
} from '../../src/agentMesh/links/pendingAgentReplies';
import type { AgentLink, AgentSenderMetadata } from '../../src/agentMesh/links/chatAgentLinks';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';
import type { ChatMessage } from '../../src/llm/types';
import { AgentInbox, type BusTurnEnd, type InboxHost } from '../../src/agentMesh/bus/agentInbox';
import { MidTurnInbox } from '../../src/agent/MidTurnInbox';
import {
  persistedToRuntime,
  runtimeToPersisted,
} from '../../src/sidebar/conversation/sessionPersistence';
import {
  conversationPersistedSchema,
  type ConversationRuntime,
  type SidebarRuntime,
} from '../../src/sidebar/conversation/sessionSchema';

const sender: AgentSenderMetadata = {
  kind: 'claude',
  sessionId: '00000000-0000-4000-8000-000000000101',
  title: 'Claude review',
};
const otherAgent: AgentSenderMetadata = {
  kind: 'claude',
  sessionId: '00000000-0000-4000-8000-000000000202',
  title: 'Claude lane 2',
};
const linked: AgentLink = {
  ...sender,
  cwd: '/workspace',
  linkedAt: 1,
  lastUsedAt: 1,
  origin: 'first-inbound',
};

/** The stored user row a finished job's exit notice leaves behind, the shape
 *  `routeSidebarPrompt` writes: Forge's own notice, marked as such. */
function exitWake(jobId: string, createdAt: number, midTurn = false): ChatMessage {
  return {
    role: 'user',
    content: `[Forge notice — not a message from the user] Background job ${jobId} finished.`,
    createdAt,
    internal: true,
    origin: { kind: 'background-exit', jobId },
    ...(midTurn ? { midTurn: true } : {}),
  };
}

function facadeFor(state: {
  getRoute: () => RecoveryReplyRoute | undefined;
  getMessages: () => ChatMessage[];
  setRoute?: (next: RecoveryReplyRoute | undefined) => void;
}): ForgeHostFacade {
  return {
    status: () => ({ conversations: [{ id: 'chat-1', title: 'Review chat' }] }),
    getAgentLink: () => linked,
    showConversationNotice: () => undefined,
    getConversation: () => ({
      id: 'chat-1',
      recoveryReplyRoute: state.getRoute(),
      messages: state.getMessages(),
    }),
    setRecoveryReplyRoute: (_id: string, route: RecoveryReplyRoute | undefined) => {
      state.setRoute?.(route);
      return true;
    },
  } as unknown as ForgeHostFacade;
}

/** The lifecycle window: running-job set, written transcript, and the rule-3
 *  queued-notice flag, plus the route state the tests read back. With
 *  `trackJobStarts`, running jobs carry their start time and the lifecycle
 *  gets the finding-3 query: a job started at or before the route's arming
 *  baseline is one the armed route could still owe an answer. */
function wakeFixture(
  root: string,
  options: {
    queuedExit?: (conversationId: string) => boolean;
    trackJobStarts?: boolean;
  } = {},
) {
  const running = new Map<string, number>();
  let route: RecoveryReplyRoute | undefined;
  let messages: ChatMessage[] = [];
  const sendLive = vi.fn(async (..._args: unknown[]) => ({
    status: 'completed' as const,
    finalText: '',
  }));
  const runtime = { isLive: vi.fn(async () => true), sendLive } as unknown as AskAgentRuntime;
  const facade = facadeFor({
    getRoute: () => route,
    getMessages: () => messages,
  }) as unknown as {
    setRoute: (next: RecoveryReplyRoute | undefined) => void;
  };
  const state = {
    setRoute: (next: RecoveryReplyRoute | undefined) => {
      route = next;
    },
    getRoute: () => route,
    getMessages: () => messages,
  };
  const fullFacade = facadeFor(state);
  void facade;
  const pending = new PendingAgentReplies(root, Date.now, 90001);
  const lifecycle = makeAgentReplyLifecycle({
    root,
    workspaceRoot: '/workspace',
    pending,
    runtime,
    getFacade: () => fullFacade,
    hasRunningBackgroundJobs: () => running.size > 0,
    ...(options.trackJobStarts
      ? {
          hasRunningBackgroundJobBefore: (_conversationId: string, armedAt: number) =>
            [...running.values()].some((startedAt) => startedAt <= armedAt),
        }
      : {}),
    hasPendingBackgroundExit: options.queuedExit,
    showWarning: () => undefined,
  });
  return {
    lifecycle,
    sendLive,
    pending,
    getRoute: () => route,
    setMessages: (next: ChatMessage[]) => {
      messages = next;
    },
    setRunning: (...ids: string[]) => {
      running.clear();
      const at = Date.now();
      for (const id of ids) running.set(id, at);
    },
    startJob: (id: string, startedAt: number) => {
      running.set(id, startedAt);
    },
    finishJob: (id: string) => running.delete(id),
  };
}

/** Arm the route the way a settled bus turn with a running job does, through
 *  the single-exchange path; the sender already has its first reply. */
async function armRoute(state: ReturnType<typeof wakeFixture>, jobs: string[]) {
  state.setRunning(...jobs);
  const record = state.pending.create(sender, 'chat-1', '/workspace');
  await state.lifecycle.onAgentTurnFinished(
    { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
    { kind: 'completed', finalText: 'Started; will report.' },
  );
  expect(state.getRoute()?.reason).toBe('background-job');
  return record;
}

/** Production records a claimed or inbox-admitted sender when the turn starts
 *  (`agentInbox.runItem`, `claimedReplies.source`); the ledger reads that
 *  record so the route does not deliver a second copy (rule 2). */
async function startTurn(
  state: ReturnType<typeof wakeFixture>,
  exchangeId: string,
  who: AgentSenderMetadata,
): Promise<void> {
  await state.lifecycle.onAgentTurnStarted({
    pendingReplyId: exchangeId,
    targetConversationId: 'chat-1',
    sender: who,
  });
}

/** One armed route judged turn by turn through `settleRecoveryReply` directly,
 *  the shape the validator's compare/stale/seq harnesses used. The ledger is
 *  the rule-2 record the normal path would have left for this turn. */
function directFixture(
  options: {
    reason?: 'background-job' | undefined;
    queuedExit?: (conversationId: string) => boolean;
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-direct-'));
  const t = 1_000_000;
  let route: RecoveryReplyRoute | undefined;
  let messages: ChatMessage[] = [];
  const answered = new Set<string>();
  let jobsRunning = false;
  const sendLive = vi.fn(async (..._args: unknown[]) => ({
    status: 'completed' as const,
    finalText: '',
  }));
  const runtime = { isLive: vi.fn(async () => true), sendLive } as unknown as AskAgentRuntime;
  const state = {
    setRoute: (next: RecoveryReplyRoute | undefined) => {
      route = next;
    },
    getRoute: () => route,
    getMessages: () => messages,
  };
  const pending = new PendingAgentReplies(root, () => t, 90001);
  const armed = pending.create(sender, 'chat-1', '/workspace');
  route = {
    exchangeId: armed.exchangeId,
    sender,
    conversationId: 'chat-1',
    workspace: '/workspace',
    createdAt: t - 10_000,
    ...(options.reason !== undefined ? { reason: options.reason } : {}),
  };
  return {
    root,
    sendLive,
    armed,
    setMessages: (next: ChatMessage[]) => {
      messages = next;
    },
    setJobsRunning: (value: boolean) => {
      jobsRunning = value;
    },
    /** The normal reply path answered this sender in the turn being judged. */
    seedAnswered: (who: AgentSenderMetadata) => {
      answered.add(who.sessionId);
    },
    async step(end: BusTurnEnd): Promise<{ delta: number; routeLeft: string | undefined }> {
      const before = sendLive.mock.calls.length;
      await settleRecoveryReply('chat-1', end, {
        root,
        logPaths: { log: path.join(root, 'exchanges.jsonl'), lock: path.join(root, 'x.lock') },
        pending,
        runtime,
        getFacade: () => facadeFor(state),
        jobsRunning: () => jobsRunning,
        answeredSenders: {
          has: (_conversationId, who) => answered.has(who.sessionId),
          clear: () => answered.clear(),
        },
        hasPendingBackgroundExit: options.queuedExit,
      });
      return {
        delta: sendLive.mock.calls.length - before,
        routeLeft: route?.reason,
      };
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

const completed = (finalText: string): BusTurnEnd => ({ kind: 'completed', finalText });
const t = 1_000_000;

describe('P probes: the background route answers once (rule 1)', () => {
  it('P1: exit wake starts the turn; A (route sender) sends a message claimed mid-turn', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-p1-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      state.finishJob('exec-1');
      const now = Date.now() + 60_000;
      // The exit wake starts the turn; A's agent-bus message is claimed at a
      // tool gap: `claimedReplies.source` writes { role:'user', midTurn:true }
      // with no createdAt and no agentSender.
      state.setMessages([
        exitWake('exec-1', now),
        { role: 'user', content: 'A mid-turn message', midTurn: true },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Report for A.'));
      expect(state.sendLive.mock.calls.length - base).toBe(1);
      // No job left and no notice queued: the route clears (rule 3).
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('P1b: control — the mid-turn tell carries a createdAt (a sidebar tell)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-p1b-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      state.finishJob('exec-1');
      const now = Date.now() + 60_000;
      state.setMessages([
        exitWake('exec-1', now),
        { role: 'user', content: 'owner tell', createdAt: now + 1000, midTurn: true },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Report for A.'));
      expect(state.sendLive.mock.calls.length - base).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('P2: another agent starts the turn, drains an exit tell, an elapsed-time note lands later', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-p2-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1', 'exec-2']);
      const base = state.sendLive.mock.calls.length;
      state.finishJob('exec-1');
      const now = Date.now() + 60_000;
      state.setMessages([
        { role: 'user', content: 'B hold', createdAt: now, agentSender: otherAgent },
        exitWake('exec-1', now + 1000),
        // elapsedTimeNote / fileChangeReminder: internal, midTurn, no createdAt.
        {
          role: 'user',
          content: '[elapsed-time note] 10 minutes passed',
          internal: true,
          midTurn: true,
        },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('First job done.'));
      expect(state.sendLive.mock.calls.length - base).toBe(1);
      // exec-2 still runs: the route is kept, clock refreshed (rule 3).
      expect(state.getRoute()?.reason).toBe('background-job');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('P3: a thinking nudge (internal, no midTurn, no createdAt) lands after the drained tell', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-p3-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1', 'exec-2']);
      const base = state.sendLive.mock.calls.length;
      state.finishJob('exec-1');
      const now = Date.now() + 60_000;
      state.setMessages([
        { role: 'user', content: 'B hold', createdAt: now, agentSender: otherAgent },
        exitWake('exec-1', now + 1000),
        // RoundToolDispatch.nudgeThinking: role user, internal, no createdAt.
        { role: 'user', content: 'nudge', internal: true },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('First job done.'));
      expect(state.sendLive.mock.calls.length - base).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('P4: A sends a follow-up while the job runs; the exit wake starts a new turn', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-p4-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const now = Date.now() + 60_000;
      // A's follow-up turn starts and ends while exec-1 still runs.
      const followUp = state.pending.create(sender, 'chat-1', '/workspace');
      state.setMessages([
        { role: 'user', content: 'follow-up from A', createdAt: now, agentSender: sender },
      ]);
      await startTurn(state, followUp.exchangeId, sender);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: followUp.exchangeId, targetConversationId: 'chat-1', sender },
        completed('Follow-up answer.'),
      );
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Follow-up answer.'));
      const beforeWake = state.sendLive.mock.calls.length;
      expect(state.getRoute()?.reason).toBe('background-job');
      // The job exits after A's turn ended: the wake starts a new turn.
      state.finishJob('exec-1');
      state.setMessages([
        { role: 'user', content: 'follow-up from A', createdAt: now, agentSender: sender },
        exitWake('exec-1', now + 5000),
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Job answer.'));
      expect(state.sendLive.mock.calls.length - beforeWake).toBe(1);
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('P5: owner types while the job runs; the exit notice is drained mid-owner-turn', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-p5-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      const now = Date.now() + 60_000;
      state.finishJob('exec-1');
      state.setMessages([
        { role: 'user', content: 'owner question', createdAt: now },
        { ...exitWake('exec-1', now + 1000), midTurn: true },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Owner answer.'));
      expect(state.sendLive.mock.calls.length - base).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('P6: the exit wake turn is stopped; the turn-end stop note is the last message', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-p6-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      state.finishJob('exec-1');
      const now = Date.now() + 60_000;
      state.setMessages([
        exitWake('exec-1', now),
        {
          role: 'user',
          content: '[Forge] Your last turn was stopped before it finished.',
          internal: true,
        },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'cancelled',
        error: 'stopped by the owner',
      });
      expect(state.sendLive.mock.calls.length - base).toBe(1);
      expect(state.sendLive.mock.calls.at(-1)?.[2]).toBe(
        'Forge (chat "Review chat") replied:\n\nForge cancelled: stopped by the owner',
      );
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('P7: original incident — B starts the turn, the exit tell reaches it; A gets the report once, B its own reply', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-p7-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      state.finishJob('exec-1');
      const now = Date.now() + 60_000;
      // Rule 5: the job's exit reaches B's turn as a drained mid-turn tell.
      const bRecord = state.pending.create(otherAgent, 'chat-1', '/workspace');
      state.setMessages([
        { role: 'user', content: 'B hold', createdAt: now, agentSender: otherAgent },
        { ...exitWake('exec-1', now + 1000), midTurn: true },
      ]);
      await startTurn(state, bRecord.exchangeId, otherAgent);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: bRecord.exchangeId, targetConversationId: 'chat-1', sender: otherAgent },
        completed('Hold noted.'),
      );
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Hold noted.'));
      const calls = state.sendLive.mock.calls.slice(base).map((c: unknown[]) => ({
        to: (c[1] as { sessionId: string }).sessionId,
        text: String(c[2]),
      }));
      expect(calls.length).toBe(2);
      expect(calls.map((c) => c.to).sort()).toEqual(
        [sender.sessionId, otherAgent.sessionId].sort(),
      );
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('P8: A starts the turn and drains an exit tell mid-turn while exec-2 runs; A gets one answer', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-p8-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1', 'exec-2']);
      const base = state.sendLive.mock.calls.length;
      state.finishJob('exec-1');
      const now = Date.now() + 60_000;
      const followUp = state.pending.create(sender, 'chat-1', '/workspace');
      state.setMessages([
        { role: 'user', content: 'follow-up from A', createdAt: now, agentSender: sender },
        { ...exitWake('exec-1', now + 1000), midTurn: true },
      ]);
      // Rule 2: the normal path answered A in this turn, so the route counts
      // the sender answered and delivers no second copy.
      await startTurn(state, followUp.exchangeId, sender);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: followUp.exchangeId, targetConversationId: 'chat-1', sender },
        completed('Both answers in one: report.'),
      );
      await state.lifecycle.onConversationTurnFinished(
        'chat-1',
        completed('Both answers in one: report.'),
      );
      expect(state.sendLive.mock.calls.length - base).toBe(1);
      // exec-2 still runs: the route waits for its wake (rule 3).
      expect(state.getRoute()?.reason).toBe('background-job');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('claim variants: R15-R17', () => {
  it("R15: exit wake starts the turn; A's claimed message settles through the batch path first", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r15-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      state.finishJob('exec-1');
      const now = Date.now() + 60_000;
      // Production order (agentMessagingSetup.ts:349-352): the claimed set
      // settles through the batch first, then the route judges the turn.
      const claim = state.pending.create(sender, 'chat-1', '/workspace');
      state.setMessages([
        exitWake('exec-1', now),
        { role: 'user', content: 'A mid-turn bus message', midTurn: true },
      ]);
      const end = completed('Report for A.');
      await state.lifecycle.onAgentTurnsFinished(
        [{ pendingReplyId: claim.exchangeId, targetConversationId: 'chat-1', sender }],
        end,
      );
      await state.lifecycle.onConversationTurnFinished('chat-1', end);
      const extra = state.sendLive.mock.calls.slice(base).map((c: unknown[]) => ({
        to: (c[1] as { sessionId: string }).sessionId,
        text: String(c[2]),
      }));
      // One turn, one answer to A: the batch delivered it, and rule 2 stopped
      // the route from sending a second copy.
      expect(extra).toHaveLength(1);
      expect(extra[0]?.to).toBe(sender.sessionId);
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('R15b: control — without the claimed settlement, the route delivers once', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r15b-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      state.finishJob('exec-1');
      const now = Date.now() + 60_000;
      state.setMessages([
        exitWake('exec-1', now),
        { role: 'user', content: 'A mid-turn bus message', midTurn: true },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Report for A.'));
      expect(state.sendLive.mock.calls.length - base).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R16: B starts the turn with no job left; A's claimed message is answered exactly once", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r16-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      state.finishJob('exec-1');
      const now = Date.now() + 60_000;
      const b = state.pending.create(otherAgent, 'chat-1', '/workspace');
      const claim = state.pending.create(sender, 'chat-1', '/workspace');
      state.setMessages([
        { role: 'user', content: 'B hold', createdAt: now, agentSender: otherAgent },
        { role: 'user', content: 'A mid-turn message', midTurn: true },
      ]);
      const end = completed('Turn answer.');
      await state.lifecycle.onAgentTurnsFinished(
        [
          { pendingReplyId: b.exchangeId, targetConversationId: 'chat-1', sender: otherAgent },
          { pendingReplyId: claim.exchangeId, targetConversationId: 'chat-1', sender },
        ],
        end,
      );
      await state.lifecycle.onConversationTurnFinished('chat-1', end);
      const extra = state.sendLive.mock.calls.slice(base).map((c: unknown[]) => ({
        to: (c[1] as { sessionId: string }).sessionId,
        text: String(c[2]),
      }));
      // The exit notice never reached this turn, so rule 1 leaves the route
      // out of it; A's answer came from the batch alone.
      expect(extra.filter((c) => c.to === sender.sessionId)).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('R17: A starts a plain follow-up turn (no claim, job still running): no route delivery, route kept', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r17-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      const now = Date.now() + 60_000;
      state.setMessages([
        { role: 'user', content: 'A plain follow-up', createdAt: now, agentSender: sender },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Follow-up answer.'));
      expect(state.sendLive.mock.calls.length - base).toBe(0);
      expect(state.getRoute()?.reason).toBe('background-job');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('R1-R5: no wake, cancelled turns, legacy rows', () => {
  it('R1: job ends with NO wake (observed/stopped), then an unrelated B turn: B answer does not reach A', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r1-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      // exec-1 ends, but its exit notice is never delivered (terminalObserved
      // by `execution observe`, `execution stop`, or disarmNotify).
      state.finishJob('exec-1');
      const now = Date.now() + 60_000;
      const b = state.pending.create(otherAgent, 'chat-1', '/workspace');
      state.setMessages([
        { role: 'user', content: 'B unrelated message', createdAt: now, agentSender: otherAgent },
      ]);
      await startTurn(state, b.exchangeId, otherAgent);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: b.exchangeId, targetConversationId: 'chat-1', sender: otherAgent },
        completed('B answer.'),
      );
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('B answer.'));
      const extra = state.sendLive.mock.calls.slice(base).map((c: unknown[]) => ({
        to: (c[1] as { sessionId: string }).sessionId,
        text: String(c[2]),
      }));
      expect(extra.filter((c) => c.to === sender.sessionId)).toHaveLength(0);
      // Changed expectation: the turn does not qualify, so the route is left
      // untouched — it waits for a turn its notice reaches, or expires (the
      // old `spent` rule cleared it here).
      expect(state.getRoute()?.reason).toBe('background-job');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('R2: A own turn cancelled after exec-1 exited (notice still queued): the later wake turn still delivers', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r2-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      const now = Date.now() + 60_000;
      // A follow-up turn starts; exec-1 exits mid-turn; the owner presses Stop
      // before the tell is drained. The exit notice stays in the inbox.
      const followUp = state.pending.create(sender, 'chat-1', '/workspace');
      state.finishJob('exec-1');
      state.setMessages([
        { role: 'user', content: 'follow-up from A', createdAt: now, agentSender: sender },
        {
          role: 'user',
          content: '[Forge] Your last turn was stopped before it finished.',
          internal: true,
        },
      ]);
      await startTurn(state, followUp.exchangeId, sender);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: followUp.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'cancelled', error: 'stopped by the owner' },
      );
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'cancelled',
        error: 'stopped by the owner',
      });
      // The cancelled turn does not qualify; the route survives it. The next
      // turn runs the held exit notice as its starter.
      state.setMessages([
        { role: 'user', content: 'follow-up from A', createdAt: now, agentSender: sender },
        exitWake('exec-1', now + 5000),
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Job finished answer.'));
      expect(state.sendLive.mock.calls.length - base).toBeGreaterThanOrEqual(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('R3: A own turn drains exec-1 tell while exec-2 runs; exec-2 ends no wake; a B turn does not steal the answer', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r3-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1', 'exec-2']);
      const base = state.sendLive.mock.calls.length;
      const now = Date.now() + 60_000;
      const followUp = state.pending.create(sender, 'chat-1', '/workspace');
      state.finishJob('exec-1');
      state.setMessages([
        { role: 'user', content: 'follow-up from A', createdAt: now, agentSender: sender },
        { ...exitWake('exec-1', now + 1000), midTurn: true },
      ]);
      await startTurn(state, followUp.exchangeId, sender);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: followUp.exchangeId, targetConversationId: 'chat-1', sender },
        completed('Follow-up answer.'),
      );
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Follow-up answer.'));
      // exec-2 ends with no wake (observed/stopped).
      state.finishJob('exec-2');
      const b = state.pending.create(otherAgent, 'chat-1', '/workspace');
      state.setMessages([
        { role: 'user', content: 'follow-up from A', createdAt: now, agentSender: sender },
        { ...exitWake('exec-1', now + 1000), midTurn: true },
        {
          role: 'user',
          content: 'B unrelated message',
          createdAt: now + 50_000,
          agentSender: otherAgent,
        },
      ]);
      await startTurn(state, b.exchangeId, otherAgent);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: b.exchangeId, targetConversationId: 'chat-1', sender: otherAgent },
        completed('B answer.'),
      );
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('B answer.'));
      const extra = state.sendLive.mock.calls.slice(base).map((c: unknown[]) => ({
        to: (c[1] as { sessionId: string }).sessionId,
        text: String(c[2]),
      }));
      // B's answer is NOT sent to A: the judged turn starts at B's message,
      // and no exit notice reached it after that.
      expect(
        extra.filter((c) => c.to === sender.sessionId && c.text.includes('B answer')),
      ).toHaveLength(0);
      expect(state.getRoute()?.reason).toBe('background-job');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('R4: undated legacy rows before a dated exit wake: the wake still delivers', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r4-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      state.finishJob('exec-1');
      const now = Date.now();
      // Legacy-migrated transcript rows have no createdAt; the turn is judged
      // from the last dated user row onward.
      state.setMessages([
        { role: 'user', content: 'old legacy prompt' },
        { role: 'user', content: 'another undated legacy prompt' },
        exitWake('exec-1', now + 60_000),
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Job answer.'));
      expect(state.sendLive.mock.calls.length - base).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('R5: undated row is the turn start (no dated row after the route): the route waits', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r5-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      state.finishJob('exec-1');
      state.setMessages([{ role: 'user', content: 'undated owner prompt' }]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Owner answer.'));
      expect(state.sendLive.mock.calls.length - base).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('multi-turn sequences R6-R10 (direct settle)', () => {
  it('R6: A own turn ends as the job ends (no tell in it); the wake turn delivers', async () => {
    const harness = directFixture({ reason: 'background-job' });
    try {
      harness.setMessages([
        { role: 'user', content: 'A follow-up', createdAt: t + 2000, agentSender: sender },
      ]);
      const first = await harness.step(completed('Follow-up answer.'));
      harness.setMessages([
        { role: 'user', content: 'A follow-up', createdAt: t + 2000, agentSender: sender },
        exitWake('exec-1', t + 3000),
      ]);
      const second = await harness.step(completed('Job answer.'));
      expect(first.delta).toBe(0);
      expect(second.delta).toBe(1);
      expect(second.routeLeft).toBeUndefined();
    } finally {
      harness.cleanup();
    }
  });

  it('R7: A own turn ended cancelled; the held exit notice starts the next turn', async () => {
    const harness = directFixture({ reason: 'background-job' });
    try {
      harness.setMessages([
        { role: 'user', content: 'A follow-up', createdAt: t + 2000, agentSender: sender },
      ]);
      const first = await harness.step({ kind: 'cancelled', error: 'stopped by the owner' });
      harness.setMessages([
        { role: 'user', content: 'A follow-up', createdAt: t + 2000, agentSender: sender },
        exitWake('exec-1', t + 8000),
      ]);
      const second = await harness.step(completed('Job answer.'));
      expect(first.delta).toBe(0);
      expect(second.delta).toBe(1);
    } finally {
      harness.cleanup();
    }
  });

  it('R8: restart route, owner turn stopped, stop note last — 0, as at HEAD (decision 7)', async () => {
    const harness = directFixture({});
    try {
      harness.setMessages([
        { role: 'user', content: 'Owner prompt', createdAt: t + 2000 },
        {
          role: 'user',
          content: '[Forge] Your last turn was stopped before it finished.',
          internal: true,
        },
      ]);
      const first = await harness.step({ kind: 'cancelled', error: 'stopped by the owner' });
      // HEAD's last-row gate: the stop note is undated, so the turn does not
      // qualify, and the restart route is left untouched.
      expect(first.delta).toBe(0);
      expect(first.routeLeft).toBeUndefined();
    } finally {
      harness.cleanup();
    }
  });

  it('R9: restart route, completed owner turn with a trailing thinking nudge — 0, as at HEAD', async () => {
    const harness = directFixture({});
    try {
      harness.setMessages([
        { role: 'user', content: 'Owner prompt', createdAt: t + 2000 },
        { role: 'user', content: 'nudge', internal: true },
      ]);
      const first = await harness.step(completed('Owner answer.'));
      expect(first.delta).toBe(0);
    } finally {
      harness.cleanup();
    }
  });

  it('R10: background route, owner turn stopped, stop note last, no exit tell: no delivery', async () => {
    const harness = directFixture({ reason: 'background-job' });
    try {
      harness.setJobsRunning(true);
      harness.setMessages([
        { role: 'user', content: 'Owner prompt', createdAt: t + 2000 },
        {
          role: 'user',
          content: '[Forge] Your last turn was stopped before it finished.',
          internal: true,
        },
      ]);
      const first = await harness.step({ kind: 'cancelled', error: 'stopped by the owner' });
      expect(first.delta).toBe(0);
      expect(first.routeLeft).toBe('background-job');
    } finally {
      harness.cleanup();
    }
  });
});

describe('second-job probes R11-R14', () => {
  it('R11: A own turn drains exec-1 tell while exec-2 runs — keep; the exec-2 wake delivers once', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r11-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1', 'exec-2']);
      const base = state.sendLive.mock.calls.length;
      const now = Date.now() + 60_000;
      const followUp = state.pending.create(sender, 'chat-1', '/workspace');
      state.finishJob('exec-1');
      state.setMessages([
        { role: 'user', content: 'follow-up from A', createdAt: now, agentSender: sender },
        { ...exitWake('exec-1', now + 1000), midTurn: true },
      ]);
      await startTurn(state, followUp.exchangeId, sender);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: followUp.exchangeId, targetConversationId: 'chat-1', sender },
        completed('Follow-up answer.'),
      );
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Follow-up answer.'));
      // Rule 2 answered A through the normal path; exec-2 keeps the route.
      expect(state.getRoute()?.reason).toBe('background-job');
      expect(state.sendLive.mock.calls.length - base).toBe(1);
      // exec-2 finishes; its exit wake starts a new turn.
      state.finishJob('exec-2');
      state.setMessages([
        { role: 'user', content: 'follow-up from A', createdAt: now, agentSender: sender },
        { ...exitWake('exec-1', now + 1000), midTurn: true },
        exitWake('exec-2', now + 9000),
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Second job answer.'));
      const extra = state.sendLive.mock.calls.slice(base).map((c: unknown[]) => String(c[2]));
      expect(extra.filter((x) => x.includes('Second job answer.'))).toHaveLength(1);
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('R12: A own turn drains both exit tells (both jobs ended) — one delivery total, route cleared', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r12-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1', 'exec-2']);
      const base = state.sendLive.mock.calls.length;
      const now = Date.now() + 60_000;
      const followUp = state.pending.create(sender, 'chat-1', '/workspace');
      state.finishJob('exec-1');
      state.finishJob('exec-2');
      state.setMessages([
        { role: 'user', content: 'follow-up from A', createdAt: now, agentSender: sender },
        { ...exitWake('exec-1', now + 1000), midTurn: true },
        { ...exitWake('exec-2', now + 2000), midTurn: true },
      ]);
      await startTurn(state, followUp.exchangeId, sender);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: followUp.exchangeId, targetConversationId: 'chat-1', sender },
        completed('Both job answers.'),
      );
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Both job answers.'));
      // The normal path answered A; rule 2 stops the second copy; no job and
      // no queued notice clear the route (rule 3).
      expect(state.sendLive.mock.calls.length - base).toBe(1);
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('R13: undated legacy owner row AFTER the route, before a dated exit wake: the wake still delivers', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r13-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      state.finishJob('exec-1');
      const now = Date.now() + 60_000;
      state.setMessages([
        { role: 'user', content: 'undated legacy prompt' },
        exitWake('exec-1', now),
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Job answer.'));
      expect(state.sendLive.mock.calls.length - base).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('R14: undated owner row is the newest row after a dated exit wake: the wake still delivers', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r14-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      state.finishJob('exec-1');
      const now = Date.now() + 60_000;
      state.setMessages([
        exitWake('exec-1', now),
        { role: 'user', content: 'undated owner prompt' },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Answer.'));
      expect(state.sendLive.mock.calls.length - base).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('stale-route discrimination S0-S13 (direct settle)', () => {
  const scenarios: {
    name: string;
    reason?: 'background-job' | undefined;
    jobsRunning: boolean;
    answered: AgentSenderMetadata[];
    messages: ChatMessage[];
    deliveries: number;
    routeLeft: string | undefined;
  }[] = [
    {
      name: 'S0 wake only (control): the starter is the exit notice',
      jobsRunning: false,
      answered: [],
      messages: [exitWake('exec-1', t + 1000)],
      deliveries: 1,
      routeLeft: undefined,
    },
    {
      name: 'S1 wake then a bus mid-turn claim by A: trailing undated rows do not hide the wake',
      jobsRunning: false,
      answered: [],
      messages: [
        exitWake('exec-1', t + 1000),
        { role: 'user', content: 'A mid-turn bus message', midTurn: true },
      ],
      deliveries: 1,
      routeLeft: undefined,
    },
    {
      name: 'S2 wake then a bus mid-turn claim by B: same shape, same answer',
      jobsRunning: false,
      answered: [],
      messages: [
        exitWake('exec-1', t + 1000),
        { role: 'user', content: 'B mid-turn bus message', midTurn: true },
      ],
      deliveries: 1,
      routeLeft: undefined,
    },
    {
      name: 'S3 wake then a thinking nudge (internal, no midTurn, no createdAt)',
      jobsRunning: false,
      answered: [],
      messages: [
        exitWake('exec-1', t + 1000),
        { role: 'user', content: 'thinking nudge', internal: true },
      ],
      deliveries: 1,
      routeLeft: undefined,
    },
    {
      name: 'S4 wake then a stop-check block (internal, midTurn, no createdAt)',
      jobsRunning: false,
      answered: [],
      messages: [
        exitWake('exec-1', t + 1000),
        { role: 'user', content: 'stop-check', internal: true, midTurn: true },
      ],
      deliveries: 1,
      routeLeft: undefined,
    },
    {
      name: 'S5 wake then a mid-turn compaction resume nudge (internal, no midTurn, no createdAt)',
      jobsRunning: false,
      answered: [],
      messages: [
        exitWake('exec-1', t + 1000),
        { role: 'user', content: 'compaction resume nudge', internal: true },
      ],
      deliveries: 1,
      routeLeft: undefined,
    },
    {
      name: 'S6 wake turn stopped: the turn-end stop note is last (internal, no createdAt)',
      jobsRunning: false,
      answered: [],
      messages: [
        exitWake('exec-1', t + 1000),
        {
          role: 'user',
          content: '[Forge] Your last turn was stopped before it finished.',
          internal: true,
        },
      ],
      deliveries: 1,
      routeLeft: undefined,
    },
    {
      name: 'S7 B starts the turn, drains the exit tell, an elapsed note lands later; exec-2 runs',
      jobsRunning: true,
      answered: [],
      messages: [
        { role: 'user', content: 'B hold', createdAt: t + 2000, agentSender: otherAgent },
        exitWake('exec-1', t + 3000, true),
        { role: 'user', content: 'elapsed', createdAt: t + 4000, internal: true, midTurn: true },
      ],
      deliveries: 1,
      routeLeft: 'background-job',
    },
    {
      name: 'S8 B starts, drains the exit tell, then an A bus mid-turn claim; exec-2 runs',
      jobsRunning: true,
      answered: [],
      messages: [
        { role: 'user', content: 'B hold', createdAt: t + 2000, agentSender: otherAgent },
        exitWake('exec-1', t + 3000, true),
        { role: 'user', content: 'A claim', midTurn: true },
      ],
      deliveries: 1,
      routeLeft: 'background-job',
    },
    {
      name: 'S9 owner types while the job runs; the exit tell is drained into the owner turn',
      jobsRunning: false,
      answered: [],
      messages: [
        { role: 'user', content: 'owner question', createdAt: t + 2000 },
        exitWake('exec-1', t + 3000, true),
      ],
      deliveries: 1,
      routeLeft: undefined,
    },
    {
      name: 'S10 A starts the turn, drains the exit tell, another job runs: rule 2 keeps it at 0',
      jobsRunning: true,
      answered: [sender],
      messages: [
        { role: 'user', content: 'A follow-up', createdAt: t + 2000, agentSender: sender },
        exitWake('exec-1', t + 3000, true),
      ],
      deliveries: 0,
      routeLeft: 'background-job',
    },
    {
      name: 'S11 B starts the turn after the job ended: changed to 0 — no exit notice reached the turn',
      jobsRunning: false,
      answered: [],
      messages: [{ role: 'user', content: 'B hold', createdAt: t + 2000, agentSender: otherAgent }],
      deliveries: 0,
      routeLeft: 'background-job',
    },
    {
      name: 'S12 an owner turn newer than an older agent message: the route is not pulled in',
      jobsRunning: false,
      answered: [],
      messages: [
        { role: 'user', content: 'B hold', createdAt: t + 2000, agentSender: otherAgent },
        { role: 'user', content: 'Owner private follow-up', createdAt: t + 5000 },
      ],
      deliveries: 0,
      routeLeft: 'background-job',
    },
    {
      name: "Stale 1: changed to 0 — the judged turn is B's later message, and the tell sits before it",
      jobsRunning: false,
      answered: [],
      messages: [
        { role: 'user', content: 'A follow-up', createdAt: t + 2000, agentSender: sender },
        exitWake('exec-1', t + 3000, true),
        { role: 'user', content: 'B later message', createdAt: t + 9000, agentSender: otherAgent },
      ],
      deliveries: 0,
      routeLeft: 'background-job',
    },
    {
      name: "Stale 2: an owner turn between does not qualify; B's later turn still finds no notice after it",
      jobsRunning: false,
      answered: [],
      messages: [
        { role: 'user', content: 'A follow-up', createdAt: t + 2000, agentSender: sender },
        exitWake('exec-1', t + 3000, true),
        { role: 'user', content: 'owner prompt', createdAt: t + 5000 },
        { role: 'user', content: 'B later message', createdAt: t + 9000, agentSender: otherAgent },
      ],
      deliveries: 0,
      routeLeft: 'background-job',
    },
    {
      name: 'S13: changed to 1 — an undated truncation note no longer outranks the wake starter',
      jobsRunning: false,
      answered: [],
      messages: [
        exitWake('exec-1', t + 1000),
        { role: 'user', content: 'truncation guidance', internal: true },
      ],
      deliveries: 1,
      routeLeft: undefined,
    },
  ];

  for (const scenario of scenarios) {
    it(scenario.name, async () => {
      const harness = directFixture({
        reason: scenario.name.startsWith('R') ? scenario.reason : 'background-job',
      });
      try {
        harness.setJobsRunning(scenario.jobsRunning);
        harness.setMessages(scenario.messages);
        for (const who of scenario.answered) harness.seedAnswered(who);
        const result = await harness.step(completed('Turn answer.'));
        expect(result.delta).toBe(scenario.deliveries);
        expect(result.routeLeft).toBe(scenario.routeLeft);
      } finally {
        harness.cleanup();
      }
    });
  }
});

describe('stale-lifecycle: the sender own turn, then a later B turn', () => {
  it('clears the route at the sender own turn (rule 2 + rule 3); the later B turn answers B only', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-stalelife-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      // A sends a follow-up; the job exits mid-turn; the drained tell is in
      // the transcript. The normal path answered A, so rule 2 stops the second
      // copy, and no job or queued notice clears the route (rule 3).
      state.finishJob('exec-1');
      const now = Date.now() + 60_000;
      const followUp = state.pending.create(sender, 'chat-1', '/workspace');
      state.setMessages([
        { role: 'user', content: 'follow-up from A', createdAt: now, agentSender: sender },
        { ...exitWake('exec-1', now + 1000), midTurn: true },
      ]);
      await startTurn(state, followUp.exchangeId, sender);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: followUp.exchangeId, targetConversationId: 'chat-1', sender },
        completed('Follow-up answer with the job result.'),
      );
      await state.lifecycle.onConversationTurnFinished(
        'chat-1',
        completed('Follow-up answer with the job result.'),
      );
      expect(state.getRoute()).toBeUndefined();
      expect(state.sendLive.mock.calls.length - base).toBe(1);
      // A later unrelated turn started by another agent B.
      const b = state.pending.create(otherAgent, 'chat-1', '/workspace');
      state.setMessages([
        { role: 'user', content: 'follow-up from A', createdAt: now, agentSender: sender },
        { ...exitWake('exec-1', now + 1000), midTurn: true },
        {
          role: 'user',
          content: 'B unrelated message',
          createdAt: now + 50_000,
          agentSender: otherAgent,
        },
      ]);
      await startTurn(state, b.exchangeId, otherAgent);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: b.exchangeId, targetConversationId: 'chat-1', sender: otherAgent },
        completed('B message answer.'),
      );
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('B message answer.'));
      const extra = state.sendLive.mock.calls.slice(base).map((c: unknown[]) => ({
        to: (c[1] as { sessionId: string }).sessionId,
        text: String(c[2]),
      }));
      // B only: no route is left to drag A into the later turn.
      expect(extra.filter((c) => c.to === sender.sessionId)).toHaveLength(1);
      expect(extra.filter((c) => c.to === otherAgent.sessionId)).toHaveLength(1);
      expect(
        extra.some((c) => c.text === 'Forge (chat "Review chat") replied:\n\nB message answer.'),
      ).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('rule 3: a queued exit notice keeps the route', () => {
  it('keeps the route while an exit notice is still queued, then clears it once the queue drains', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-rule3-'));
    try {
      let queued = false;
      const state = wakeFixture(root, { queuedExit: () => queued });
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      state.finishJob('exec-1');
      // A second notice is still queued for the chat (a later job's exit that
      // has not reached a turn yet), so the judged turn keeps the route even
      // with no job running, clock refreshed.
      queued = true;
      const now = Date.now() + 60_000;
      state.setMessages([exitWake('exec-1', now)]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Job answer.'));
      expect(state.sendLive.mock.calls.length - base).toBe(1);
      expect(state.getRoute()?.reason).toBe('background-job');
      // The queue drains and a later turn reaches a fresh exit notice: the
      // route answers once more, then clears (no job, no queued notice).
      queued = false;
      state.setMessages([exitWake('exec-2', Date.now() + 120_000)]);
      await state.lifecycle.onConversationTurnFinished(
        'chat-1',
        completed('Second notice answer.'),
      );
      expect(state.sendLive.mock.calls.length - base).toBe(2);
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('round 5 findings: the ledger, the baseline, the stale route', () => {
  it('C: a sender turn that ends failed without settling leaves no record for the next wake', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-c-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      // Production order (`agentInbox.runItem`): onAgentTurnStarted fires
      // before host.submit. A preflight refusal returns from SendPipeline.send
      // without notifyConversationSettled, so the settle never spends the
      // record; onAgentTurnFinished still delivers the failure.
      const followUp = state.pending.create(sender, 'chat-1', '/workspace');
      await startTurn(state, followUp.exchangeId, sender);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: followUp.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'failed', error: 'Forge: no active model selected.' },
      );
      // The job exits and its wake turn finishes: rule 1 says this turn owes
      // A one report — the failed turn's record must not count as this turn's.
      state.finishJob('exec-1');
      state.setMessages([exitWake('exec-1', Date.now() + 60_000)]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Job report for A.'));
      const calls = state.sendLive.mock.calls.slice(base).map((c: unknown[]) => ({
        to: (c[1] as { sessionId: string }).sessionId,
        text: String(c[2]),
      }));
      expect(calls.filter((c) => c.text.includes('Job report for A.'))).toHaveLength(1);
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('C2: a turn refused before it ran leaves the ledger clean for the next wake', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-c2-'));
    try {
      const state = wakeFixture(root);
      await armRoute(state, ['exec-1']);
      const base = state.sendLive.mock.calls.length;
      // The refusal shape of C: the sender turn is recorded at start, refused
      // before a turn ran, and delivered as failed without a settle.
      const second = state.pending.create(sender, 'chat-1', '/workspace');
      await startTurn(state, second.exchangeId, sender);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: second.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'failed', error: 'refused before a turn ran' },
      );
      state.finishJob('exec-1');
      state.setMessages([exitWake('exec-1', Date.now() + 60_000)]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'The job report for A.',
      });
      const calls = state.sendLive.mock.calls.slice(base).map((c: unknown[]) => String(c[2]));
      expect(calls.filter((text) => text.includes('The job report for A.'))).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('F: the rule-3 clock refresh does not move the qualification baseline past a queued notice', async () => {
    let queued = true;
    const harness = directFixture({ reason: 'background-job', queuedExit: () => queued });
    try {
      // Turn 1: the owner turn drains exec-1's notice mid-turn; exec-2's
      // notice arrived earlier (t - 2_000) and is still queued, so rule 3
      // keeps the route and refreshes only its 24 h clock.
      harness.setMessages([
        { role: 'user', content: 'owner prompt 1', createdAt: t - 6_000 },
        { ...exitWake('exec-1', t - 4_000), midTurn: true },
      ]);
      const first = await harness.step(completed('Owner answer 1.'));
      expect(first.delta).toBe(1);
      expect(first.routeLeft).toBe('background-job');
      // The queued notice drains mid-turn into turn 2, keeping its earlier
      // arrival stamp: it is dated after the route's arming baseline, so the
      // turn still qualifies.
      queued = false;
      harness.setMessages([
        { role: 'user', content: 'owner prompt 1', createdAt: t - 6_000 },
        { ...exitWake('exec-1', t - 4_000), midTurn: true },
        { role: 'user', content: 'owner prompt 2', createdAt: t + 1_000 },
        { ...exitWake('exec-2', t - 2_000), midTurn: true },
      ]);
      const second = await harness.step(completed('Owner answer 2 with job 2 report.'));
      expect(second.delta).toBe(1);
    } finally {
      harness.cleanup();
    }
  });

  it('F2: a notice queued before the clock refresh still qualifies afterwards (production shape)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-f2-'));
    try {
      const inbox = new MidTurnInbox();
      const state = wakeFixture(root, { queuedExit: (id) => inbox.hasPendingBackgroundExit(id) });
      state.setRunning('exec-1', 'exec-2');
      const record = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Started both jobs.' },
      );
      expect(state.getRoute()?.reason).toBe('background-job');
      // Wake turn 1 starts on exec-1's notice; while it runs, exec-2 exits and
      // its notice queues in the inbox, stamped on arrival.
      inbox.add('chat-1', {
        id: 'tell-exec2',
        text: 'Background job exec-2 finished.',
        internal: true,
        origin: { kind: 'background-exit', jobId: 'exec-2' },
      });
      state.finishJob('exec-1');
      state.finishJob('exec-2');
      // The owner stops the wake turn: the held tell goes back to the inbox
      // with its original arrival stamp before the settle runs.
      const held = inbox.takeUndelivered('chat-1');
      for (const tell of held) inbox.add('chat-1', tell);
      state.setMessages([exitWake('exec-1', Date.now() + 60_000)]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'cancelled',
        error: 'stopped by the owner',
      });
      expect(state.getRoute()?.reason).toBe('background-job');
      expect(inbox.hasPendingBackgroundExit('chat-1')).toBe(true);
      // The queued exec-2 notice drains mid-turn into the next turn with its
      // arrival stamp — a moment before the refresh: the qualification
      // baseline is the arming time, so the notice still counts.
      const mid2 = state.sendLive.mock.calls.length;
      state.setMessages([
        exitWake('exec-1', Date.now() + 60_000),
        { role: 'user', content: 'owner prompt', createdAt: Date.now() + 5_000 },
        {
          role: 'user',
          content: 'Background job exec-2 finished.',
          createdAt: held[0]!.createdAt,
          internal: true,
          midTurn: true,
          origin: held[0]!.origin,
        },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'Owner turn answer with the exec-2 result.',
      });
      const afterTurn2 = state.sendLive.mock.calls.slice(mid2).map((c: unknown[]) => String(c[2]));
      expect(afterTurn2.filter((text) => text.includes('exec-2 result'))).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('F3: the first wake qualifies while the second exit notice is queued; the second report still arrives', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-f3-'));
    try {
      const inbox = new MidTurnInbox();
      const state = wakeFixture(root, { queuedExit: (id) => inbox.hasPendingBackgroundExit(id) });
      state.setRunning('exec-1', 'exec-2');
      const record = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Started two jobs.' },
      );
      const base = state.sendLive.mock.calls.length;
      // exec-2 exits during exec-1's wake turn: its notice lands in the inbox,
      // stamped at arrival, before the turn settles.
      inbox.add('chat-1', {
        id: 'tell-exec2',
        text: 'Background job exec-2 finished.',
        internal: true,
        origin: { kind: 'background-exit', jobId: 'exec-2' },
      });
      state.finishJob('exec-1');
      state.finishJob('exec-2');
      state.setMessages([exitWake('exec-1', Date.now() + 60_000)]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'Report for exec-1.',
      });
      const firstCalls = state.sendLive.mock.calls.slice(base).map((c: unknown[]) => String(c[2]));
      expect(firstCalls.filter((text) => text.includes('Report for exec-1.'))).toHaveLength(1);
      expect(state.getRoute()?.reason).toBe('background-job');
      // The next turn drains the queued exec-2 notice with its original
      // arrival stamp: the baseline is still the arming moment, so it counts.
      const mid = state.sendLive.mock.calls.length;
      const held = inbox.takeUndelivered('chat-1');
      state.setMessages([
        exitWake('exec-1', Date.now() + 60_000),
        {
          role: 'user',
          content: held[0]!.text,
          createdAt: held[0]!.createdAt,
          internal: true,
          origin: held[0]!.origin,
        },
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'Report for exec-2.',
      });
      const secondCalls = state.sendLive.mock.calls.slice(mid).map((c: unknown[]) => String(c[2]));
      expect(secondCalls.filter((text) => text.includes('Report for exec-2.'))).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('H: a stale background route does not block a new sender from arming its job', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-h-'));
    try {
      const state = wakeFixture(root, { trackJobStarts: true });
      const now = Date.now();
      // A's turn arms the route while exec-1 runs (started before the arm).
      state.startJob('exec-1', now - 5_000);
      const record = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Started.' },
      );
      expect(state.getRoute()?.sender.sessionId).toBe(sender.sessionId);
      // exec-1 ends with no wake (observed/stopped): the route owes nothing.
      state.finishJob('exec-1');
      // B sends a message; a new job runs during B's turn, started after the arm.
      state.startJob('exec-2', now + 1_000);
      const bRecord = state.pending.create(otherAgent, 'chat-1', '/workspace');
      state.setMessages([
        { role: 'user', content: 'B hold', createdAt: now + 60_000, agentSender: otherAgent },
      ]);
      await startTurn(state, bRecord.exchangeId, otherAgent);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: bRecord.exchangeId, targetConversationId: 'chat-1', sender: otherAgent },
        { kind: 'completed', finalText: 'B answer, hold noted.' },
      );
      // Rule 3's test on the armed route: no job it was armed for runs and no
      // notice is queued, so the stale route yields to the new sender.
      expect(state.getRoute()?.sender.sessionId).toBe(otherAgent.sessionId);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'B answer, hold noted.',
      });
      // exec-2 exits and wakes the chat: the report goes to B, the new sender.
      state.finishJob('exec-2');
      const base = state.sendLive.mock.calls.length;
      state.setMessages([
        { role: 'user', content: 'B hold', createdAt: now + 60_000, agentSender: otherAgent },
        exitWake('exec-2', now + 90_000),
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'completed',
        finalText: 'exec-2 report.',
      });
      const calls = state.sendLive.mock.calls.slice(base).map((c: unknown[]) => ({
        to: (c[1] as { sessionId: string }).sessionId,
        text: String(c[2]),
      }));
      expect(calls).toHaveLength(1);
      expect(calls[0]?.to).toBe(otherAgent.sessionId);
      expect(calls[0]?.text.includes('exec-2 report.')).toBe(true);
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('H2 control: a route whose job still runs is kept when a new sender arms', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-h2-'));
    try {
      const state = wakeFixture(root, { trackJobStarts: true });
      const now = Date.now();
      state.startJob('exec-1', now - 5_000);
      const record = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Started.' },
      );
      // B arms while exec-1 — a job the route was armed for — still runs.
      state.startJob('exec-2', now + 1_000);
      const bRecord = state.pending.create(otherAgent, 'chat-1', '/workspace');
      state.setMessages([
        { role: 'user', content: 'B hold', createdAt: now + 60_000, agentSender: otherAgent },
      ]);
      await startTurn(state, bRecord.exchangeId, otherAgent);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: bRecord.exchangeId, targetConversationId: 'chat-1', sender: otherAgent },
        { kind: 'completed', finalText: 'B answer.' },
      );
      // The route still owes exec-1's answer: it keeps its sender.
      expect(state.getRoute()?.sender.sessionId).toBe(sender.sessionId);
      // Both jobs end; the wake reaches the route: A gets the report.
      state.finishJob('exec-1');
      state.finishJob('exec-2');
      const base = state.sendLive.mock.calls.length;
      state.setMessages([
        { role: 'user', content: 'B hold', createdAt: now + 60_000, agentSender: otherAgent },
        exitWake('exec-1', now + 90_000),
      ]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Job report.'));
      const calls = state.sendLive.mock.calls.slice(base).map((c: unknown[]) => ({
        to: (c[1] as { sessionId: string }).sessionId,
        text: String(c[2]),
      }));
      expect(calls).toHaveLength(1);
      expect(calls[0]?.to).toBe(sender.sessionId);
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('H3 control: a queued exit notice keeps the stale route when a new sender arms', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-h3-'));
    try {
      const state = wakeFixture(root, { trackJobStarts: true, queuedExit: () => true });
      const now = Date.now();
      // A's turn arms the route while exec-1 runs (started before the arm).
      state.startJob('exec-1', now - 5_000);
      const record = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Started.' },
      );
      // exec-1 ends with its notice still queued; B starts a new job and its
      // turn end arms against A's route: rule 3's test keeps it, because the
      // queued notice still owes A an answer.
      state.finishJob('exec-1');
      state.startJob('exec-2', now + 1_000);
      const bRecord = state.pending.create(otherAgent, 'chat-1', '/workspace');
      await startTurn(state, bRecord.exchangeId, otherAgent);
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: bRecord.exchangeId, targetConversationId: 'chat-1', sender: otherAgent },
        { kind: 'completed', finalText: 'B answer.' },
      );
      expect(state.getRoute()?.sender.sessionId).toBe(sender.sessionId);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('round 6: the expiresAt stamp survives persistence', () => {
  it('R5-1a: a route with expiresAt survives runtime -> persisted -> schema -> runtime', () => {
    const route: RecoveryReplyRoute = {
      exchangeId: '11111111-1111-4111-8111-111111111111',
      sender,
      conversationId: 'chat-1',
      workspace: '/workspace',
      createdAt: 1_000,
      reason: 'background-job',
      expiresAt: 5_000,
    };
    const conv: ConversationRuntime = {
      id: 'chat-1',
      title: 'chat',
      createdAt: 1,
      updatedAt: 2,
      messages: [{ role: 'user', content: 'hi' }],
      recoveryReplyRoute: route,
    };
    const session: SidebarRuntime = {
      activeConversationId: 'chat-1',
      conversations: [conv],
      history: [],
    };
    const persisted = runtimeToPersisted(session).conversations[0]!;
    expect(persisted.recovery_reply_route).toEqual(route);
    const parsed = conversationPersistedSchema.parse(persisted);
    const back = persistedToRuntime(parsed);
    expect(back.recoveryReplyRoute).toEqual(route);
    expect(back.recoveryReplyRoute?.expiresAt).toBe(5_000);
    const viaSchema = recoveryReplyRouteSchema.parse(JSON.parse(JSON.stringify(route)));
    expect(viaSchema.expiresAt).toBe(5_000);
  });

  it('R5-1b: a route written before the change (no expiresAt) parses, loads and expires from createdAt', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r51b-'));
    try {
      const old: RecoveryReplyRoute = {
        exchangeId: '22222222-2222-4222-8222-222222222222',
        sender,
        conversationId: 'chat-1',
        workspace: '/workspace',
        createdAt: 1_000,
        reason: 'background-job',
      };
      const conv: ConversationRuntime = {
        id: 'chat-1',
        title: 'chat',
        createdAt: 1,
        updatedAt: 2,
        messages: [{ role: 'user', content: 'hi' }],
        recoveryReplyRoute: old,
      };
      const session: SidebarRuntime = {
        activeConversationId: 'chat-1',
        conversations: [conv],
        history: [],
      };
      const persisted = runtimeToPersisted(session).conversations[0]!;
      expect('expiresAt' in (persisted.recovery_reply_route ?? {})).toBe(false);
      const parsed = conversationPersistedSchema.parse(persisted);
      const back = persistedToRuntime(parsed);
      expect(back.recoveryReplyRoute).toEqual(old);
      expect(back.recoveryReplyRoute?.expiresAt).toBeUndefined();

      // Expiry reads the route: just before the 24 h mark it is still live,
      // and at the mark it clears with the notice that says so.
      let now = 1_000;
      let route: RecoveryReplyRoute | undefined = back.recoveryReplyRoute;
      const notices: string[] = [];
      const facade = {
        status: () => ({ conversations: [{ id: 'chat-1', title: 'Review chat' }] }),
        getAgentLink: () => linked,
        showConversationNotice: (_id: string, n: string) => notices.push(n),
        getConversation: () => ({ id: 'chat-1', recoveryReplyRoute: route, messages: [] }),
        setRecoveryReplyRoute: (_id: string, next: RecoveryReplyRoute | undefined) => {
          route = next;
          return true;
        },
      } as unknown as ForgeHostFacade;
      const parts = {
        root,
        logPaths: { log: path.join(root, 'exchanges.jsonl'), lock: path.join(root, 'x.lock') },
        pending: new PendingAgentReplies(root, () => now, 90001),
        runtime: {
          isLive: vi.fn(async () => true),
          sendLive: vi.fn(async () => ({ status: 'completed' as const, finalText: '' })),
        } as unknown as AskAgentRuntime,
        getFacade: () => facade,
        jobsRunning: () => false,
        answeredSenders: { has: () => false, clear: () => undefined },
        hasPendingBackgroundExit: () => false,
      };
      now = 1_000 + PENDING_AGENT_REPLY_TTL_MS - 1;
      await settleRecoveryReply('chat-1', completed('late report'), parts);
      expect(route).toBeDefined();
      now = 1_000 + PENDING_AGENT_REPLY_TTL_MS;
      await settleRecoveryReply('chat-1', completed('expired report'), parts);
      expect(route).toBeUndefined();
      expect(notices.some((n) => n.includes('expired after 24 hours'))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('round 6: cancel and busy-requeue ends retire the answered record', () => {
  it('R5-3a: a cancelled turn after a recorded start does not leak the ledger', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r53a-'));
    try {
      const state = wakeFixture(root, { trackJobStarts: true });
      state.startJob('exec-1', Date.now() - 5_000);
      const aRecord = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: aRecord.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Started.' },
      );
      expect(state.getRoute()?.reason).toBe('background-job');
      // A second message from A starts — its start records the ledger — then is
      // withdrawn before it finishes: onAgentTurnCancelled is the only turn
      // event that fires afterwards, and the record must not leak into the wake.
      const second = state.pending.create(sender, 'chat-1', '/workspace');
      await startTurn(state, second.exchangeId, sender);
      await state.lifecycle.onAgentTurnCancelled({
        pendingReplyId: second.exchangeId,
        targetConversationId: 'chat-1',
        sender,
      });
      // The job exits and its wake turn finishes: A's report must still arrive.
      state.finishJob('exec-1');
      const base = state.sendLive.mock.calls.length;
      state.setMessages([exitWake('exec-1', Date.now() + 60_000)]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Job report for A.'));
      const calls = state.sendLive.mock.calls.slice(base).map((c: unknown[]) => ({
        to: (c[1] as { sessionId: string }).sessionId,
        text: String(c[2]),
      }));
      expect(calls.filter((c) => c.text.includes('Job report for A.'))).toHaveLength(1);
      expect(state.getRoute()).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('R5-3b: real AgentInbox — submit throws while busy (requeued), the sender withdraws; the wake report still arrives', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r53b-'));
    let inbox: AgentInbox | undefined;
    try {
      const state = wakeFixture(root, { trackJobStarts: true });
      state.startJob('exec-1', Date.now() - 5_000);
      const aRecord = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: aRecord.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Started.' },
      );
      let busy = false;
      let started = false;
      const host: InboxHost = {
        isBusy: () => busy,
        laneOf: () => 'chat-1',
        submit: async () => {
          started = true;
          busy = true; // the race the inbox lost: the chat turned busy mid-run
          throw new Error('lost a race with a prompt the user typed');
        },
        warn: () => undefined,
        onAgentTurnStarted: (opts) =>
          state.lifecycle.onAgentTurnStarted({
            ...(opts.pendingReplyId ? { pendingReplyId: opts.pendingReplyId } : {}),
            ...(opts.targetConversationId
              ? { targetConversationId: opts.targetConversationId }
              : {}),
            ...(opts.sender ? { sender: opts.sender } : {}),
          }),
        onAgentTurnFinished: (opts, end) =>
          state.lifecycle.onAgentTurnFinished(
            {
              pendingReplyId: opts.pendingReplyId ?? '',
              targetConversationId: opts.targetConversationId ?? '',
              ...(opts.sender ? { sender: opts.sender } : {}),
            },
            end,
          ),
        onAgentTurnCancelled: (opts) =>
          state.lifecycle.onAgentTurnCancelled({
            pendingReplyId: opts.pendingReplyId ?? '',
            targetConversationId: opts.targetConversationId ?? '',
            ...(opts.sender ? { sender: opts.sender } : {}),
          }),
        onAgentRunRequeued: (opts) =>
          state.lifecycle.onAgentRunRequeued({
            ...(opts.pendingReplyId ? { pendingReplyId: opts.pendingReplyId } : {}),
            ...(opts.targetConversationId
              ? { targetConversationId: opts.targetConversationId }
              : {}),
            ...(opts.sender ? { sender: opts.sender } : {}),
          }),
      };
      inbox = new AgentInbox(host, 5);
      const second = state.pending.create(sender, 'chat-1', '/workspace');
      const accepted = inbox.accept('follow-up from A', 'claude', false, {
        from: 'claude',
        sender,
        pendingReplyId: second.exchangeId,
        targetConversationId: 'chat-1',
      });
      expect(accepted).toBeDefined();
      // `started` proves the item left the queue; the queue holding one again
      // can then only be the requeue after the throw.
      await vi.waitFor(() => expect(started).toBe(true));
      await vi.waitFor(() => expect(inbox?.pending).toBe(1));
      expect(inbox.cancel('claude', accepted!.id)).toBe(1);
      busy = false;
      // The job exits and its wake turn finishes while nothing else runs.
      state.finishJob('exec-1');
      const base = state.sendLive.mock.calls.length;
      state.setMessages([exitWake('exec-1', Date.now() + 60_000)]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Job report for A.'));
      const calls = state.sendLive.mock.calls.slice(base).map((c: unknown[]) => ({
        to: (c[1] as { sessionId: string }).sessionId,
        text: String(c[2]),
      }));
      expect(calls.filter((c) => c.text.includes('Job report for A.'))).toHaveLength(1);
    } finally {
      inbox?.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('R5-3d: real AgentInbox — submit throws while busy (requeued, never finished, no cancel); the wake report still arrives', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r53d-'));
    let inbox: AgentInbox | undefined;
    try {
      const state = wakeFixture(root, { trackJobStarts: true });
      state.startJob('exec-1', Date.now() - 5_000);
      const aRecord = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: aRecord.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Started.' },
      );
      let busy = false;
      let started = false;
      const host: InboxHost = {
        isBusy: () => busy,
        laneOf: () => 'chat-1',
        submit: async () => {
          started = true;
          busy = true;
          throw new Error('lost a race with a prompt the user typed');
        },
        warn: () => undefined,
        onAgentTurnStarted: (opts) =>
          state.lifecycle.onAgentTurnStarted({
            ...(opts.pendingReplyId ? { pendingReplyId: opts.pendingReplyId } : {}),
            ...(opts.targetConversationId
              ? { targetConversationId: opts.targetConversationId }
              : {}),
            ...(opts.sender ? { sender: opts.sender } : {}),
          }),
        onAgentTurnFinished: (opts, end) =>
          state.lifecycle.onAgentTurnFinished(
            {
              pendingReplyId: opts.pendingReplyId ?? '',
              targetConversationId: opts.targetConversationId ?? '',
              ...(opts.sender ? { sender: opts.sender } : {}),
            },
            end,
          ),
        onAgentTurnCancelled: (opts) =>
          state.lifecycle.onAgentTurnCancelled({
            pendingReplyId: opts.pendingReplyId ?? '',
            targetConversationId: opts.targetConversationId ?? '',
            ...(opts.sender ? { sender: opts.sender } : {}),
          }),
        onAgentRunRequeued: (opts) =>
          state.lifecycle.onAgentRunRequeued({
            ...(opts.pendingReplyId ? { pendingReplyId: opts.pendingReplyId } : {}),
            ...(opts.targetConversationId
              ? { targetConversationId: opts.targetConversationId }
              : {}),
            ...(opts.sender ? { sender: opts.sender } : {}),
          }),
      };
      inbox = new AgentInbox(host, 5);
      const second = state.pending.create(sender, 'chat-1', '/workspace');
      inbox.accept('follow-up from A', 'claude', false, {
        from: 'claude',
        sender,
        pendingReplyId: second.exchangeId,
        targetConversationId: 'chat-1',
      });
      await vi.waitFor(() => expect(started).toBe(true));
      await vi.waitFor(() => expect(inbox?.pending).toBe(1));
      busy = false;
      // The job exits and its wake turn finishes while the requeued item waits.
      state.finishJob('exec-1');
      const base = state.sendLive.mock.calls.length;
      state.setMessages([exitWake('exec-1', Date.now() + 60_000)]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Job report for A.'));
      const calls = state.sendLive.mock.calls.slice(base).map((c: unknown[]) => ({
        to: (c[1] as { sessionId: string }).sessionId,
        text: String(c[2]),
      }));
      expect(calls.filter((c) => c.text.includes('Job report for A.'))).toHaveLength(1);
    } finally {
      inbox?.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('control: the same inbox path with the message withdrawn BEFORE it started — nothing was recorded, nothing to retire, the report arrives', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r53ctrl-'));
    let inbox: AgentInbox | undefined;
    try {
      const state = wakeFixture(root, { trackJobStarts: true });
      state.startJob('exec-1', Date.now() - 5_000);
      const aRecord = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: aRecord.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Started.' },
      );
      const host: InboxHost = {
        isBusy: () => true, // busy: the message stays queued and never starts
        laneOf: () => 'chat-1',
        submit: async () => new Promise<BusTurnEnd>(() => undefined),
        warn: () => undefined,
        onAgentTurnStarted: (opts) =>
          state.lifecycle.onAgentTurnStarted({
            ...(opts.pendingReplyId ? { pendingReplyId: opts.pendingReplyId } : {}),
            ...(opts.targetConversationId
              ? { targetConversationId: opts.targetConversationId }
              : {}),
            ...(opts.sender ? { sender: opts.sender } : {}),
          }),
        onAgentTurnFinished: (opts, end) =>
          state.lifecycle.onAgentTurnFinished(
            {
              pendingReplyId: opts.pendingReplyId ?? '',
              targetConversationId: opts.targetConversationId ?? '',
              ...(opts.sender ? { sender: opts.sender } : {}),
            },
            end,
          ),
        onAgentTurnCancelled: (opts) =>
          state.lifecycle.onAgentTurnCancelled({
            pendingReplyId: opts.pendingReplyId ?? '',
            targetConversationId: opts.targetConversationId ?? '',
            ...(opts.sender ? { sender: opts.sender } : {}),
          }),
        onAgentRunRequeued: (opts) =>
          state.lifecycle.onAgentRunRequeued({
            ...(opts.pendingReplyId ? { pendingReplyId: opts.pendingReplyId } : {}),
            ...(opts.targetConversationId
              ? { targetConversationId: opts.targetConversationId }
              : {}),
            ...(opts.sender ? { sender: opts.sender } : {}),
          }),
      };
      inbox = new AgentInbox(host, 5);
      const second = state.pending.create(sender, 'chat-1', '/workspace');
      const accepted = inbox.accept('follow-up from A', 'claude', false, {
        from: 'claude',
        sender,
        pendingReplyId: second.exchangeId,
        targetConversationId: 'chat-1',
      });
      expect(accepted).toBeDefined();
      await vi.waitFor(() => expect(inbox?.pending).toBe(1));
      expect(inbox.cancel('claude', accepted!.id)).toBe(1);
      state.finishJob('exec-1');
      const base = state.sendLive.mock.calls.length;
      state.setMessages([exitWake('exec-1', Date.now() + 60_000)]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Job report for A.'));
      const calls = state.sendLive.mock.calls.slice(base).map((c: unknown[]) => ({
        to: (c[1] as { sessionId: string }).sessionId,
        text: String(c[2]),
      }));
      expect(calls.filter((c) => c.text.includes('Job report for A.'))).toHaveLength(1);
    } finally {
      inbox?.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('round 7: retire by exchange, not by sender', () => {
  /** The inbox host shape these probes need: every turn event wired to the
   *  lifecycle, including the busy-requeue hook — production spreads the
   *  lifecycle into the inbox, and a hand-built host must wire it too. */
  function inboxHostFor(state: ReturnType<typeof wakeFixture>, isBusy: () => boolean): InboxHost {
    return {
      isBusy,
      laneOf: () => 'chat-1',
      submit: async () => new Promise<BusTurnEnd>(() => undefined),
      warn: () => undefined,
      onAgentTurnStarted: (opts) =>
        state.lifecycle.onAgentTurnStarted({
          ...(opts.pendingReplyId ? { pendingReplyId: opts.pendingReplyId } : {}),
          ...(opts.targetConversationId ? { targetConversationId: opts.targetConversationId } : {}),
          ...(opts.sender ? { sender: opts.sender } : {}),
        }),
      onAgentTurnFinished: (opts, end) =>
        state.lifecycle.onAgentTurnFinished(
          {
            pendingReplyId: opts.pendingReplyId ?? '',
            targetConversationId: opts.targetConversationId ?? '',
            ...(opts.sender ? { sender: opts.sender } : {}),
          },
          end,
        ),
      onAgentTurnCancelled: (opts) =>
        state.lifecycle.onAgentTurnCancelled({
          pendingReplyId: opts.pendingReplyId ?? '',
          targetConversationId: opts.targetConversationId ?? '',
          ...(opts.sender ? { sender: opts.sender } : {}),
        }),
      onAgentRunRequeued: (opts) =>
        state.lifecycle.onAgentRunRequeued({
          ...(opts.pendingReplyId ? { pendingReplyId: opts.pendingReplyId } : {}),
          ...(opts.targetConversationId ? { targetConversationId: opts.targetConversationId } : {}),
          ...(opts.sender ? { sender: opts.sender } : {}),
        }),
    };
  }

  /** The live deliveries from `base`, mapped to recipient and text. */
  function deliveriesFrom(state: ReturnType<typeof wakeFixture>, base: number) {
    return state.sendLive.mock.calls.slice(base).map((c: unknown[]) => ({
      to: (c[1] as { sessionId: string }).sessionId,
      text: String(c[2]),
    }));
  }

  it('R6-1: A has a running follow-up turn (recorded) and a queued follow-up A then cancels; the wake turn must not double-deliver to A', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r61-'));
    let inbox: AgentInbox | undefined;
    try {
      const state = wakeFixture(root, { trackJobStarts: true });
      const now = Date.now();
      state.startJob('exec-1', now - 5_000);
      state.startJob('exec-2', now - 4_000);
      // Arm the background route for A.
      const first = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: first.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Started.' },
      );
      expect(state.getRoute()?.reason).toBe('background-job');
      // A's m1 starts (recorded in the ledger).
      const m1 = state.pending.create(sender, 'chat-1', '/workspace');
      await startTurn(state, m1.exchangeId, sender);
      // While m1 runs, A queues m2 (chat busy) then cancels it.
      const busy = true;
      inbox = new AgentInbox(
        inboxHostFor(state, () => busy),
        5,
      );
      const m2 = state.pending.create(sender, 'chat-1', '/workspace');
      const accepted = inbox.accept('queued follow-up from A', 'claude', false, {
        from: 'claude',
        sender,
        pendingReplyId: m2.exchangeId,
        targetConversationId: 'chat-1',
      });
      expect(accepted).toBeDefined();
      await vi.waitFor(() => expect(inbox?.pending).toBe(1));
      expect(inbox.cancel('claude', accepted!.id)).toBe(1);
      // exec-1 exits during m1's turn: the exit tell is drained mid-turn.
      state.finishJob('exec-1');
      const t = now + 60_000;
      state.setMessages([
        { role: 'user', content: 'follow-up from A', createdAt: t, agentSender: sender },
        exitWake('exec-1', t + 1_000, true),
      ]);
      const base = state.sendLive.mock.calls.length;
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: m1.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Both answers in one: report.' },
      );
      await state.lifecycle.onConversationTurnFinished(
        'chat-1',
        completed('Both answers in one: report.'),
      );
      const calls = deliveriesFrom(state, base);
      // Rule 2: the route must not send a second copy — the normal path already answered A.
      expect(calls.filter((c) => c.to === sender.sessionId)).toHaveLength(1);
    } finally {
      inbox?.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('R6-1b: production order (conversation settle before inbox onAgentTurnFinished) — A cancels its queued follow-up while its own turn runs; the route must not deliver the answer twice', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r61b-'));
    let inbox: AgentInbox | undefined;
    try {
      const state = wakeFixture(root, { trackJobStarts: true });
      const now = Date.now();
      state.startJob('exec-1', now - 5_000);
      state.startJob('exec-2', now - 4_000);
      const first = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: first.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Started.' },
      );
      expect(state.getRoute()?.reason).toBe('background-job');
      const m1 = state.pending.create(sender, 'chat-1', '/workspace');
      await startTurn(state, m1.exchangeId, sender);
      const busy = true;
      inbox = new AgentInbox(
        inboxHostFor(state, () => busy),
        5,
      );
      const m2 = state.pending.create(sender, 'chat-1', '/workspace');
      const accepted = inbox.accept('queued follow-up from A', 'claude', false, {
        from: 'claude',
        sender,
        pendingReplyId: m2.exchangeId,
        targetConversationId: 'chat-1',
      });
      expect(accepted).toBeDefined();
      await vi.waitFor(() => expect(inbox?.pending).toBe(1));
      expect(inbox.cancel('claude', accepted!.id)).toBe(1);
      state.finishJob('exec-1');
      const t = now + 60_000;
      state.setMessages([
        { role: 'user', content: 'follow-up from A', createdAt: t, agentSender: sender },
        exitWake('exec-1', t + 1_000, true),
      ]);
      const base = state.sendLive.mock.calls.length;
      // Production order: the send chain's settle notification runs inside the
      // outcome, before submitBusMessage resolves to the inbox.
      await state.lifecycle.onConversationTurnFinished(
        'chat-1',
        completed('Both answers in one: report.'),
      );
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: m1.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Both answers in one: report.' },
      );
      const calls = deliveriesFrom(state, base);
      expect(calls.filter((c) => c.to === sender.sessionId)).toHaveLength(1);
    } finally {
      inbox?.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('R6-4: submit throws while busy (requeued), wake turn finishes before the retry, report reaches A once', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r64-'));
    let inbox: AgentInbox | undefined;
    try {
      const state = wakeFixture(root, { trackJobStarts: true });
      const now = Date.now();
      state.startJob('exec-1', now - 5_000);
      const aRecord = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: aRecord.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Started.' },
      );
      let busy = false;
      let started = false;
      let attempts = 0;
      const ends: ((v: BusTurnEnd) => void)[] = [];
      const host = inboxHostFor(state, () => busy);
      host.submit = async () => {
        attempts++;
        if (attempts === 1) {
          started = true;
          busy = true;
          throw new Error('lost a race with a prompt the user typed');
        }
        return new Promise<BusTurnEnd>((resolve) => ends.push(resolve));
      };
      inbox = new AgentInbox(host, 5);
      const second = state.pending.create(sender, 'chat-1', '/workspace');
      inbox.accept('follow-up from A', 'claude', false, {
        from: 'claude',
        sender,
        pendingReplyId: second.exchangeId,
        targetConversationId: 'chat-1',
      });
      await vi.waitFor(() => expect(started).toBe(true));
      await vi.waitFor(() => expect(inbox?.pending).toBe(1));
      // Wake turn finishes BEFORE the requeued item runs again: the retire on
      // the requeue must have cleared the record so the wake report arrives.
      state.finishJob('exec-1');
      const base = state.sendLive.mock.calls.length;
      state.setMessages([exitWake('exec-1', now + 60_000)]);
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Job report for A.'));
      const calls = deliveriesFrom(state, base);
      expect(calls.filter((c) => c.text.includes('Job report for A.'))).toHaveLength(1);
      busy = false;
      for (const r of ends) r({ kind: 'completed', finalText: 'late' });
    } finally {
      inbox?.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('R6-4b: hook-wired requeue while busy, requeued item then runs and settles itself (no wake in between)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r64b-'));
    let inbox: AgentInbox | undefined;
    try {
      const state = wakeFixture(root, { trackJobStarts: true });
      const now = Date.now();
      state.startJob('exec-1', now - 5_000);
      state.startJob('exec-2', now - 4_000);
      const aRecord = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: aRecord.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Started.' },
      );
      let busy = false;
      let attempts = 0;
      const ends: ((v: BusTurnEnd) => void)[] = [];
      const host = inboxHostFor(state, () => busy);
      host.submit = async () => {
        attempts++;
        if (attempts === 1) {
          busy = true;
          throw new Error('lost a race with a prompt the user typed');
        }
        return new Promise<BusTurnEnd>((resolve) => ends.push(resolve));
      };
      inbox = new AgentInbox(host, 5);
      const second = state.pending.create(sender, 'chat-1', '/workspace');
      inbox.accept('follow-up from A', 'claude', false, {
        from: 'claude',
        sender,
        pendingReplyId: second.exchangeId,
        targetConversationId: 'chat-1',
      });
      await vi.waitFor(() => expect(attempts).toBe(1));
      await vi.waitFor(() => expect(inbox?.pending).toBe(1));
      // Retry runs while the route is still armed: its start re-records.
      busy = false;
      await vi.waitFor(() => expect(attempts).toBe(2));
      state.finishJob('exec-1');
      const t = now + 60_000;
      state.setMessages([
        { role: 'user', content: 'follow-up from A', createdAt: t, agentSender: sender },
        exitWake('exec-1', t + 1_000, true),
      ]);
      // The retried turn settles itself through the inbox's finished hook.
      ends[0]!({ kind: 'completed', finalText: 'Retried answer.' });
      await vi.waitFor(() => expect(state.sendLive.mock.calls.length).toBeGreaterThanOrEqual(2));
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Retried answer.'));
      const calls = deliveriesFrom(state, 0);
      // The retried turn's own reply and no second recovery copy to A.
      const toA = calls.filter((c) => c.to === sender.sessionId);
      expect(toA.filter((c) => c.text.includes('Retried answer.'))).toHaveLength(1);
    } finally {
      inbox?.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('R6-5: A failed bus turn while companion B has a recorded start does not open the route to a second copy for B', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r65-'));
    try {
      const state = wakeFixture(root, { trackJobStarts: true });
      const now = Date.now();
      state.startJob('exec-1', now - 5_000);
      // Route armed for companion B.
      const bRecord0 = state.pending.create(otherAgent, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: bRecord0.exchangeId, targetConversationId: 'chat-1', sender: otherAgent },
        { kind: 'completed', finalText: 'Started.' },
      );
      expect(state.getRoute()?.sender.sessionId).toBe(otherAgent.sessionId);
      // A starts, B's message is claimed mid-turn (recorded).
      const aRecord = state.pending.create(sender, 'chat-1', '/workspace');
      const bClaim = state.pending.create(otherAgent, 'chat-1', '/workspace');
      await startTurn(state, aRecord.exchangeId, sender);
      await startTurn(state, bClaim.exchangeId, otherAgent);
      // A's turn fails (inbox onAgentTurnFinished failed): clears the chat set.
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: aRecord.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'failed', error: 'provider died' },
      );
      // The claimed B reply is settled through the batch (records B again), then
      // the conversation settles failed; job exited mid-turn so rule 1 qualifies.
      state.finishJob('exec-1');
      const t = now + 60_000;
      state.setMessages([
        { role: 'user', content: 'A msg', createdAt: t, agentSender: sender },
        exitWake('exec-1', t + 500, true),
      ]);
      const base = state.sendLive.mock.calls.length;
      await state.lifecycle.onAgentTurnsFinished(
        [{ pendingReplyId: bClaim.exchangeId, targetConversationId: 'chat-1', sender: otherAgent }],
        { kind: 'failed', error: 'provider died' },
      );
      await state.lifecycle.onConversationTurnFinished('chat-1', {
        kind: 'failed',
        error: 'provider died',
      });
      const calls = deliveriesFrom(state, base);
      // B should have got the batch answer once, and not a second recovery copy.
      expect(calls.filter((c) => c.to === otherAgent.sessionId)).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('R6-6: B running (recorded), A queued+cancelled, B finishes with exit tell: B gets own reply, A gets job report, no extra', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r66-'));
    let inbox: AgentInbox | undefined;
    try {
      const state = wakeFixture(root, { trackJobStarts: true });
      const now = Date.now();
      state.startJob('exec-1', now - 5_000);
      state.startJob('exec-2', now - 4_000);
      const aRecord0 = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: aRecord0.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Started.' },
      );
      const bTurn = state.pending.create(otherAgent, 'chat-1', '/workspace');
      await startTurn(state, bTurn.exchangeId, otherAgent);
      const busy = true;
      inbox = new AgentInbox(
        inboxHostFor(state, () => busy),
        5,
      );
      const aQueued = state.pending.create(sender, 'chat-1', '/workspace');
      const accepted = inbox.accept('queued from A', 'claude', false, {
        from: 'claude',
        sender,
        pendingReplyId: aQueued.exchangeId,
        targetConversationId: 'chat-1',
      });
      await vi.waitFor(() => expect(inbox?.pending).toBe(1));
      expect(inbox.cancel('claude', accepted!.id)).toBe(1);
      state.finishJob('exec-1');
      const t = now + 60_000;
      state.setMessages([
        { role: 'user', content: 'B msg', createdAt: t, agentSender: otherAgent },
        exitWake('exec-1', t + 1000, true),
      ]);
      const base = state.sendLive.mock.calls.length;
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: bTurn.exchangeId, targetConversationId: 'chat-1', sender: otherAgent },
        { kind: 'completed', finalText: 'Report for A via route.' },
      );
      await state.lifecycle.onConversationTurnFinished(
        'chat-1',
        completed('Report for A via route.'),
      );
      const calls = deliveriesFrom(state, base);
      expect(calls.filter((c) => c.to === otherAgent.sessionId)).toHaveLength(1);
      expect(calls.filter((c) => c.to === sender.sessionId)).toHaveLength(1);
    } finally {
      inbox?.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('R6-7: one sender with two recorded exchanges — the settle still counts the sender answered; the round-7 read scans every row of the chat (guard)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-routing-r67-'));
    try {
      const state = wakeFixture(root, { trackJobStarts: true });
      const now = Date.now();
      state.startJob('exec-1', now - 5_000);
      // Arm the route for A.
      const first = state.pending.create(sender, 'chat-1', '/workspace');
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: first.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Started.' },
      );
      expect(state.getRoute()?.reason).toBe('background-job');
      // Two exchanges of the same sender are recorded in this turn: the old
      // sender-keyed ledger collapsed them into one entry; the round-7 ledger
      // holds one row per exchange, and the rule-2 read must still find the
      // sender among them.
      const m1 = state.pending.create(sender, 'chat-1', '/workspace');
      const m2 = state.pending.create(sender, 'chat-1', '/workspace');
      await startTurn(state, m1.exchangeId, sender);
      await startTurn(state, m2.exchangeId, sender);
      state.finishJob('exec-1');
      const t = now + 60_000;
      state.setMessages([
        { role: 'user', content: 'follow-up from A', createdAt: t, agentSender: sender },
        exitWake('exec-1', t + 1_000, true),
      ]);
      const base = state.sendLive.mock.calls.length;
      await state.lifecycle.onAgentTurnFinished(
        { pendingReplyId: m1.exchangeId, targetConversationId: 'chat-1', sender },
        { kind: 'completed', finalText: 'Answer for A.' },
      );
      await state.lifecycle.onConversationTurnFinished('chat-1', completed('Answer for A.'));
      const calls = deliveriesFrom(state, base);
      // Rule 2: the route must not deliver a second copy — the normal path answered A.
      expect(calls.filter((c) => c.to === sender.sessionId)).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
