import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DELIVERED_LIVE_DETAIL,
  retainRecordAndDeliverVerdict,
} from '../../src/agentMesh/links/relayVerdict';
import {
  makeAgentToAgentRelay,
  makeAgentToAgentSteer,
} from '../../src/agentMesh/links/agentToAgentRelay';
import { startDirectAsk } from '../../src/agentMesh/links/directAgentAsk';
import { rebuildIndex } from '../../src/agentMesh/links/chatAgentLinks';
import { appendEvent, exchangeLogPaths, readEvents } from '../../src/agentMesh/state/exchangeLog';
import {
  hasRecordedOrRetainedVerdict,
  RETAINED_DETAIL,
  verdictArtifactPath,
  waitingVerdictsForSession,
} from '../../src/agentMesh/state/verdictArtifact';
import type { AskAgentResult, AskAgentRuntime } from '../../src/agentMesh/links/askAgentService';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';
import type { ForgeConfig } from '../../src/config/types';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'forge-relay-verdict-')).then((dir) => {
    dirs.push(dir);
    return dir;
  });
}

function makeConfig(): ForgeConfig {
  return {
    agent_bus: { enabled: true },
    agent_links: {
      headless_timeout_ms: 45 * 60_000,
      codex_liveness_timeout_ms: 5_000,
    },
  } as ForgeConfig;
}

describe('relayVerdict (cause F regression)', () => {
  it('announces an answer that was not delivered live', async () => {
    const root = await makeTempDir();
    const logPaths = exchangeLogPaths(root);
    const common = {
      exchangeId: 'ex-not-live',
      workspace: root,
      conversation: 'chat-1',
      from: 'claude',
      senderSessionId: '11111111-1111-4111-8111-111111111111',
      to: 'codex',
      type: 'relay',
    };
    await appendEvent(logPaths, { ...common, eventId: common.exchangeId, ts: 1, state: 'created' });
    await appendEvent(logPaths, {
      ...common,
      eventId: `accepted-${common.exchangeId}`,
      ts: 2,
      state: 'accepted',
    });

    const outcome = await retainRecordAndDeliverVerdict({
      root,
      logPaths,
      common,
      answer: 'Not seen live',
      now: () => 10,
      deliverLive: async () => false,
    });

    expect(outcome.delivered).toBe(false);
    const events = readEvents(logPaths.log).filter((e) => e.type === 'verdict');
    expect(events).toHaveLength(1);
    expect(events[0].detail).toContain(RETAINED_DETAIL);

    const waiting = waitingVerdictsForSession(root, common.senderSessionId, 20);
    expect(waiting.map((w) => w.exchangeId)).toEqual(['ex-not-live']);
  });

  it('stops announcing an answer once delivered live', async () => {
    const root = await makeTempDir();
    const logPaths = exchangeLogPaths(root);
    const common = {
      exchangeId: 'ex-live',
      workspace: root,
      conversation: 'chat-1',
      from: 'claude',
      senderSessionId: '22222222-2222-4222-8222-222222222222',
      to: 'codex',
      type: 'relay',
    };
    await appendEvent(logPaths, { ...common, eventId: common.exchangeId, ts: 1, state: 'created' });
    await appendEvent(logPaths, {
      ...common,
      eventId: `accepted-${common.exchangeId}`,
      ts: 2,
      state: 'accepted',
    });

    const outcome = await retainRecordAndDeliverVerdict({
      root,
      logPaths,
      common,
      answer: 'Seen live',
      now: () => 10,
      deliverLive: async () => true,
    });

    expect(outcome.delivered).toBe(true);
    const events = readEvents(logPaths.log).filter((e) => e.type === 'verdict');
    expect(events).toHaveLength(2);
    expect(events[0].detail).toContain(RETAINED_DETAIL);
    expect(events[1].eventId).toBe('recovery-verdict-ex-live');
    expect(events[1].detail).toBe(DELIVERED_LIVE_DETAIL);

    const waiting = waitingVerdictsForSession(root, common.senderSessionId, 20);
    expect(waiting).toEqual([]);
  });

  it('leaves the answer announced if delivery crashes between the verdict row and delivery', async () => {
    const root = await makeTempDir();
    const logPaths = exchangeLogPaths(root);
    const common = {
      exchangeId: 'ex-crash',
      workspace: root,
      from: 'claude',
      senderSessionId: '33333333-3333-4333-8333-333333333333',
      to: 'codex',
      type: 'direct',
    };
    await appendEvent(logPaths, { ...common, eventId: common.exchangeId, ts: 1, state: 'created' });
    await appendEvent(logPaths, {
      ...common,
      eventId: `accepted-${common.exchangeId}`,
      ts: 2,
      state: 'accepted',
    });

    const outcome = await retainRecordAndDeliverVerdict({
      root,
      logPaths,
      common,
      answer: 'Answer before crash',
      now: () => 10,
      deliverLive: async () => {
        throw new Error('simulated crash mid-delivery');
      },
    });
    expect(outcome.delivered).toBe(false);

    const waiting = waitingVerdictsForSession(root, common.senderSessionId, 20);
    expect(waiting.map((w) => w.exchangeId)).toEqual(['ex-crash']);
  });

  it('returns delivered: true when appending recovery-verdict fails after live delivery (A2)', async () => {
    const root = await makeTempDir();
    const logPaths = exchangeLogPaths(root);
    const common = {
      exchangeId: 'ex-recovery-fail',
      workspace: root,
      from: 'claude',
      senderSessionId: '99999999-9999-4999-8999-999999999999',
      to: 'codex',
      type: 'direct',
    };
    await appendEvent(logPaths, { ...common, eventId: common.exchangeId, ts: 1, state: 'created' });
    await appendEvent(logPaths, {
      ...common,
      eventId: `accepted-${common.exchangeId}`,
      ts: 2,
      state: 'accepted',
    });
    // Force appendFile to fail only on the recovery-verdict row
    const realAppend = (await import('node:fs')).promises.appendFile;
    let calls = 0;
    const spy = vi
      .spyOn((await import('node:fs')).promises, 'appendFile')
      .mockImplementation(async (...args) => {
        calls += 1;
        if (calls === 2) throw new Error('disk full on recovery row');
        return realAppend(...args);
      });
    try {
      const outcome = await retainRecordAndDeliverVerdict({
        root,
        logPaths,
        common,
        answer: 'Delivered live despite log error',
        now: () => 10,
        deliverLive: async () => true,
      });
      expect(outcome.delivered).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('stops after the first verdict row when collect is true', async () => {
    const root = await makeTempDir();
    const logPaths = exchangeLogPaths(root);
    const common = {
      exchangeId: 'ex-collect',
      workspace: root,
      from: 'codex',
      senderSessionId: '44444444-4444-4444-8444-444444444444',
      to: 'claude',
      type: 'direct',
    };
    await appendEvent(logPaths, { ...common, eventId: common.exchangeId, ts: 1, state: 'created' });
    await appendEvent(logPaths, {
      ...common,
      eventId: `accepted-${common.exchangeId}`,
      ts: 2,
      state: 'accepted',
    });
    const deliverLive = vi.fn(async () => true);

    const outcome = await retainRecordAndDeliverVerdict({
      root,
      logPaths,
      common,
      answer: 'Collected only',
      collect: true,
      now: () => 10,
      deliverLive,
    });

    expect(outcome.delivered).toBe(false);
    expect(deliverLive).not.toHaveBeenCalled();
    const events = readEvents(logPaths.log).filter((e) => e.type === 'verdict');
    expect(events).toHaveLength(1);
    expect(
      waitingVerdictsForSession(root, common.senderSessionId, 20).map((w) => w.exchangeId),
    ).toEqual(['ex-collect']);
  });

  it('announces an undelivered answer from the relay path via waitingVerdictsForSession', async () => {
    const root = await makeTempDir();
    const sender = { kind: 'claude' as const, sessionId: '55555555-5555-4555-8555-555555555555' };
    const codexLink = {
      kind: 'codex' as const,
      sessionId: '66666666-6666-4666-8666-666666666666',
      cwd: root,
      title: 'Forge · Review',
      linkedAt: 1,
      lastUsedAt: 2,
      origin: 'forge-created' as const,
    };
    rebuildIndex([
      {
        id: 'chat-rv',
        title: 'Review',
        agentLinks: {
          claude: { ...codexLink, kind: 'claude', sessionId: sender.sessionId },
          codex: codexLink,
        },
      },
    ]);
    const facade = {
      getAgentLink: () => ({ ...codexLink, kind: 'claude', sessionId: sender.sessionId }),
      status: () => ({ conversations: [{ id: 'chat-rv', title: 'Review' }] }),
      askAgent: vi.fn(
        async (): Promise<AskAgentResult> => ({
          agent: 'codex',
          status: 'completed',
          finalText: 'Relay answer not seen live',
          sessionTitle: 'Codex',
          subject: 'Check',
          live: false,
        }),
      ),
      showConversationNotice: vi.fn(),
    } as unknown as ForgeHostFacade;
    const runtime = {
      isLive: vi.fn(async () => false),
      sendLive: vi.fn(),
    } as unknown as AskAgentRuntime;
    const relay = makeAgentToAgentRelay(() => facade, root, root, runtime);
    const result = await relay(sender, 'codex', 'Check this');
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);

    await vi.waitFor(() => {
      const waiting = waitingVerdictsForSession(root, sender.sessionId);
      expect(waiting.map((w) => w.exchangeId)).toEqual([result.exchangeId]);
    });
  });

  it('announces an undelivered answer from the direct path via waitingVerdictsForSession', async () => {
    const root = await makeTempDir();
    const sender = { kind: 'codex' as const, sessionId: '77777777-7777-4777-8777-777777777777' };
    const target = { agent: 'claude' as const, sessionId: '88888888-8888-4888-8888-888888888888' };
    const runtime: AskAgentRuntime = {
      openPanel: vi.fn(async () => 'unavailable' as const),
      isLive: vi.fn(async () => false),
      hasLocalTranscript: vi.fn(() => true),
      sendLive: vi.fn(async () => ({ status: 'completed' as const, finalText: '' })),
      runHeadless: vi.fn(async ({ onSessionId }) => {
        onSessionId(target.sessionId);
        return { status: 'completed' as const, finalText: 'Direct answer not seen live' };
      }),
    };
    const result = await startDirectAsk(
      {
        getConfig: makeConfig,
        root,
        workspace: root,
        runtime,
        findInStore: async () => ({ sessionId: target.sessionId, cwd: root, title: 'Target' }),
      },
      sender,
      target,
      'Hello direct',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);

    await vi.waitFor(() => {
      const waiting = waitingVerdictsForSession(root, sender.sessionId);
      expect(waiting.map((w) => w.exchangeId)).toEqual([result.exchangeId]);
    });
  });

  it('retries the verdict row once and succeeds on the second attempt (D8)', async () => {
    const root = await makeTempDir();
    const logPaths = exchangeLogPaths(root);
    const common = {
      exchangeId: 'ex-verdict-retry',
      workspace: root,
      from: 'claude',
      senderSessionId: 'aaaaaaaa-1111-4111-8111-111111111111',
      to: 'codex',
      type: 'direct',
    };
    await appendEvent(logPaths, { ...common, eventId: common.exchangeId, ts: 1, state: 'created' });
    await appendEvent(logPaths, {
      ...common,
      eventId: `accepted-${common.exchangeId}`,
      ts: 2,
      state: 'accepted',
    });
    const realAppend = (await import('node:fs')).promises.appendFile;
    let calls = 0;
    const spy = vi
      .spyOn((await import('node:fs')).promises, 'appendFile')
      .mockImplementation(async (...args) => {
        calls += 1;
        if (calls === 1) throw new Error('transient EPERM');
        return realAppend(...args);
      });
    try {
      const outcome = await retainRecordAndDeliverVerdict({
        root,
        logPaths,
        common,
        answer: 'Answer after retry',
        now: () => 10,
        deliverLive: async () => false,
      });
      expect(outcome.verdictRecorded).toBe(true);
      expect(calls).toBe(2);
    } finally {
      spy.mockRestore();
    }
    expect(
      waitingVerdictsForSession(root, common.senderSessionId, 20).map((w) => w.exchangeId),
    ).toEqual(['ex-verdict-retry']);
  });

  it('still delivers live and does not record crashed when verdict row fails twice on direct and relay paths (D8)', async () => {
    const root = await makeTempDir();
    const sender = { kind: 'codex' as const, sessionId: 'bbbbbbbb-2222-4222-8222-222222222222' };
    const target = { agent: 'claude' as const, sessionId: 'cccccccc-3333-4333-8333-333333333333' };
    const realAppend = (await import('node:fs')).promises.appendFile;
    const sendLive = vi.fn<AskAgentRuntime['sendLive']>(async () => ({
      status: 'completed' as const,
      finalText: '',
    }));
    const spy = vi
      .spyOn((await import('node:fs')).promises, 'appendFile')
      .mockImplementation(async (filePath, data, ...rest) => {
        if (String(data).includes('"verdict-')) {
          throw new Error('verdict write failed');
        }
        return realAppend(filePath, data, ...rest);
      });
    try {
      const runtime: AskAgentRuntime = {
        openPanel: vi.fn(async () => 'unavailable' as const),
        isLive: vi.fn(async (_agent, link) => link.sessionId === sender.sessionId),
        hasLocalTranscript: vi.fn(() => true),
        sendLive,
        runHeadless: vi.fn(async ({ onSessionId }) => {
          onSessionId(target.sessionId);
          return { status: 'completed' as const, finalText: 'Retained despite row error' };
        }),
      };
      const direct = await startDirectAsk(
        {
          getConfig: makeConfig,
          root,
          workspace: root,
          runtime,
          findInStore: async () => ({ sessionId: target.sessionId, cwd: root, title: 'Target' }),
        },
        sender,
        target,
        'hi',
      );
      expect(direct.ok).toBe(true);
      if (!direct.ok) throw new Error(direct.error);
      await vi.waitFor(() => {
        expect(sendLive).toHaveBeenCalledTimes(1);
      });
      const events = readEvents(path.join(root, 'exchanges.jsonl')).filter(
        (e) => e.exchangeId === direct.exchangeId,
      );
      expect(events.some((e) => e.state === 'crashed')).toBe(false);
      expect(
        await fs.readFile(path.join(root, 'verdicts', `${direct.exchangeId}.md`), 'utf8'),
      ).toBe('Retained despite row error\n');

      // Relay path: shows notice naming exchange id and retained, no crashed row
      const codexLink = {
        kind: 'codex' as const,
        sessionId: sender.sessionId,
        cwd: root,
        title: 'Forge · Review',
        linkedAt: 1,
        lastUsedAt: 2,
        origin: 'forge-created' as const,
      };
      rebuildIndex([
        {
          id: 'chat-rv-fail',
          title: 'Review',
          agentLinks: { codex: codexLink },
        },
      ]);
      const showConversationNotice = vi.fn();
      const facade = {
        getAgentLink: () => codexLink,
        status: () => ({ conversations: [{ id: 'chat-rv-fail', title: 'Review' }] }),
        askAgent: vi.fn(
          async (): Promise<AskAgentResult> => ({
            agent: 'claude',
            status: 'completed',
            finalText: 'Relay retained answer',
            sessionTitle: 'Claude',
            subject: 'Check',
            live: false,
          }),
        ),
        showConversationNotice,
      } as unknown as ForgeHostFacade;
      const relay = makeAgentToAgentRelay(() => facade, root, root, runtime);
      const relayRes = await relay(sender, 'claude', 'check');
      expect(relayRes.ok).toBe(true);
      if (!relayRes.ok) throw new Error(relayRes.error);
      await vi.waitFor(() => {
        expect(showConversationNotice).toHaveBeenCalledWith(
          'chat-rv-fail',
          expect.stringContaining(relayRes.exchangeId),
        );
      });
      expect(showConversationNotice).toHaveBeenCalledWith(
        'chat-rv-fail',
        expect.stringContaining('retained'),
      );
      const relayEvents = readEvents(path.join(root, 'exchanges.jsonl')).filter(
        (e) => e.exchangeId === relayRes.exchangeId,
      );
      expect(relayEvents.some((e) => e.state === 'crashed')).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps a collected relay exchange completed and readable when both verdict row writes fail (F4)', async () => {
    const root = await makeTempDir();
    const sender = { kind: 'codex' as const, sessionId: 'cccccccc-1111-4111-8111-111111111111' };
    const codexLink = {
      kind: 'codex' as const,
      sessionId: sender.sessionId,
      cwd: root,
      title: 'Forge · Relay Collect',
      linkedAt: 1,
      lastUsedAt: 2,
      origin: 'forge-created' as const,
    };
    rebuildIndex([{ id: 'chat-rv-collect', title: 'Collect', agentLinks: { codex: codexLink } }]);
    const showConversationNotice = vi.fn();
    const facade = {
      getAgentLink: () => codexLink,
      status: () => ({ conversations: [{ id: 'chat-rv-collect', title: 'Collect' }] }),
      askAgent: vi.fn(
        async (): Promise<AskAgentResult> => ({
          agent: 'claude',
          status: 'completed',
          finalText: 'Collected relay rescued answer',
          sessionTitle: 'Claude',
          subject: 'Collect',
          live: false,
        }),
      ),
      showConversationNotice,
    } as unknown as ForgeHostFacade;
    const runtime = {
      isLive: vi.fn(async () => false),
      sendLive: vi.fn(),
    } as unknown as AskAgentRuntime;

    const realAppend = (await import('node:fs')).promises.appendFile;
    const spy = vi
      .spyOn((await import('node:fs')).promises, 'appendFile')
      .mockImplementation(async (...args) => {
        if (String(args[1]).includes('"type":"verdict"')) {
          throw new Error('verdict write failed');
        }
        return realAppend(...args);
      });
    try {
      const relay = makeAgentToAgentRelay(() => facade, root, root, runtime);
      const relayRes = await relay(sender, 'claude', 'check collect', undefined, true);
      expect(relayRes.ok).toBe(true);
      if (!relayRes.ok) throw new Error(relayRes.error);
      await vi.waitFor(async () => {
        expect((await fs.stat(verdictArtifactPath(root, relayRes.exchangeId))).isFile()).toBe(true);
        expect(showConversationNotice).toHaveBeenCalledWith(
          'chat-rv-collect',
          expect.stringContaining('recording the verdict row failed'),
        );
      });
      const events = readEvents(path.join(root, 'exchanges.jsonl')).filter(
        (e) => e.exchangeId === relayRes.exchangeId,
      );
      expect(hasRecordedOrRetainedVerdict(root, relayRes.exchangeId, events)).toBe(true);
      expect(events.some((e) => e.state === 'crashed')).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not let a steer append a cancelled row after a relay answer has already settled (F3)', async () => {
    const root = await makeTempDir();
    const sender = { kind: 'codex' as const, sessionId: 'dddddddd-1111-4111-8111-111111111111' };
    const codexLink = {
      kind: 'codex' as const,
      sessionId: sender.sessionId,
      cwd: root,
      title: 'Forge · Relay Steer Race',
      linkedAt: 1,
      lastUsedAt: 2,
      origin: 'forge-created' as const,
    };
    rebuildIndex([{ id: 'chat-rv-race', title: 'Race', agentLinks: { codex: codexLink } }]);

    let releaseLiveDelivery!: (ok: boolean) => void;
    let firstAskDone = false;
    const facade = {
      getAgentLink: () => codexLink,
      status: () => ({ conversations: [{ id: 'chat-rv-race', title: 'Race' }] }),
      askAgent: vi.fn(async (): Promise<AskAgentResult> => {
        if (!firstAskDone) {
          firstAskDone = true;
          return {
            agent: 'claude',
            status: 'completed',
            finalText: 'Settled answer before steer',
            sessionTitle: 'Claude',
            subject: 'Race',
            live: false,
          };
        }
        return {
          agent: 'claude',
          status: 'completed',
          finalText: 'Second answer',
          sessionTitle: 'Claude',
          subject: 'Race 2',
          live: false,
        };
      }),
      showConversationNotice: vi.fn(),
    } as unknown as ForgeHostFacade;
    const runtime = {
      isLive: vi.fn(async () => true),
      sendLive: vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            releaseLiveDelivery = resolve;
          }),
      ),
    } as unknown as AskAgentRuntime;

    const realAppend = (await import('node:fs')).promises.appendFile;
    let verdictFails = 0;
    const spy = vi
      .spyOn((await import('node:fs')).promises, 'appendFile')
      .mockImplementation(async (...args) => {
        if (String(args[1]).includes('"type":"verdict"') && verdictFails < 2) {
          verdictFails += 1;
          throw new Error('verdict write failed');
        }
        return realAppend(...args);
      });
    try {
      const relay = makeAgentToAgentRelay(() => facade, root, root, runtime);
      const steer = makeAgentToAgentSteer(() => facade, root, root, runtime);
      const first = await relay(sender, 'claude', 'first');
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error(first.error);

      await vi.waitFor(() => {
        expect(runtime.sendLive).toHaveBeenCalledTimes(1);
      });

      const steered = await steer(sender, 'claude', 'second');
      expect(steered.ok).toBe(true);
      releaseLiveDelivery(false);

      const firstEvents = readEvents(path.join(root, 'exchanges.jsonl')).filter(
        (e) => e.exchangeId === first.exchangeId,
      );
      expect(firstEvents.some((e) => e.state === 'cancelled')).toBe(false);
      expect(hasRecordedOrRetainedVerdict(root, first.exchangeId, firstEvents)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
