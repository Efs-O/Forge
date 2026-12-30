/**
 * Waking a CLI sender with its answer (`senderWake.ts`): the answer could not be
 * delivered live because the asker's turn was over, so the asker is resumed
 * headless with it, once: the wake's own answer wakes nobody.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as directAgentAsk from '../../src/agentMesh/links/directAgentAsk';
import {
  createSenderWake,
  WAKE_RETRY_MS,
  type SenderWakeHost,
} from '../../src/agentMesh/links/senderWake';
import {
  forgeChatWake,
  type SenderWake,
  type SenderWakeRequest,
} from '../../src/agentMesh/links/senderWakeRequest';
import { acquireAskSlot, releaseAskSlot } from '../../src/agentMesh/links/askAgentService';
import {
  claimHeadlessSession,
  releaseHeadlessSession,
  resetHeadlessSessionGuardForTests,
} from '../../src/agentMesh/links/headlessSessionGuard';
import {
  makeAgentReplyLifecycle,
  recordAcceptedInboundReply,
} from '../../src/agentMesh/links/agentReplyLifecycle';
import { makeAgentToAgentRelay } from '../../src/agentMesh/links/agentToAgentRelay';
import { settleRecoveryReply } from '../../src/agentMesh/links/recoveryReplySettlement';
import { PendingAgentReplies } from '../../src/agentMesh/links/pendingAgentReplies';
import { rebuildIndex, type AgentLink } from '../../src/agentMesh/links/chatAgentLinks';
import {
  EXCHANGES_LOG_NAME,
  exchangeLogPaths,
  readEvents,
} from '../../src/agentMesh/state/exchangeLog';
import {
  RETAINED_DETAIL,
  verdictArtifactPath,
  writeReplyArtifact,
} from '../../src/agentMesh/state/verdictArtifact';
import type { AskAgentRuntime } from '../../src/agentMesh/links/askAgentService';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';
import type { ForgeConfig } from '../../src/config/types';

const { abortInFlightDirectAsks, inFlightDirectAskCount, startDirectAsk } = directAgentAsk;

const ASKER = '11111111-1111-4111-8111-111111111111';
const ANSWERER = '22222222-2222-4222-8222-222222222222';
const WAIT = { timeout: 5_000 };

const dirs: string[] = [];
const wakers: { dispose(): void }[] = [];
afterEach(async () => {
  for (const waker of wakers.splice(0)) waker.dispose();
  await abortInFlightDirectAsks();
  resetHeadlessSessionGuardForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-sender-wake-'));
  dirs.push(dir);
  return dir;
}

function makeConfig(bus: Record<string, unknown> = {}): ForgeConfig {
  return {
    agent_bus: { enabled: true, ...bus },
    agent_links: { headless_timeout_ms: 45 * 60_000, codex_liveness_timeout_ms: 5_000 },
  } as ForgeConfig;
}

/** A runtime where exactly the named agents have a live session. */
function makeRuntime(liveAgents: string[] = []) {
  return {
    openPanel: vi.fn<AskAgentRuntime['openPanel']>(async () => 'unavailable' as const),
    isLive: vi.fn<AskAgentRuntime['isLive']>(async (agent) => liveAgents.includes(agent)),
    hasLocalTranscript: vi.fn(() => true),
    sendLive: vi.fn<AskAgentRuntime['sendLive']>(async () => ({
      status: 'completed' as const,
      finalText: 'The review is AGREE.',
    })),
    runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async ({ onSessionId, link }) => {
      onSessionId(link.sessionId);
      return { status: 'completed' as const, finalText: 'thanks' };
    }),
  };
}

function makeHost(root: string, runtime: AskAgentRuntime, overrides: Partial<SenderWakeHost> = {}) {
  return {
    getConfig: () => makeConfig(),
    root,
    workspace: root,
    runtime,
    notify: vi.fn(),
    findInStore: async (_config: ForgeConfig, _agent: string, sessionId: string) => ({
      sessionId,
      cwd: root,
      title: 'Session',
    }),
    ...overrides,
  } satisfies SenderWakeHost;
}

function makeWaker(host: SenderWakeHost) {
  const waker = createSenderWake(host);
  wakers.push(waker);
  return waker;
}

function rows(root: string, exchangeId: string) {
  return readEvents(path.join(root, EXCHANGES_LOG_NAME)).filter(
    (event) => event.exchangeId === exchangeId,
  );
}

function lastVerdict(root: string, exchangeId: string): string | undefined {
  return rows(root, exchangeId)
    .filter((event) => event.type === 'verdict')
    .at(-1)?.detail;
}

/** A direct ask from `asker` to a live Claude session, with the wake mounted. */
async function askLiveClaude(
  liveAgents: string[],
  asker: 'antigravity' | 'codex',
  collect = false,
) {
  const root = await tempDir();
  const runtime = makeRuntime(liveAgents);
  const host: SenderWakeHost = makeHost(root, runtime);
  const wake = vi.fn(makeWaker(host).wake);
  host.wakeSender = wake;
  const result = await startDirectAsk(
    host,
    { kind: asker, sessionId: ASKER },
    { agent: 'claude', sessionId: ANSWERER },
    'Review the plan',
    { collect },
  );
  if (!result.ok) throw new Error(result.error);
  return { root, runtime, wake, exchangeId: result.exchangeId };
}

describe('direct ask answered after the asker ended its turn', () => {
  it.each(['antigravity', 'codex'] as const)(
    'resumes a %s asker once with the answer, as a one-hop wake',
    async (asker) => {
      const start = vi.spyOn(directAgentAsk, 'startDirectAsk');
      const { root, runtime, wake, exchangeId } = await askLiveClaude(['claude'], asker);
      await vi.waitFor(() => expect(runtime.runHeadless).toHaveBeenCalledTimes(1), WAIT);
      const run = runtime.runHeadless.mock.calls[0][0];
      expect(run.agent).toBe(asker);
      expect(run.link.sessionId).toBe(ASKER);
      expect(run.prompt).toContain(`replied (exchange ${exchangeId}):\n\nThe review is AGREE.`);

      const woken = /woken with the answer \(exchange ([0-9a-f-]{36})\)/;
      await vi.waitFor(() => expect(lastVerdict(root, exchangeId)).toMatch(woken), WAIT);
      expect(lastVerdict(root, exchangeId)).toContain('sender not live;');
      // The spy sees only the wake's call: the test's own ask holds the original.
      expect(start.mock.calls.at(-1)?.[4]).toMatchObject({ collect: false, noFurtherWake: true });
      await vi.waitFor(() => expect(inFlightDirectAskCount()).toBe(0), WAIT);
      expect(wake).toHaveBeenCalledTimes(1);
      expect(runtime.runHeadless).toHaveBeenCalledTimes(1);
    },
  );

  it("delivers the woken turn's answer live to a live answerer", async () => {
    const { runtime, wake } = await askLiveClaude(['claude'], 'antigravity');
    // The ask itself, then the woken asker's report back.
    await vi.waitFor(() => expect(runtime.sendLive).toHaveBeenCalledTimes(2), WAIT);
    const [agent, link, text] = runtime.sendLive.mock.calls[1];
    expect(agent).toBe('claude');
    expect(link.sessionId).toBe(ANSWERER);
    expect(text).toContain('replied (exchange ');
    expect(text).toContain('thanks');
    await vi.waitFor(() => expect(inFlightDirectAskCount()).toBe(0), WAIT);
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it("retains the woken turn's answer for a non-live answerer and never wakes it", async () => {
    const { root, runtime, wake, exchangeId } = await askLiveClaude([], 'codex');
    const woken = /woken with the answer \(exchange ([0-9a-f-]{36})\)/;
    await vi.waitFor(() => expect(lastVerdict(root, exchangeId)).toMatch(woken), WAIT);
    const wakeId = woken.exec(lastVerdict(root, exchangeId) ?? '')?.[1] ?? '';
    await vi.waitFor(() => expect(inFlightDirectAskCount()).toBe(0), WAIT);
    expect(lastVerdict(root, wakeId)).toContain(RETAINED_DETAIL);
    expect(wake).toHaveBeenCalledTimes(1);
    // The answerer's turn and the wake: nothing resumes the answerer again.
    expect(runtime.runHeadless).toHaveBeenCalledTimes(2);
  });

  it('delivers live to a live asker and does not wake it', async () => {
    const { runtime, wake } = await askLiveClaude(['claude', 'codex'], 'codex');
    await vi.waitFor(() => expect(runtime.sendLive).toHaveBeenCalledTimes(2), WAIT);
    await vi.waitFor(() => expect(inFlightDirectAskCount()).toBe(0), WAIT);
    expect(wake).not.toHaveBeenCalled();
    expect(runtime.runHeadless).not.toHaveBeenCalled();
  });

  it('keeps a --collect answer retained and wakes nobody', async () => {
    const { root, runtime, wake, exchangeId } = await askLiveClaude(['claude'], 'codex', true);
    await vi.waitFor(() => expect(inFlightDirectAskCount()).toBe(0), WAIT);
    expect(lastVerdict(root, exchangeId)).toContain(RETAINED_DETAIL);
    expect(wake).not.toHaveBeenCalled();
    expect(runtime.runHeadless).not.toHaveBeenCalled();
  });
});

/** A wake request whose answers are retained, as every answer path leaves them. */
function request(
  root: string,
  asker: 'antigravity' | 'codex' | 'copilot' = 'codex',
  ids: string[] = ['ex-1'],
) {
  for (const id of ids) writeReplyArtifact(root, id, 'done');
  return forgeChatWake({
    asker: { kind: asker, sessionId: ASKER },
    conversationId: 'chat-1',
    message: 'Forge (chat "Review") replied (exchange ex-1):\n\ndone',
    exchanges: ids.map((exchangeId) => ({
      exchangeId,
      workspace: root,
      from: asker,
      senderSessionId: ASKER,
    })),
  }) satisfies SenderWakeRequest;
}

describe('a busy sender', () => {
  async function busy(bus: Record<string, unknown> = {}) {
    const root = await tempDir();
    const runtime = makeRuntime();
    let config = makeConfig(bus);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const host = makeHost(root, runtime, { getConfig: () => config, maxConcurrent: 1 });
    const waker = makeWaker(host);
    return {
      root,
      runtime,
      host,
      waker,
      disable: () => {
        config = makeConfig({ enabled: false });
      },
    };
  }

  it('retries while the headless guard is held and wakes once it is free', async () => {
    const { root, runtime, host, waker } = await busy();
    expect(claimHeadlessSession('codex', ASKER, { busRoot: root })).toBe(true);
    await waker.wake(request(root));
    await vi.advanceTimersByTimeAsync(WAKE_RETRY_MS);
    expect(runtime.runHeadless).not.toHaveBeenCalled();
    releaseHeadlessSession('codex', ASKER);
    await vi.advanceTimersByTimeAsync(WAKE_RETRY_MS);
    await vi.waitFor(() => expect(runtime.runHeadless).toHaveBeenCalledTimes(1), WAIT);
    await vi.waitFor(() => expect(lastVerdict(root, 'ex-1')).toContain('woken with'), WAIT);
    // Drain the detached ask chain so its slot is released before the next test.
    await vi.waitFor(() => expect(inFlightDirectAskCount()).toBe(0), WAIT);
    expect(host.notify).not.toHaveBeenCalled();
  });

  it('retries while CLI capacity is full', async () => {
    const { root, runtime, waker } = await busy();
    expect(acquireAskSlot(1)).toBe(true);
    await waker.wake(request(root));
    expect(runtime.runHeadless).not.toHaveBeenCalled();
    releaseAskSlot();
    await vi.advanceTimersByTimeAsync(WAKE_RETRY_MS);
    await vi.waitFor(() => expect(runtime.runHeadless).toHaveBeenCalledTimes(1), WAIT);
    // Drain the detached ask chain so its slot is released before the next test.
    await vi.waitFor(() => expect(inFlightDirectAskCount()).toBe(0), WAIT);
  });

  it('stops quietly when every answer was acknowledged while it waited', async () => {
    const { root, runtime, host, waker } = await busy();
    expect(acquireAskSlot(1)).toBe(true);
    await waker.wake(request(root));
    releaseAskSlot();
    await fs.rm(verdictArtifactPath(root, 'ex-1'));
    await vi.advanceTimersByTimeAsync(WAKE_RETRY_MS);
    expect(vi.getTimerCount()).toBe(0);
    expect(runtime.runHeadless).not.toHaveBeenCalled();
    expect(host.notify).not.toHaveBeenCalled();
  });

  it('wakes for the answers that are still unacknowledged', async () => {
    const { root, runtime, waker } = await busy();
    expect(acquireAskSlot(1)).toBe(true);
    await waker.wake(request(root, 'codex', ['ex-1', 'ex-2']));
    releaseAskSlot();
    await fs.rm(verdictArtifactPath(root, 'ex-1'));
    await vi.advanceTimersByTimeAsync(WAKE_RETRY_MS);
    await vi.waitFor(() => expect(lastVerdict(root, 'ex-2')).toContain('woken with'), WAIT);
    expect(runtime.runHeadless).toHaveBeenCalledTimes(1);
    // Drain the detached ask chain so its slot is released before the next test.
    await vi.waitFor(() => expect(inFlightDirectAskCount()).toBe(0), WAIT);
    expect(rows(root, 'ex-1')).toEqual([]);
  });

  it('gives up after cli_timeout_ms with a notice and no verdict row', async () => {
    const { root, runtime, host, waker } = await busy({ cli_timeout_ms: 150_000 });
    expect(acquireAskSlot(1)).toBe(true);
    try {
      await waker.wake(request(root));
      await vi.advanceTimersByTimeAsync(WAKE_RETRY_MS);
      expect(host.notify).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(WAKE_RETRY_MS);
      expect(host.notify).toHaveBeenCalledWith(expect.stringContaining('ex-1'), 'chat-1');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      releaseAskSlot();
    }
    expect(runtime.runHeadless).not.toHaveBeenCalled();
    expect(rows(root, 'ex-1')).toEqual([]);
  });

  it('stops retrying when the bus is turned off, and on dispose', async () => {
    const off = await busy();
    expect(acquireAskSlot(1)).toBe(true);
    try {
      await off.waker.wake(request(off.root));
      off.disable();
      await vi.advanceTimersByTimeAsync(WAKE_RETRY_MS);
      expect(vi.getTimerCount()).toBe(0);
      expect(off.host.notify).not.toHaveBeenCalled();

      const disposed = makeWaker(makeHost(off.root, off.runtime, { maxConcurrent: 1 }));
      await disposed.wake(request(off.root));
      expect(vi.getTimerCount()).toBe(1);
      disposed.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      releaseAskSlot();
    }
    expect(off.runtime.runHeadless).not.toHaveBeenCalled();
  });
});

describe('a wake that cannot complete', () => {
  it('reports a refusal that will not clear, naming the answer to read', async () => {
    const root = await tempDir();
    const runtime = makeRuntime();
    const notify = vi.fn<SenderWakeHost['notify']>();
    const host = makeHost(root, runtime, { notify, findInStore: async () => undefined });
    await makeWaker(host).wake(request(root));
    expect(notify).toHaveBeenCalledTimes(1);
    const [message, conversationId] = notify.mock.calls[0];
    expect(message).toContain(`codex:${ASKER} for exchange ex-1`);
    expect(message).toContain('was not found');
    expect(message).toContain('read it with forge.sh read-verdict');
    expect(conversationId).toBe('chat-1');
    expect(runtime.runHeadless).not.toHaveBeenCalled();
  });

  it('puts the answer back to retained when the woken turn fails', async () => {
    const root = await tempDir();
    const runtime = makeRuntime();
    runtime.runHeadless.mockResolvedValue({ status: 'failed', finalText: '', error: 'boom' });
    await makeWaker(makeHost(root, runtime)).wake(request(root));
    await vi.waitFor(() => expect(lastVerdict(root, 'ex-1')).toContain('failed'), WAIT);
    expect(lastVerdict(root, 'ex-1')).toContain(RETAINED_DETAIL);
  });

  it('puts the answer back to retained when the window withdraws the wake', async () => {
    const root = await tempDir();
    const runtime = makeRuntime();
    runtime.runHeadless.mockImplementation(
      ({ signal }) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve({ status: 'cancelled', finalText: '' }));
        }),
    );
    await makeWaker(makeHost(root, runtime)).wake(request(root));
    await vi.waitFor(() => expect(runtime.runHeadless).toHaveBeenCalledTimes(1), WAIT);
    await abortInFlightDirectAsks();
    await vi.waitFor(() => expect(lastVerdict(root, 'ex-1')).toContain('failed'), WAIT);
    expect(lastVerdict(root, 'ex-1')).toContain(RETAINED_DETAIL);
  });

  it('refuses a Forge-chat sender on anything but a wake', async () => {
    const root = await tempDir();
    const runtime = makeRuntime();
    const result = await startDirectAsk(
      makeHost(root, runtime),
      { kind: 'forge', sessionId: 'chat-1' },
      { agent: 'codex', sessionId: ASKER },
      'hello',
      { collect: true },
    );
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('sender of a wake') });
    expect(runtime.isLive).not.toHaveBeenCalled();
    expect(runtime.runHeadless).not.toHaveBeenCalled();
  });

  it('never starts a Copilot sender', async () => {
    const root = await tempDir();
    const runtime = makeRuntime();
    await makeWaker(makeHost(root, runtime)).wake(request(root, 'copilot'));
    expect(runtime.isLive).not.toHaveBeenCalled();
    expect(runtime.runHeadless).not.toHaveBeenCalled();
  });
});

/** A Forge chat answering through the reply lifecycle, its sender not live. */
function forgeChat(root: string, wakeSender: SenderWake, live = false) {
  const pending = new PendingAgentReplies(root, () => 10_000, 90_001);
  const facade = {
    status: () => ({ conversations: [{ id: 'chat-1', title: 'Review' }] }),
    getAgentLink: () => undefined,
    showConversationNotice: vi.fn(),
    emitHostActivity: vi.fn(),
    getConversation: () => ({ id: 'chat-1', messages: [] }),
    setRecoveryReplyRoute: vi.fn(),
  } as unknown as ForgeHostFacade;
  const runtime = makeRuntime(live ? ['antigravity', 'codex'] : []);
  const lifecycle = makeAgentReplyLifecycle({
    root,
    workspaceRoot: root,
    pending,
    runtime,
    getFacade: () => facade,
    showWarning: vi.fn(),
    wakeSender,
  });
  const accept = async (kind: 'antigravity' | 'codex', collect = false) => {
    const sender = { kind, sessionId: ASKER, title: 'Asker' };
    const record = pending.create(sender, 'chat-1', root, collect);
    await recordAcceptedInboundReply(root, record);
    return {
      record,
      turn: { pendingReplyId: record.exchangeId, targetConversationId: 'chat-1', sender },
    };
  };
  return { lifecycle, accept, runtime, facade, pending };
}

const completed = { kind: 'completed' as const, finalText: 'All green.' };

describe('a Forge chat answering a sender that is not live', () => {
  it.each(['antigravity', 'codex'] as const)('wakes a %s sender', async (kind) => {
    const root = await tempDir();
    const runtime = makeRuntime();
    const waker = makeWaker(makeHost(root, runtime));
    const chat = forgeChat(root, waker.wake);
    const { record, turn } = await chat.accept(kind);
    await chat.lifecycle.onAgentTurnFinished(turn, completed);
    await vi.waitFor(() => expect(runtime.runHeadless).toHaveBeenCalledTimes(1), WAIT);
    const run = runtime.runHeadless.mock.calls[0][0];
    expect(run.link.sessionId).toBe(ASKER);
    // The woken turn's own answer has no Forge session to go to.
    await vi.waitFor(() => expect(inFlightDirectAskCount()).toBe(0), WAIT);
    expect(runtime.sendLive).not.toHaveBeenCalled();
    expect(run.prompt).toBe(
      `Forge (chat "Review") replied (exchange ${record.exchangeId}):\n\nAll green.`,
    );
    await vi.waitFor(
      () => expect(lastVerdict(root, record.exchangeId)).toContain('woken with the answer'),
      WAIT,
    );
  });

  it('wakes once for a batch of claimed messages, naming every exchange', async () => {
    const root = await tempDir();
    const wake = vi.fn<SenderWake>(async () => undefined);
    const chat = forgeChat(root, wake);
    const first = await chat.accept('codex');
    const second = await chat.accept('codex');
    await chat.lifecycle.onAgentTurnsFinished([first.turn, second.turn], completed);
    expect(wake).toHaveBeenCalledTimes(1);
    const sent = wake.mock.calls[0][0];
    expect(sent.message).toContain('All green.');
    expect(sent.exchanges.map((exchange) => exchange.exchangeId).sort()).toEqual(
      [first.record.exchangeId, second.record.exchangeId].sort(),
    );
  });

  it('wakes nobody for a live, collect or stopped turn', async () => {
    const root = await tempDir();
    const wake = vi.fn<SenderWake>(async () => undefined);
    const live = forgeChat(root, wake, true);
    await live.lifecycle.onAgentTurnFinished((await live.accept('codex')).turn, completed);
    const chat = forgeChat(root, wake);
    await chat.lifecycle.onAgentTurnFinished((await chat.accept('codex', true)).turn, completed);
    for (const kind of ['cancelled', 'interrupted'] as const) {
      await chat.lifecycle.onAgentTurnFinished((await chat.accept('codex')).turn, {
        kind,
        error: 'stopped',
      });
    }
    const first = await chat.accept('codex');
    const second = await chat.accept('codex');
    await chat.lifecycle.onAgentTurnsFinished([first.turn, second.turn], { kind: 'interrupted' });
    expect(wake).not.toHaveBeenCalled();
  });

  it.each([
    ['completed', 1],
    ['interrupted', 0],
  ] as const)('on a recovery reply route, a %s turn wakes %i time(s)', async (kind, wakes) => {
    const root = await tempDir();
    const wake = vi.fn<SenderWake>(async () => undefined);
    const exchangeId = '33333333-3333-4333-8333-333333333333';
    const facade = {
      status: () => ({ conversations: [{ id: 'chat-1', title: 'Review' }] }),
      getAgentLink: () => undefined,
      showConversationNotice: vi.fn(),
      getConversation: () => ({
        id: 'chat-1',
        recoveryReplyRoute: {
          exchangeId,
          sender: { kind: 'codex', sessionId: ASKER, title: 'Asker' },
          conversationId: 'chat-1',
          workspace: root,
          createdAt: 1_000,
        },
        messages: [{ role: 'user', content: 'go on', createdAt: 2_000 }],
      }),
      setRecoveryReplyRoute: vi.fn(),
    } as unknown as ForgeHostFacade;
    await settleRecoveryReply(
      'chat-1',
      { ...completed, kind },
      {
        root,
        logPaths: exchangeLogPaths(root),
        pending: new PendingAgentReplies(root, () => 2_000, 90_001),
        runtime: makeRuntime(),
        getFacade: () => facade,
        jobsRunning: () => false,
        answeredSenders: { has: () => false, clear: () => undefined },
        wakeSender: wake,
      },
    );
    // The route was settled either way: only the wake depends on how the turn ended.
    expect(lastVerdict(root, exchangeId)).toBeDefined();
    expect(wake).toHaveBeenCalledTimes(wakes);
    for (const [sent] of wake.mock.calls) {
      expect(sent.message).toContain(`(exchange ${exchangeId}):\n\nAll green.`);
    }
  });

  it.each([
    ['the chat still names it', false],
    ['the chat link moved to another session', true],
  ])('wakes the sender of a relayed request when %s', async (_name, moved) => {
    const root = await tempDir();
    const wake = vi.fn<SenderWake>(async () => undefined);
    const link = (kind: 'claude' | 'codex', sessionId: string): AgentLink => ({
      kind,
      sessionId,
      cwd: root,
      title: kind,
      linkedAt: 1,
      lastUsedAt: 1,
      origin: 'user-set',
    });
    const claude = link('claude', ASKER);
    rebuildIndex([
      {
        id: 'chat-1',
        title: 'Review',
        agentLinks: { claude, codex: link('codex', ANSWERER) },
      },
    ]);
    let linked = claude;
    const facade = {
      getAgentLink: () => linked,
      status: () => ({ conversations: [{ id: 'chat-1', title: 'Review' }] }),
      askAgent: vi.fn(async () => {
        if (moved) linked = link('claude', '44444444-4444-4444-8444-444444444444');
        return { status: 'completed' as const, finalText: 'Relayed.' };
      }),
      showConversationNotice: vi.fn(),
    } as unknown as ForgeHostFacade;
    const relay = makeAgentToAgentRelay(
      () => facade,
      path.join(root, '.forge', 'agent-bus'),
      root,
      makeRuntime(),
      wake,
    );
    const result = await relay({ kind: 'claude', sessionId: ASKER }, 'codex', 'Review it');
    if (!result.ok) throw new Error(result.error);
    await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(1), WAIT);
    const sent = wake.mock.calls[0][0];
    expect(sent.message).toContain('Relayed.');
    expect(sent.asker.sessionId).toBe(ASKER);
    expect(sent.answerer).toEqual({ kind: 'forge', sessionId: 'chat-1' });
    expect(sent.exchanges[0].exchangeId).toBe(result.exchangeId);
  });
});

describe('a window stop drains every ask slot', () => {
  it('holds the count and the slot until the aborted chain has released them', async () => {
    const root = await tempDir();
    const runtime = makeRuntime();
    runtime.runHeadless.mockImplementation(
      ({ signal }) =>
        new Promise((resolve) => {
          // The abort can land before the chain reaches runHeadless: an
          // already-aborted signal never fires its listeners, so check first.
          const cancelled = () => resolve({ status: 'cancelled', finalText: '' });
          if (signal.aborted) cancelled();
          else signal.addEventListener('abort', cancelled, { once: true });
        }),
    );
    const host = makeHost(root, runtime, { maxConcurrent: 1 });
    const result = await startDirectAsk(
      host,
      { kind: 'codex', sessionId: ASKER },
      { agent: 'claude', sessionId: ANSWERER },
      'Review the plan',
    );
    if (!result.ok) throw new Error(result.error);
    await vi.waitFor(() => expect(inFlightDirectAskCount()).toBe(1), WAIT);
    const aborting = abortInFlightDirectAsks();
    // The abort must not report an empty flight deck while the chain still
    // holds the slot: the count only drops when the chain releases it.
    expect(inFlightDirectAskCount()).toBe(1);
    await aborting;
    expect(inFlightDirectAskCount()).toBe(0);
    // The slot is back, so a fresh ask fits under the cap of one.
    expect(acquireAskSlot(1)).toBe(true);
    releaseAskSlot();
  });
});
