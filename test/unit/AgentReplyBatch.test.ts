import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BusPaths } from '../../src/agentMesh/bus/agentBus';
import { deriveLatestState } from '../../src/agentMesh/state/deliveryState';
import { EXCHANGES_LOG_NAME, readEvents } from '../../src/agentMesh/state/exchangeLog';
import {
  acknowledgeVerdict,
  readVerdictArtifact,
  waitingVerdictsForSession,
} from '../../src/agentMesh/state/verdictArtifact';
import {
  makeAgentReplyLifecycle,
  recordAcceptedInboundReply,
} from '../../src/agentMesh/links/agentReplyLifecycle';
import {
  PENDING_AGENT_REPLY_TTL_MS,
  PendingAgentReplies,
  type PendingAgentReply,
} from '../../src/agentMesh/links/pendingAgentReplies';
import { ReplyCohorts } from '../../src/agentMesh/links/replyCohorts';
import type { AgentLink, AgentSenderMetadata } from '../../src/agentMesh/links/chatAgentLinks';
import type { AskAgentRuntime } from '../../src/agentMesh/links/askAgentService';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';
import { mapExchangeState } from '../../src/backend/agentExchangeRoute';

const WORKSPACE = '/workspace';
const CHAT = 'chat-1';
const CHAT_B = 'chat-2';

const sender: AgentSenderMetadata = {
  kind: 'claude',
  sessionId: '00000000-0000-4000-8000-000000000101',
  title: 'Claude review',
};
const otherSender: AgentSenderMetadata = {
  kind: 'claude',
  sessionId: '00000000-0000-4000-8000-000000000202',
  title: 'Claude lane B',
};

const temporaryRoots: string[] = [];
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempRoot(name: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `forge-reply-batch-${name}-`));
  temporaryRoots.push(root);
  return root;
}

function verdictPaths(root: string): BusPaths {
  return { root, inbox: '', outbox: '', endpoint: '', script: '' };
}

function linkFor(sessionId: string): AgentLink {
  return {
    kind: 'claude',
    sessionId,
    cwd: WORKSPACE,
    title: 'Linked session',
    linkedAt: 1,
    lastUsedAt: 1,
    origin: 'first-inbound',
  };
}

interface FixtureOptions {
  /** Whether the linked session answers live. */
  live?: boolean;
  /** Replace the live transport, e.g. to read verdicts from inside the send. */
  sendLive?: ReturnType<typeof vi.fn<AskAgentRuntime['sendLive']>>;
  /** Which session a chat's link names, per chat. */
  sessionsForChat?: Record<string, string>;
  isOwnerAlive?: (pid: number) => boolean;
  /** The pending-reply store's clock: expiry is measured against it. */
  now?: () => number;
  activityError?: boolean;
}

function fixture(root: string, options: FixtureOptions = {}) {
  const pending = new PendingAgentReplies(root, options.now ?? (() => 10_000), 90_001);
  const notices: string[] = [];
  const warnings: string[] = [];
  const activity: string[] = [];
  const sessions = options.sessionsForChat ?? {
    [CHAT]: sender.sessionId,
    [CHAT_B]: otherSender.sessionId,
  };
  const sendLive =
    options.sendLive ??
    vi.fn<AskAgentRuntime['sendLive']>(async () => ({ status: 'completed', finalText: '' }));
  const runtime = {
    isLive: vi.fn(async () => options.live ?? true),
    sendLive,
  } as unknown as AskAgentRuntime;
  const facade = {
    status: () => ({
      conversations: [
        { id: CHAT, title: 'Review chat' },
        { id: CHAT_B, title: 'Second chat' },
      ],
    }),
    getAgentLink: (conversationId: string) =>
      sessions[conversationId] === undefined ? undefined : linkFor(sessions[conversationId]),
    showConversationNotice: (_id: string, notice: string) => notices.push(notice),
    restoreConversation: vi.fn(async () => ({ id: CHAT, title: 'Review chat' })),
    getConversation: () => ({ id: CHAT, messages: [] }),
    setRecoveryReplyRoute: vi.fn(),
    emitHostActivity: (event: { text: string }) => {
      if (options.activityError) throw new Error('activity unavailable');
      activity.push(event.text);
    },
  } as unknown as ForgeHostFacade;
  const lifecycle = makeAgentReplyLifecycle({
    root,
    workspaceRoot: WORKSPACE,
    pending,
    runtime,
    getFacade: () => facade,
    ...(options.isOwnerAlive ? { isOwnerAlive: options.isOwnerAlive } : {}),
    showWarning: (message: string) => warnings.push(message),
  });
  return { pending, lifecycle, notices, warnings, activity, sendLive, runtime };
}

/** Claim N messages from one sender, each with the `accepted` row its verdict
 *  read is authorized against. */
async function accept(
  root: string,
  pending: PendingAgentReplies,
  count: number,
  senderMetadata: AgentSenderMetadata = sender,
  conversationId = CHAT,
  collect = false,
): Promise<PendingAgentReply[]> {
  const records: PendingAgentReply[] = [];
  for (let index = 0; index < count; index += 1) {
    const record = pending.create(senderMetadata, conversationId, WORKSPACE, collect);
    await recordAcceptedInboundReply(root, record);
    records.push(record);
  }
  return records;
}

function turnsFor(records: readonly PendingAgentReply[]) {
  return records.map((record) => ({
    pendingReplyId: record.exchangeId,
    targetConversationId: record.conversationId,
    sender: record.sender,
  }));
}

function cohortFiles(root: string): string[] {
  try {
    return fs.readdirSync(path.join(root, 'reply-cohorts'));
  } catch {
    return [];
  }
}

function eventsFor(root: string, exchangeId: string) {
  return readEvents(path.join(root, EXCHANGES_LOG_NAME)).filter(
    (event) => event.exchangeId === exchangeId,
  );
}

function transportEvents(root: string) {
  return readEvents(path.join(root, EXCHANGES_LOG_NAME)).filter((event) =>
    event.eventId.startsWith('transport-verdict-'),
  );
}

const completed = { kind: 'completed' as const, finalText: 'Shared answer for all of them.' };

describe('batch settlement of claimed inbound replies', () => {
  it.each([
    { kind: 'completed' as const, finalText: 'Batch answer', report: 'completed' },
    { kind: 'failed' as const, error: 'model failed', report: 'failed' },
    { kind: 'cancelled' as const, error: 'user stopped', report: 'failed' },
  ])('reports collected $kind settlements accurately', async ({ kind, report, ...end }) => {
    const root = tempRoot(`collected-${kind}`);
    const state = fixture(root);
    const records = await accept(root, state.pending, 2, sender, CHAT, true);
    await state.lifecycle.onAgentTurnsFinished(turnsFor(records), { kind, ...end });
    for (const record of records) {
      const verdict = eventsFor(root, record.exchangeId).find((event) =>
        event.eventId.startsWith('transport-verdict-'),
      );
      expect(verdict?.detail).toContain('retained for read-verdict');
      expect(mapExchangeState(verdict?.state, true, verdict?.detail)).toBe(report);
    }
    expect(state.sendLive).not.toHaveBeenCalled();
  });

  it('keeps the original batch on pending inventory failure without legacy sends', async () => {
    const root = tempRoot('inventory-retry');
    const state = fixture(root);
    const records = await accept(root, state.pending, 2);
    vi.spyOn(state.pending, 'list').mockImplementationOnce(() => {
      throw new Error('inventory unavailable');
    });
    await expect(
      state.lifecycle.onAgentTurnsFinished(turnsFor(records), completed),
    ).rejects.toThrow('inventory unavailable');
    expect(state.sendLive).not.toHaveBeenCalled();
    expect(state.pending.list()).toHaveLength(2);
    await state.lifecycle.onAgentTurnsFinished(turnsFor(records), completed);
    expect(state.sendLive).toHaveBeenCalledTimes(1);
  });
  it('keeps seventeen replies intact on create failure and retries their original answer once', async () => {
    const root = tempRoot('create-retry');
    const state = fixture(root);
    const records = await accept(root, state.pending, 17);
    const directory = path.join(root, 'reply-cohorts');
    fs.writeFileSync(directory, 'blocked');
    await expect(
      state.lifecycle.onAgentTurnsFinished(turnsFor(records), completed),
    ).rejects.toThrow();
    expect(state.sendLive).not.toHaveBeenCalled();
    expect(state.pending.list()).toHaveLength(17);
    expect(
      readEvents(path.join(root, EXCHANGES_LOG_NAME)).filter((e) => e.type === 'verdict'),
    ).toEqual([]);
    fs.unlinkSync(directory);
    await state.lifecycle.onAgentTurnsFinished(turnsFor(records), completed);
    expect(state.sendLive).toHaveBeenCalledTimes(1);
    expect(String(state.sendLive.mock.calls[0]?.[2])).toContain('settled 17 exchanges');
    for (const record of records)
      expect(
        readVerdictArtifact(verdictPaths(root), record.exchangeId, 'claude', sender.sessionId),
      ).toBe('Shared answer for all of them.\n');
  });

  it('settles the groups behind one whose snapshot was refused, and still rejects', async () => {
    const root = tempRoot('group-isolation');
    const state = fixture(root);
    const refused = await accept(root, state.pending, 2, sender, CHAT);
    const settled = await accept(root, state.pending, 2, otherSender, CHAT_B);
    // One group's durable snapshot is refused. The group behind it is its own
    // settlement, so it has to land anyway; the batch still rejects so the
    // caller re-queues the turn.
    const original = ReplyCohorts.prototype.create;
    const create = vi.spyOn(ReplyCohorts.prototype, 'create').mockImplementation(function (
      this: ReplyCohorts,
      input,
    ) {
      if (input.members[0]?.conversationId === CHAT) throw new Error('snapshot refused');
      return original.call(this, input);
    });
    let failure = '';
    try {
      failure = await state.lifecycle
        .onAgentTurnsFinished([...turnsFor(refused), ...turnsFor(settled)], completed)
        .then(
          () => '',
          (error: unknown) => String(error),
        );
    } finally {
      create.mockRestore();
    }
    expect(failure).toContain('could not settle every reply group');
    for (const record of refused) expect(failure).toContain(record.exchangeId);
    // The group behind the failure landed: one cohort, one send, both answers.
    expect(state.sendLive).toHaveBeenCalledTimes(1);
    expect(cohortFiles(root)).toEqual([]);
    for (const record of settled)
      expect(
        readVerdictArtifact(verdictPaths(root), record.exchangeId, 'claude', otherSender.sessionId),
      ).toBe('Shared answer for all of them.\n');
    // The refused group is still pending, and the retry finishes it alone.
    expect(state.pending.list()).toHaveLength(2);
    await state.lifecycle.onAgentTurnsFinished(turnsFor(refused), completed);
    expect(state.sendLive).toHaveBeenCalledTimes(2);
    expect(state.pending.list()).toEqual([]);
  });

  it('records transport success when activity presentation throws', async () => {
    const root = tempRoot('activity-throws');
    const state = fixture(root, { activityError: true });
    const records = await accept(root, state.pending, 2);
    await state.lifecycle.onAgentTurnsFinished(turnsFor(records), completed);
    expect(state.sendLive).toHaveBeenCalledTimes(1);
    expect(state.warnings.join('\n')).toContain('activity presentation failed');
    expect(waitingVerdictsForSession(root, sender.sessionId)).toEqual([]);
    expect(
      transportEvents(root).every((e) => e.detail?.includes('delivered to the live sender')),
    ).toBe(true);
  });

  it('claims a dead owner once across concurrent lifecycle instances', async () => {
    const root = tempRoot('concurrent-recovery');
    const initial = fixture(root);
    const records = await accept(root, initial.pending, 2);
    new ReplyCohorts(root, () => 10_000, 90_001).create({
      members: records,
      chatTitle: 'Review chat',
      end: completed,
    });
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sendLive = vi.fn(async () => {
      started();
      await blocked;
      return { status: 'completed' as const, finalText: '' };
    });
    const first = fixture(root, { isOwnerAlive: () => false, sendLive });
    const second = fixture(root, { isOwnerAlive: () => false, sendLive });
    const running = first.lifecycle.recover();
    await entered;
    await second.lifecycle.recover();
    expect(sendLive).toHaveBeenCalledTimes(1);
    expect(new ReplyCohorts(root).list()[0].ownerPid).toBe(process.pid);
    release();
    await running;
    expect(cohortFiles(root)).toEqual([]);
    expect(first.warnings).toEqual([]);
    expect(second.warnings).toEqual([]);
  });
  it('settles seventeen exchanges with one payload that lists every id and the answer once', async () => {
    const root = tempRoot('seventeen');
    const state = fixture(root);
    // Distinct arrival times, so the payload order is the order the messages
    // arrived in rather than a tie-break.
    let arrival = 10_000;
    const pending = new PendingAgentReplies(root, () => (arrival += 1), 90_001);
    const records = await accept(root, pending, 17);
    const ids = records.map((record) => record.exchangeId);

    await state.lifecycle.onAgentTurnsFinished(turnsFor(records), completed);

    expect(state.sendLive).toHaveBeenCalledTimes(1);
    expect(state.sendLive.mock.calls[0]?.[2]).toBe(
      `Forge (chat "Review chat") settled 17 exchanges (completed):\n${ids.join('\n')}\n\nShared answer for all of them.`,
    );
    for (const record of records)
      expect(
        readVerdictArtifact(verdictPaths(root), record.exchangeId, 'claude', sender.sessionId),
      ).toBe('Shared answer for all of them.\n');
    expect(state.pending.list()).toEqual([]);
    expect(cohortFiles(root)).toEqual([]);
    for (const record of records) {
      expect(deriveLatestState(eventsFor(root, record.exchangeId))).toBe('completed');
      expect(eventsFor(root, record.exchangeId).at(-1)?.detail).toBe(
        'reply delivered to the live sender session',
      );
    }
  });

  it('makes every member readable from inside the live send itself', async () => {
    const root = tempRoot('read-inside-send');
    const reads: string[] = [];
    const state = fixture(root, {
      sendLive: vi.fn<AskAgentRuntime['sendLive']>(async (_kind, _link, text) => {
        for (const line of text.split('\n').slice(1, -2))
          reads.push(readVerdictArtifact(verdictPaths(root), line, 'claude', sender.sessionId));
        return { status: 'completed' as const, finalText: '' };
      }),
    });
    const records = await accept(root, state.pending, 3);

    await state.lifecycle.onAgentTurnsFinished(turnsFor(records), completed);

    expect(state.sendLive).toHaveBeenCalledTimes(1);
    expect(reads).toEqual([
      'Shared answer for all of them.\n',
      'Shared answer for all of them.\n',
      'Shared answer for all of them.\n',
    ]);
  });

  it('does not announce a delivered answer as one the session never saw', async () => {
    const root = tempRoot('delivered-not-waiting');
    const state = fixture(root);
    const records = await accept(root, state.pending, 2);

    await state.lifecycle.onAgentTurnsFinished(turnsFor(records), completed);

    // The artifacts are still on disk — a successful send does not consume them
    // — so only the newest verdict row can decide whether the sender still owes
    // a read, and that row says delivered.
    expect(waitingVerdictsForSession(root, sender.sessionId)).toEqual([]);
  });

  it('keeps a group of one on the single-exchange contract', async () => {
    const root = tempRoot('single');
    const state = fixture(root);
    const records = await accept(root, state.pending, 1);

    await state.lifecycle.onAgentTurnsFinished(turnsFor(records), completed);

    expect(state.sendLive).toHaveBeenCalledTimes(1);
    expect(state.sendLive.mock.calls[0]?.[2]).toBe(
      'Forge (chat "Review chat") replied:\n\nShared answer for all of them.',
    );
    expect(cohortFiles(root)).toEqual([]);
    expect(state.pending.list()).toEqual([]);
  });

  it('never merges another sender session, and delivers each group to its own sender', async () => {
    const root = tempRoot('sender-isolation');
    const state = fixture(root, { sessionsForChat: { [CHAT]: sender.sessionId } });
    const mine = await accept(root, state.pending, 2);
    const theirs = await accept(root, state.pending, 2, otherSender);

    await state.lifecycle.onAgentTurnsFinished(turnsFor([...mine, ...theirs]), completed);

    // Two groups, two sends. The chat's link names one session, but plan A6
    // delivers each group to the sender its records name — through a link built
    // from the record — so the group whose session the link does not name is no
    // longer retained; only merging the two groups into one send would lie.
    expect(state.sendLive).toHaveBeenCalledTimes(2);
    const byLink = state.sendLive.mock.calls.find(
      (call) => call[1]?.sessionId === sender.sessionId,
    );
    const byRecord = state.sendLive.mock.calls.find(
      (call) => call[1]?.sessionId === otherSender.sessionId,
    );
    expect(byLink).toBeDefined();
    expect(byRecord).toBeDefined();
    for (const record of mine) expect(String(byLink?.[2])).toContain(record.exchangeId);
    for (const record of theirs) expect(String(byLink?.[2])).not.toContain(record.exchangeId);
    for (const record of theirs) expect(String(byRecord?.[2])).toContain(record.exchangeId);
    // The link the second group went through is built from its own record: the
    // workspace as cwd and the sender's admission title, not the chat's link.
    expect(byRecord?.[1]).toMatchObject({
      cwd: WORKSPACE,
      title: otherSender.title,
      origin: 'first-inbound',
    });
    for (const record of theirs)
      expect(eventsFor(root, record.exchangeId).at(-1)?.detail).not.toContain(
        'retained for read-verdict',
      );
    for (const record of [...mine, ...theirs])
      expect(
        readVerdictArtifact(
          verdictPaths(root),
          record.exchangeId,
          'claude',
          record.sender.sessionId,
        ),
      ).toBe('Shared answer for all of them.\n');
  });

  it('never merges another chat, and lists only its own ids in each payload', async () => {
    const root = tempRoot('chat-isolation');
    const state = fixture(root);
    const first = await accept(root, state.pending, 2, sender, CHAT);
    const second = await accept(root, state.pending, 2, otherSender, CHAT_B);

    await state.lifecycle.onAgentTurnsFinished(turnsFor([...first, ...second]), completed);

    expect(state.sendLive).toHaveBeenCalledTimes(2);
    const payloads = state.sendLive.mock.calls.map((call) => String(call[2]));
    const otherChatPayload = payloads.find((text) => text.includes('Second chat')) ?? '';
    expect(otherChatPayload).toContain('settled 2 exchanges');
    for (const record of second) expect(otherChatPayload).toContain(record.exchangeId);
    for (const record of first) expect(otherChatPayload).not.toContain(record.exchangeId);
  });

  it('gives two settlements of the same answer two cohorts', async () => {
    const root = tempRoot('same-answer');
    const state = fixture(root);
    const first = await accept(root, state.pending, 2);
    const second = await accept(root, state.pending, 2);

    await state.lifecycle.onAgentTurnsFinished(turnsFor(first), completed);
    await state.lifecycle.onAgentTurnsFinished(turnsFor(second), completed);

    expect(state.sendLive).toHaveBeenCalledTimes(2);
    const rows = transportEvents(root);
    expect(rows).toHaveLength(4);
    const cohortIds = new Set(rows.map((event) => event.eventId.split('-')[2]));
    expect(cohortIds.size).toBe(2);
  });

  it('records a stopped group as cancelled and a failed group as failed, with the truth in the detail', async () => {
    const root = tempRoot('kinds');
    const state = fixture(root, { live: false });
    const stopped = await accept(root, state.pending, 2);
    const failed = await accept(root, state.pending, 2, otherSender, CHAT_B);

    await state.lifecycle.onAgentTurnsFinished(turnsFor(stopped), { kind: 'cancelled' });
    await state.lifecycle.onAgentTurnsFinished(turnsFor(failed), {
      kind: 'failed',
      error: 'provider failed',
    });

    for (const record of stopped) {
      expect(deriveLatestState(eventsFor(root, record.exchangeId))).toBe('cancelled');
      expect(eventsFor(root, record.exchangeId).at(-1)?.detail).toBe(
        'turn cancelled before answering; retained for read-verdict',
      );
      expect(
        readVerdictArtifact(verdictPaths(root), record.exchangeId, 'claude', sender.sessionId),
      ).toBe('Forge cancelled: no final answer\n');
    }
    for (const record of failed) {
      expect(deriveLatestState(eventsFor(root, record.exchangeId))).toBe('completed');
      expect(eventsFor(root, record.exchangeId).at(-1)?.detail).toBe(
        'turn failed (provider failed); retained for read-verdict',
      );
    }
    expect(state.notices).toContain(
      'Forge reply was not seen live; it is available with forge.sh read-verdict.',
    );
  });

  it('retains every answer when the live send fails, and lists them as waiting', async () => {
    const root = tempRoot('send-fails');
    const state = fixture(root, {
      sendLive: vi.fn<AskAgentRuntime['sendLive']>(async () => ({
        status: 'failed' as const,
        finalText: '',
        error: 'the session refused',
      })),
    });
    const records = await accept(root, state.pending, 2);

    await state.lifecycle.onAgentTurnsFinished(turnsFor(records), completed);

    expect(state.sendLive).toHaveBeenCalledTimes(1);
    expect(state.notices).toContain('✗ the session refused');
    expect(state.notices).toContain(
      'Forge reply was not seen live; it is available with forge.sh read-verdict.',
    );
    expect(state.activity.join('\n')).toContain(
      '2 answers are available with forge.sh read-verdict',
    );
    for (const record of records)
      expect(eventsFor(root, record.exchangeId).at(-1)?.detail).toContain(
        'retained for read-verdict',
      );
    expect(
      waitingVerdictsForSession(root, sender.sessionId)
        .map((item) => item.exchangeId)
        .sort(),
    ).toEqual(records.map((record) => record.exchangeId).sort());
    // Retained is not stranded: the answers are readable and the state is settled.
    expect(state.pending.list()).toEqual([]);
    expect(cohortFiles(root)).toEqual([]);
  });

  it('writes the cohort snapshot before it touches a member', async () => {
    const root = tempRoot('snapshot-first');
    const real = new PendingAgentReplies(root, () => 10_000, 90_001);
    const records = await accept(root, real, 2);
    const seenAtFirstMemberWrite: string[][] = [];
    const orderTracking = {
      list: () => real.list(),
      expired: (record: { createdAt: number }) => real.expired(record),
      remove: (exchangeId: string) => real.remove(exchangeId),
      markFinished: (exchangeId: string, outcome: PendingAgentReply['outcome']) => {
        seenAtFirstMemberWrite.push(cohortFiles(root));
        return real.markFinished(exchangeId, outcome);
      },
    } as unknown as PendingAgentReplies;
    const state = fixture(root);
    const lifecycle = makeAgentReplyLifecycle({
      root,
      workspaceRoot: WORKSPACE,
      pending: orderTracking,
      runtime: state.runtime,
      getFacade: () =>
        ({
          status: () => ({ conversations: [{ id: CHAT, title: 'Review chat' }] }),
          getAgentLink: () => linkFor(sender.sessionId),
          showConversationNotice: vi.fn(),
          emitHostActivity: vi.fn(),
        }) as unknown as ForgeHostFacade,
      showWarning: vi.fn(),
    });

    await lifecycle.onAgentTurnsFinished(turnsFor(records), completed);

    expect(seenAtFirstMemberWrite[0]).toHaveLength(1);
    expect(seenAtFirstMemberWrite[0]?.[0]).toMatch(/\.json$/u);
    expect(cohortFiles(root)).toEqual([]);
  });

  it('finishes a cohort that lost its window right after the snapshot', async () => {
    const root = tempRoot('crash-after-snapshot');
    const pending = new PendingAgentReplies(root, () => 10_000, 90_001);
    const records = await accept(root, pending, 3);
    // The disk a crash leaves: the snapshot, and nothing else done.
    new ReplyCohorts(root, () => 10_000, 90_001).create({
      members: records,
      chatTitle: 'Review chat',
      end: completed,
    });
    const state = fixture(root, { isOwnerAlive: () => false });

    await state.lifecycle.recover();

    expect(state.sendLive).toHaveBeenCalledTimes(1);
    expect(String(state.sendLive.mock.calls[0]?.[2])).toContain('settled 3 exchanges (completed)');
    for (const record of records)
      expect(
        readVerdictArtifact(verdictPaths(root), record.exchangeId, 'claude', sender.sessionId),
      ).toBe('Shared answer for all of them.\n');
    expect(pending.list()).toEqual([]);
    expect(cohortFiles(root)).toEqual([]);
    expect(state.warnings).toEqual([]);
  });

  // ~4.7 s standalone on this machine, so the 5 s default is not enough headroom.
  it('keeps a cohort whose member artifact could not be persisted, sends nothing, and finishes it later', async () => {
    const root = tempRoot('artifact-fails');
    const state = fixture(root);
    // Distinct arrival times, so member two is really the second member the
    // settlement expands and member one is the one that gets through.
    let arrival = 10_000;
    const pending = new PendingAgentReplies(root, () => (arrival += 1), 90_001);
    const records = await accept(root, pending, 2);
    // A directory where member two's answer file is about to be written: the
    // atomic move never lands, so the member is not readable and nothing may be
    // delivered.
    const blocked = path.join(root, 'outbox', `${records[1].exchangeId}-reply.md.tmp`);
    fs.mkdirSync(path.join(root, 'outbox'), { recursive: true });
    fs.mkdirSync(blocked);

    await state.lifecycle.onAgentTurnsFinished(turnsFor(records), completed);

    expect(state.sendLive).not.toHaveBeenCalled();
    expect(state.warnings.join('\n')).toContain('could not finish the reply cohort');
    expect(cohortFiles(root)).toHaveLength(1);
    expect(state.pending.list()).toHaveLength(2);
    // Member one did get its answer; a replay must not lose it.
    expect(
      readVerdictArtifact(verdictPaths(root), records[0].exchangeId, 'claude', sender.sessionId),
    ).toBe('Shared answer for all of them.\n');

    fs.rmSync(blocked, { recursive: true, force: true });
    const recovered = fixture(root, { isOwnerAlive: () => false });
    await recovered.lifecycle.recover();

    expect(recovered.sendLive).toHaveBeenCalledTimes(1);
    expect(recovered.warnings).toEqual([]);
    expect(state.pending.list()).toEqual([]);
    expect(cohortFiles(root)).toEqual([]);
    for (const record of records)
      expect(
        readVerdictArtifact(verdictPaths(root), record.exchangeId, 'claude', sender.sessionId),
      ).toBe('Shared answer for all of them.\n');
  }, 15_000);

  it('keeps a cohort whose authorization row was refused, and says so', async () => {
    const root = tempRoot('event-fails');
    const state = fixture(root);
    const records = await accept(root, state.pending, 2);
    // The board already closed this exchange, so its authorization row is an
    // orphan and the member is not readable: the group cannot be delivered.
    const closed = records[1].exchangeId;
    fs.appendFileSync(
      path.join(root, EXCHANGES_LOG_NAME),
      `${JSON.stringify({
        seq: 900,
        eventId: `timeout-${closed}`,
        ts: 1,
        exchangeId: closed,
        workspace: WORKSPACE,
        conversation: CHAT,
        from: 'claude',
        type: 'state',
        state: 'timeout',
        detail: 'injected',
      })}\n`,
    );

    await state.lifecycle.onAgentTurnsFinished(turnsFor(records), completed);

    expect(state.sendLive).not.toHaveBeenCalled();
    expect(state.warnings.join('\n')).toContain('could not finish the reply cohort');
    expect(cohortFiles(root)).toHaveLength(1);
    expect(state.pending.list()).toHaveLength(2);
  });

  it('re-sends when the window died after the send but before the outcome was written', async () => {
    const root = tempRoot('crash-after-send');
    const state = fixture(root);
    const records = await accept(root, state.pending, 2);
    const cohorts = new ReplyCohorts(root, () => 10_000, 90_001);
    const cohort = cohorts.create({ members: records, chatTitle: 'Review chat', end: completed });
    cohorts.update(cohort, { phase: 'expanded' });

    const recovered = fixture(root, { isOwnerAlive: () => false });
    await recovered.lifecycle.recover();

    // The accepted limitation: a lost send may repeat its summary. Nothing here
    // claims exactly-once transport.
    expect(recovered.sendLive).toHaveBeenCalledTimes(1);
    expect(transportEvents(root)).toHaveLength(2);
    expect(state.pending.list()).toEqual([]);
    expect(cohortFiles(root)).toEqual([]);
  });

  it('does not re-send a cohort that already recorded its outcome, and still finishes it', async () => {
    const root = tempRoot('known-delivered');
    const state = fixture(root);
    const records = await accept(root, state.pending, 2);
    const cohorts = new ReplyCohorts(root, () => 10_000, 90_001);
    const cohort = cohorts.create({ members: records, chatTitle: 'Review chat', end: completed });
    const expanded = cohorts.update(cohort, { phase: 'expanded' });
    cohorts.update(expanded, {
      phase: 'delivered',
      members: expanded.members.map((member) => ({
        ...member,
        disposition: { delivered: true },
      })),
    });

    const recovered = fixture(root, { isOwnerAlive: () => false });
    await recovered.lifecycle.recover();

    expect(recovered.sendLive).not.toHaveBeenCalled();
    expect(transportEvents(root)).toHaveLength(2);
    expect(transportEvents(root).at(-1)?.detail).toBe('reply delivered to the live sender session');
    expect(waitingVerdictsForSession(root, sender.sessionId)).toEqual([]);
    expect(state.pending.list()).toEqual([]);
    expect(cohortFiles(root)).toEqual([]);
  });

  it('finishes a cohort whose pending members were already partly removed', async () => {
    const root = tempRoot('partial-cleanup');
    const state = fixture(root);
    const records = await accept(root, state.pending, 3);
    const cohorts = new ReplyCohorts(root, () => 10_000, 90_001);
    const cohort = cohorts.create({ members: records, chatTitle: 'Review chat', end: completed });
    const expanded = cohorts.update(cohort, { phase: 'expanded' });
    const delivered = cohorts.update(expanded, {
      phase: 'delivered',
      members: expanded.members.map((member) => ({
        ...member,
        disposition: { delivered: false },
      })),
    });
    cohorts.update(delivered, { phase: 'cleaning' });
    state.pending.remove(records[0].exchangeId);

    const recovered = fixture(root, { isOwnerAlive: () => false });
    await recovered.lifecycle.recover();

    expect(recovered.warnings).toEqual([]);
    expect(recovered.sendLive).not.toHaveBeenCalled();
    expect(state.pending.list()).toEqual([]);
    expect(cohortFiles(root)).toEqual([]);
    for (const record of records)
      expect(
        readVerdictArtifact(verdictPaths(root), record.exchangeId, 'claude', sender.sessionId),
      ).toBe('Shared answer for all of them.\n');
  });

  it('never recreates an artifact a sender acknowledged mid-settlement', async () => {
    const root = tempRoot('ack-mid-flight');
    const state = fixture(root);
    const records = await accept(root, state.pending, 2);
    const cohorts = new ReplyCohorts(root, () => 10_000, 90_001);
    const cohort = cohorts.create({ members: records, chatTitle: 'Review chat', end: completed });
    // Expansion reached member one, and then its sender read the answer and
    // acknowledged it, which deletes the artifact and writes no row of its own.
    const first = records[0].exchangeId;
    state.pending.markFinished(first, {
      kind: 'completed',
      text: 'Shared answer for all of them.',
    });
    fs.mkdirSync(path.join(root, 'verdicts'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'verdicts', `${first}.md`),
      'Shared answer for all of them.\n',
    );
    await appendAuthorizationRow(root, records[0]);
    await acknowledgeVerdict(verdictPaths(root), first, 'claude', sender.sessionId);
    cohorts.update(cohort, { phase: 'expanded' });

    const recovered = fixture(root, { isOwnerAlive: () => false });
    await recovered.lifecycle.recover();

    expect(fs.existsSync(path.join(root, 'verdicts', `${first}.md`))).toBe(false);
    expect(
      readVerdictArtifact(verdictPaths(root), records[1].exchangeId, 'claude', sender.sessionId),
    ).toBe('Shared answer for all of them.\n');
    expect(recovered.warnings).toEqual([]);
    expect(state.pending.list()).toEqual([]);
    expect(cohortFiles(root)).toEqual([]);
  });

  it('does not send again for a cohort that expired, but keeps every answer readable', async () => {
    const root = tempRoot('expired');
    const pending = new PendingAgentReplies(root, () => PENDING_AGENT_REPLY_TTL_MS, 90_001);
    const records = await accept(root, pending, 2);
    new ReplyCohorts(root, () => 0, 90_001).create({
      members: records,
      chatTitle: 'Review chat',
      end: completed,
    });

    const state = fixture(root, {
      isOwnerAlive: () => false,
      now: () => PENDING_AGENT_REPLY_TTL_MS,
    });
    await state.lifecycle.recover();

    expect(state.sendLive).not.toHaveBeenCalled();
    expect(state.warnings.join('\n')).toContain('expired after 24 hours');
    for (const record of records) {
      expect(
        readVerdictArtifact(verdictPaths(root), record.exchangeId, 'claude', sender.sessionId),
      ).toBe('Shared answer for all of them.\n');
      expect(eventsFor(root, record.exchangeId).at(-1)?.detail).toContain(
        'retained for read-verdict',
      );
    }
    expect(pending.list()).toEqual([]);
    expect(cohortFiles(root)).toEqual([]);
  });

  it('recovers expired cohort cleanup after a failed member removal without resending', async () => {
    const root = tempRoot('expired-cleanup');
    const state = fixture(root, {
      isOwnerAlive: () => false,
      now: () => PENDING_AGENT_REPLY_TTL_MS,
    });
    const records = await accept(root, state.pending, 2);
    const cohorts = new ReplyCohorts(root, () => 0, 90_001);
    cohorts.create({ members: records, chatTitle: 'Review chat', end: completed });
    const remove = vi.spyOn(state.pending, 'remove').mockImplementationOnce(() => {
      throw new Error('cleanup temporarily unavailable');
    });
    await state.lifecycle.recover();
    expect(
      cohorts.list()[0].members.every((member) => member.disposition?.delivered === false),
    ).toBe(true);
    remove.mockRestore();
    await state.lifecycle.recover();
    expect(state.sendLive).not.toHaveBeenCalled();
    expect(state.pending.list()).toEqual([]);
    expect(cohorts.list()).toEqual([]);
    for (const record of records)
      expect(
        readVerdictArtifact(verdictPaths(root), record.exchangeId, 'claude', sender.sessionId),
      ).toBe('Shared answer for all of them.\n');
  });

  it('leaves a cohort a live window owns, and keeps its members out of ordinary recovery', async () => {
    const root = tempRoot('live-owner');
    const pending = new PendingAgentReplies(root, () => 10_000, 90_001);
    const records = await accept(root, pending, 2);
    new ReplyCohorts(root, () => 10_000, process.pid).create({
      members: records,
      chatTitle: 'Review chat',
      end: completed,
    });

    const state = fixture(root, { isOwnerAlive: (pid) => pid === process.pid });
    await state.lifecycle.recover();

    expect(state.sendLive).not.toHaveBeenCalled();
    expect(state.notices.join('\n')).not.toContain('Forge restarted');
    expect(state.warnings).toEqual([]);
    expect(cohortFiles(root)).toHaveLength(1);
    expect(pending.list()).toHaveLength(2);
  });

  it('keeps cohort members out of ordinary recovery when finishing the cohort throws', async () => {
    const root = tempRoot('cohort-throws');
    const pending = new PendingAgentReplies(root, () => 10_000, 90_001);
    const records = await accept(root, pending, 2);
    const cohorts = new ReplyCohorts(root, () => 10_000, 90_001);
    const cohort = cohorts.create({ members: records, chatTitle: 'Review chat', end: completed });
    // A snapshot that claims its live attempt is over but recorded no outcome:
    // finishing it is refused, loudly, and the members stay untouched.
    const file = path.join(root, 'reply-cohorts', `${cohort.cohortId}.json`);
    fs.writeFileSync(
      file,
      `${JSON.stringify({ ...cohort, phase: 'delivered', members: cohort.members }, null, 2)}\n`,
    );

    const state = fixture(root, { isOwnerAlive: () => false });
    await state.lifecycle.recover();

    expect(state.warnings.join('\n')).toContain('could not finish reply cohort');
    expect(state.sendLive).not.toHaveBeenCalled();
    expect(state.notices.join('\n')).not.toContain('Forge restarted');
    expect(pending.list()).toHaveLength(2);
    expect(cohortFiles(root)).toHaveLength(1);
  });

  it('quarantines a cohort file it cannot read and recovers the replies beside it', async () => {
    const root = tempRoot('unreadable-cohort');
    const pending = new PendingAgentReplies(root, () => 10_000, 90_001);
    const records = await accept(root, pending, 2);
    new ReplyCohorts(root, () => 10_000, 90_001).create({
      members: records,
      chatTitle: 'Review chat',
      end: completed,
    });
    fs.writeFileSync(
      path.join(root, 'reply-cohorts', (cohortFiles(root) ?? [])[0] ?? ''),
      '{ not json',
    );

    const state = fixture(root, { isOwnerAlive: () => false });
    await state.lifecycle.recover();

    // The unreadable snapshot is moved aside and named, so its members are no
    // longer claimed by a cohort and ordinary recovery answers them.
    expect(state.warnings.join('\n')).toContain('unreadable reply cohort');
    expect(fs.readdirSync(path.join(root, 'reply-cohorts'))).toHaveLength(1);
    expect(fs.readdirSync(path.join(root, 'reply-cohorts'))[0]).toMatch(/\.corrupt-/u);
    expect(state.sendLive).toHaveBeenCalledTimes(2);
    expect(state.warnings).toHaveLength(1);
    expect(pending.list()).toEqual([]);
  });

  it('leaves every pending reply untouched when cohort ownership cannot be established', async () => {
    const root = tempRoot('ownership-unknown');
    const state = fixture(root, { isOwnerAlive: () => false });
    const records = await accept(root, state.pending, 2);
    // The cohort directory itself is a file, so nothing can be listed: this
    // window cannot tell a cohort member from an ordinary pending reply, and
    // rewriting one as "Forge restarted before answering" would throw away the
    // answer its snapshot already holds. The stop stays — but it says so.
    fs.writeFileSync(path.join(root, 'reply-cohorts'), 'blocked');

    await state.lifecycle.recover();

    expect(state.warnings.join('\n')).toContain('could not read the reply cohorts');
    expect(state.warnings.join('\n')).toContain('left untouched');
    expect(state.sendLive).not.toHaveBeenCalled();
    expect(state.pending.list()).toHaveLength(records.length);
    expect(state.notices.join('\n')).not.toContain('Forge restarted');
  });
});

/** The canonical authorization row, written the way the batch writes it, so the
 *  acknowledged member above is a real state a crash could leave. */
async function appendAuthorizationRow(root: string, record: PendingAgentReply): Promise<void> {
  const { appendEvent } = await import('../../src/agentMesh/state/exchangeLog');
  await appendEvent(
    { log: path.join(root, EXCHANGES_LOG_NAME), lock: path.join(root, 'exchanges.lock') },
    {
      eventId: `verdict-${record.exchangeId}`,
      ts: 2,
      exchangeId: record.exchangeId,
      workspace: record.workspace,
      conversation: record.conversationId,
      from: record.sender.kind,
      senderSessionId: record.sender.sessionId,
      type: 'verdict',
      state: 'unknown',
      detail: 'answer retained for read-verdict while its settlement was in flight',
    },
  );
}
