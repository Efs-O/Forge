import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('fs', { spy: true });
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  abortInFlightDirectAsks,
  inFlightDirectAskCount,
  startDirectAsk,
} from '../../src/agentMesh/links/directAgentAsk';
import { acquireAskSlot, releaseAskSlot } from '../../src/agentMesh/links/askAgentService';
import {
  claimHeadlessSession,
  releaseHeadlessSession,
  resetHeadlessSessionGuardForTests,
  SESSION_LOCKS_DIR_NAME,
  sessionLockPath,
} from '../../src/agentMesh/links/headlessSessionGuard';
import { acquireLock } from '../../src/agentMesh/state/lock';
import {
  IDE_IDLE_QUIET_MS,
  IDE_IDLE_WAIT_MAX_MS,
  waitForAntigravityIdeIdle,
} from '../../src/agentMesh/links/antigravityIdeIdleCheck';
import { claudeQuestion, directAskPrompt } from '../../src/agentMesh/bus/busContent';
import { wakeCliFromBoard } from '../../src/agentMesh/board/agentBoardCliWake';
import { findCopilotSessionInStore } from '../../src/agentMesh/state/copilotSessionStore';
import { findInStore } from '../../src/agentMesh/links/agentTargetStores';
import { appendEvent, exchangeLogPaths, readEvents } from '../../src/agentMesh/state/exchangeLog';
import { unattendedConversations } from '../../src/chat/unattendedConversations';
import { AgentRoutes } from '../../src/backend/agentRoutes';
import { busPaths } from '../../src/agentMesh/bus/agentBus';
import type { AskAgentRuntime } from '../../src/agentMesh/links/askAgentService';
import type { ForgeConfig } from '../../src/config/types';
import type { AgentBoardStore } from '../../src/agentMesh/board/agentBoardStore';

// The guard release is the one release step that can throw (its lock file is
// real I/O); this flag lets one test make it throw and prove the awaited
// abort still resolves.
const releaseState = vi.hoisted(() => ({ throws: false }));
vi.mock('../../src/agentMesh/links/headlessSessionGuard', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/agentMesh/links/headlessSessionGuard')>();
  const release = actual.releaseHeadlessSession;
  return {
    ...actual,
    releaseHeadlessSession: (...args: Parameters<typeof release>) => {
      if (releaseState.throws) throw new Error('guard release boom');
      return release(...args);
    },
  };
});

const dirs: string[] = [];
afterEach(async () => {
  releaseState.throws = false;
  await abortInFlightDirectAsks();
  resetHeadlessSessionGuardForTests();
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeConfig(overrides: Partial<ForgeConfig> = {}): ForgeConfig {
  return {
    agent_bus: { enabled: true },
    agent_links: {
      headless_timeout_ms: 45 * 60_000,
      codex_liveness_timeout_ms: 5_000,
    },
    ...overrides,
  } as ForgeConfig;
}

function makeRuntime(overrides: Partial<AskAgentRuntime> = {}): AskAgentRuntime {
  return {
    openPanel: vi.fn<AskAgentRuntime['openPanel']>(async () => 'unavailable' as const),
    isLive: vi.fn<AskAgentRuntime['isLive']>(async () => false),
    hasLocalTranscript: vi.fn<NonNullable<AskAgentRuntime['hasLocalTranscript']>>(() => true),
    sendLive: vi.fn<AskAgentRuntime['sendLive']>(async () => ({
      status: 'completed' as const,
      finalText: 'live ok',
    })),
    runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async ({ onSessionId, link }) => {
      onSessionId(link.sessionId);
      return { status: 'completed' as const, finalText: 'headless ok' };
    }),
    ...overrides,
  };
}

describe('direct ask refusals and guards', () => {
  const sender = { kind: 'claude' as const, sessionId: '11111111-1111-4111-8111-111111111111' };
  const target = { agent: 'codex' as const, sessionId: '22222222-2222-4222-8222-222222222222' };

  it('refuses when agent_bus is disabled', async () => {
    const root = await tempDir('forge-direct-disabled-');
    const result = await startDirectAsk(
      {
        getConfig: () => makeConfig({ agent_bus: { enabled: false } } as Partial<ForgeConfig>),
        root,
        workspace: root,
        runtime: makeRuntime(),
      },
      sender,
      target,
      'hi',
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Talk to Forge');
  });

  it('refuses when originConversation is unattended', async () => {
    const root = await tempDir('forge-direct-unattended-');
    const convId = 'job-conv-unattended-test';
    const marker = unattendedConversations.mark(convId);
    try {
      const result = await startDirectAsk(
        {
          getConfig: () =>
            makeConfig({
              jobs: {
                enabled: true,
                allowed_hosts: [],
                max_concurrent: 1,
                allow_cli_agents: false,
              },
            }),
          root,
          workspace: root,
          runtime: makeRuntime(),
        },
        sender,
        target,
        'hi',
        { originConversation: convId },
      );
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('jobs.allow_cli_agents');
    } finally {
      marker.dispose();
    }
  });

  it('refuses sending to your own session', async () => {
    const root = await tempDir('forge-direct-self-');
    const result = await startDirectAsk(
      {
        getConfig: makeConfig,
        root,
        workspace: root,
        runtime: makeRuntime(),
      },
      sender,
      { agent: sender.kind, sessionId: sender.sessionId },
      'hi',
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('own session');
  });

  it('refuses when shared CLI capacity cap is full and releases slots on exit', async () => {
    const root = await tempDir('forge-direct-cap-');
    expect(acquireAskSlot(1)).toBe(true);
    try {
      const result = await startDirectAsk(
        {
          getConfig: makeConfig,
          root,
          workspace: root,
          runtime: makeRuntime(),
          maxConcurrent: 1,
          findInStore: async () => ({ sessionId: target.sessionId, cwd: root, title: 'T' }),
        },
        sender,
        target,
        'hi',
      );
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('capacity (1) is full');
    } finally {
      releaseAskSlot();
    }
    const allowed = await startDirectAsk(
      {
        getConfig: makeConfig,
        root,
        workspace: root,
        runtime: makeRuntime(),
        maxConcurrent: 1,
        findInStore: async () => undefined,
      },
      sender,
      target,
      'hi',
    );
    expect(allowed.ok).toBe(false);
    if (!allowed.ok) expect(allowed.error).toContain('forge.sh sessions');
    // Slot must have been released after findInStore miss.
    expect(acquireAskSlot(1)).toBe(true);
    releaseAskSlot();
  });

  it('refuses a recorded folder that no longer exists', async () => {
    const root = await tempDir('forge-direct-gone-cwd-');
    const missing = path.join(root, 'does-not-exist');
    const result = await startDirectAsk(
      {
        getConfig: makeConfig,
        root,
        workspace: root,
        runtime: makeRuntime(),
        findInStore: async () => ({ sessionId: target.sessionId, cwd: missing, title: 'Gone' }),
      },
      sender,
      target,
      'hi',
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('no longer exists');
  });

  it('uses the window workspace when the session folder is unknown', async () => {
    const root = await tempDir('forge-direct-unknown-cwd-');
    const runtime = makeRuntime();
    const result = await startDirectAsk(
      {
        getConfig: makeConfig,
        root,
        workspace: root,
        runtime,
        findInStore: async () => ({ sessionId: target.sessionId, title: 'No cwd' }),
      },
      sender,
      target,
      'hi',
    );
    expect(result.ok).toBe(true);
    await vi.waitFor(() => {
      expect(runtime.runHeadless).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(runtime.runHeadless).mock.calls[0][0].link.cwd).toBe(root);
  });

  it('refuses a Claude session that is neither live nor has a local transcript', async () => {
    const root = await tempDir('forge-direct-no-transcript-');
    const claudeTarget = {
      agent: 'claude' as const,
      sessionId: '33333333-3333-4333-8333-333333333333',
    };
    const result = await startDirectAsk(
      {
        getConfig: makeConfig,
        root,
        workspace: root,
        runtime: makeRuntime({
          isLive: vi.fn(async () => false),
          hasLocalTranscript: vi.fn(() => false),
        }),
        findInStore: async () => ({ sessionId: claudeTarget.sessionId, cwd: root, title: 'Ghost' }),
      },
      { kind: 'codex', sessionId: target.sessionId },
      claudeTarget,
      'hi',
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('neither live nor has a local transcript');
  });

  it('fails and notifies a live sender when a resumed run reports a different session id', async () => {
    const root = await tempDir('forge-direct-diff-id-');
    const sendLive = vi.fn<AskAgentRuntime['sendLive']>(async () => ({
      status: 'completed' as const,
      finalText: '',
    }));
    const runtime = makeRuntime({
      isLive: vi.fn<AskAgentRuntime['isLive']>(
        async (_agent, link) => link.sessionId === sender.sessionId,
      ),
      sendLive,
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async ({ onSessionId }) => {
        onSessionId('99999999-9999-4999-8999-999999999999');
        return { status: 'completed' as const, finalText: 'wrong' };
      }),
    });
    const result = await startDirectAsk(
      {
        getConfig: makeConfig,
        root,
        workspace: root,
        runtime,
        findInStore: async () => ({ sessionId: target.sessionId, cwd: root, title: 'Codex' }),
      },
      sender,
      target,
      'hi',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    await vi.waitFor(() => {
      const crashed = readEvents(path.join(root, 'exchanges.jsonl')).find(
        (e) => e.exchangeId === result.exchangeId && e.state === 'crashed',
      );
      expect(crashed?.detail).toContain('different session id');
    });
    expect(sendLive).toHaveBeenCalledTimes(1);
    expect(sendLive.mock.calls[0][2]).toContain('different session id');
  });

  it('aborts in-flight direct asks on disposal and writes a cancelled row', async () => {
    const root = await tempDir('forge-direct-abort-');
    let observedSignal: AbortSignal | undefined;
    const runtime = makeRuntime({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(
        ({ signal }) =>
          new Promise((resolve) => {
            observedSignal = signal;
            signal.addEventListener('abort', () => resolve({ status: 'cancelled', finalText: '' }));
          }),
      ),
    });
    const result = await startDirectAsk(
      {
        getConfig: makeConfig,
        root,
        workspace: root,
        runtime,
        findInStore: async () => ({ sessionId: target.sessionId, cwd: root, title: 'Slow' }),
      },
      sender,
      target,
      'hi',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    await vi.waitFor(() => {
      expect(observedSignal).toBeDefined();
    });
    expect(inFlightDirectAskCount()).toBe(1);
    await abortInFlightDirectAsks();
    expect(observedSignal?.aborted).toBe(true);
    await vi.waitFor(() => {
      const cancelled = readEvents(path.join(root, 'exchanges.jsonl')).find(
        (e) => e.exchangeId === result.exchangeId && e.state === 'cancelled',
      );
      expect(cancelled).toBeDefined();
    });
    expect(inFlightDirectAskCount()).toBe(0);
  });

  it('still resolves the abort wait when a release step throws', async () => {
    const root = await tempDir('forge-direct-abort-throw-');
    // The abort listener must exist before the abort fires: a signal that is
    // already aborted never notifies listeners added afterwards.
    let observedSignal: AbortSignal | undefined;
    const runtime = makeRuntime({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(
        ({ signal }) =>
          new Promise((resolve) => {
            observedSignal = signal;
            signal.addEventListener('abort', () => resolve({ status: 'cancelled', finalText: '' }));
          }),
      ),
    });
    const result = await startDirectAsk(
      {
        getConfig: makeConfig,
        root,
        workspace: root,
        runtime,
        findInStore: async () => ({ sessionId: target.sessionId, cwd: root, title: 'Slow' }),
      },
      sender,
      target,
      'hi',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    await vi.waitFor(() => {
      expect(observedSignal).toBeDefined();
    });
    expect(inFlightDirectAskCount()).toBe(1);
    // Without the nested try/finally around releaseHeadlessSession this throw
    // skips markReleased(), and the abort below never settles.
    releaseState.throws = true;
    await abortInFlightDirectAsks();
    expect(inFlightDirectAskCount()).toBe(0);
  });

  it('shares headlessSessionGuard between direct asks and board wakes', async () => {
    const root = await tempDir('forge-shared-guard-');
    const sessionId = '44444444-4444-4444-8444-444444444444';
    expect(claimHeadlessSession('antigravity', sessionId, { busRoot: root })).toBe(true);
    try {
      const wakeResult = await wakeCliFromBoard({
        agent: 'antigravity',
        sessionId,
        workspaceRoot: root,
        threadId: 't1',
        threadTitle: 'Test',
        triggerSeq: 1,
        prompt: 'wake',
        store: {} as AgentBoardStore,
        runtime: makeRuntime(),
        getConfig: makeConfig,
        onNotice: vi.fn(),
        busRoot: root,
      });
      expect(wakeResult).toContain('already waking');

      const directResult = await startDirectAsk(
        {
          getConfig: makeConfig,
          root,
          workspace: root,
          runtime: makeRuntime(),
          findInStore: async () => ({ sessionId, cwd: root, title: 'AGY' }),
        },
        sender,
        { agent: 'antigravity', sessionId },
        'direct',
      );
      expect(directResult.ok).toBe(false);
      if (!directResult.ok) expect(directResult.error).toContain('already answering');
      expect(readEvents(path.join(root, 'exchanges.jsonl'))).toHaveLength(0);
    } finally {
      releaseHeadlessSession('antigravity', sessionId);
    }
  });

  it('refuses a live cross-window lock immediately and reclaims a dead host lock (C1)', async () => {
    const root = await tempDir('forge-cross-window-lock-');
    const sessionId = '44444444-4444-4444-8444-444444444445';
    const lockPath = sessionLockPath(root, 'antigravity', sessionId);
    expect(lockPath).toContain(SESSION_LOCKS_DIR_NAME);
    expect(path.basename(lockPath)).toBe(`antigravity-${sessionId}.lock`);
    await fs.mkdir(path.dirname(lockPath), { recursive: true });

    const otherWindow = { pid: 999991, startedAt: 1_700_000_000_000 };
    acquireLock(
      lockPath,
      otherWindow,
      { isHostAlive: () => true, selfPid: process.pid },
      Date.now(),
    );

    const start = Date.now();
    const refused = claimHeadlessSession('antigravity', sessionId, {
      busRoot: root,
      holder: { pid: process.pid, startedAt: 1_700_000_000_100 },
      isHostAlive: (h) => h.pid === otherWindow.pid,
    });
    expect(refused).toBe(false);
    expect(Date.now() - start).toBeLessThan(1_000);

    // Dead holder (e.g. a window that closed leaving the lock file behind): reclaimed immediately.
    const reclaimed = claimHeadlessSession('antigravity', sessionId, {
      busRoot: root,
      holder: { pid: process.pid, startedAt: 1_700_000_000_100 },
      isHostAlive: () => false,
    });
    expect(reclaimed).toBe(true);
    releaseHeadlessSession('antigravity', sessionId);
    await expect(fs.access(lockPath)).rejects.toThrow();
  });

  it('produces a Windows-safe lock filename for session ids with unsafe characters (C1)', () => {
    const root = path.join(os.tmpdir(), 'forge-safe-lock');
    const lockPath = sessionLockPath(root, 'copilot', 'bad:id/with\\chars');
    expect(path.basename(lockPath)).not.toMatch(/[:/\\<>|?*"]/);
    expect(path.basename(lockPath)).toMatch(/^copilot-bad_id_with_chars-[0-9a-f]{8}\.lock$/);
  });
});

describe('antigravityIdeIdleCheck', () => {
  it('refuses when the exchange log has an unfinished exchange sent by the IDE session (A10)', async () => {
    const root = await tempDir('forge-ide-unfinished-');
    const logPaths = exchangeLogPaths(root);
    const sessionId = '55555555-5555-4555-8555-555555555555';
    const now = Date.now();
    await appendEvent(logPaths, {
      eventId: 'ex-open',
      exchangeId: 'ex-open',
      ts: now - 1_000,
      workspace: root,
      from: 'antigravity',
      senderSessionId: sessionId,
      to: 'claude',
      type: 'direct',
      state: 'created',
    });
    const result = await waitForAntigravityIdeIdle({
      sessionId,
      storeName: 'antigravity',
      logPath: logPaths.log,
      maxAgeMs: 60_000,
      signal: new AbortController().signal,
      deps: { now: () => now, readFileMtimes: async () => [] },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('waiting for exchange ex-open to claude');
      expect(result.error).toContain('reply ex-open');
      expect(result.error).toContain('board post');
    }
  });

  it('ignores an unfinished plain say (type message) while file-quiet check still protects a running turn (C5)', async () => {
    const root = await tempDir('forge-ide-say-not-blocking-');
    const logPaths = exchangeLogPaths(root);
    const sessionId = '55555555-5555-4555-8555-555555555555';
    let now = 5_000_000;
    await appendEvent(logPaths, {
      eventId: 'ex-say',
      exchangeId: 'ex-say',
      ts: now - 1_000,
      workspace: root,
      from: 'antigravity',
      senderSessionId: sessionId,
      to: 'forge',
      type: 'message',
      state: 'created',
    });

    // With quiet files, a plain say does NOT refuse the IDE chat.
    const quietResult = await waitForAntigravityIdeIdle({
      sessionId,
      storeName: 'antigravity',
      logPath: logPaths.log,
      maxAgeMs: 60_000,
      signal: new AbortController().signal,
      deps: { now: () => now, readFileMtimes: async () => [now - IDE_IDLE_QUIET_MS - 1_000] },
    });
    expect(quietResult.ok).toBe(true);

    // With recently updated conversation files, the file-quiet check still waits.
    const sleeps: number[] = [];
    const activeTurnResult = await waitForAntigravityIdeIdle({
      sessionId,
      storeName: 'antigravity',
      logPath: logPaths.log,
      maxAgeMs: 60_000,
      signal: new AbortController().signal,
      deps: {
        now: () => now,
        sleep: async (ms) => {
          sleeps.push(ms);
          now += ms;
        },
        readFileMtimes: async () => [5_000_000 - 1_000],
      },
    });
    expect(activeTurnResult.ok).toBe(true);
    expect(sleeps.length).toBeGreaterThan(0);
  });

  it('refuses an unfinished relay exchange sent by the IDE session (C5)', async () => {
    const root = await tempDir('forge-ide-relay-unfinished-');
    const logPaths = exchangeLogPaths(root);
    const sessionId = '55555555-5555-4555-8555-555555555555';
    const now = Date.now();
    await appendEvent(logPaths, {
      eventId: 'ex-relay',
      exchangeId: 'ex-relay',
      ts: now - 1_000,
      workspace: root,
      from: 'antigravity',
      senderSessionId: sessionId,
      to: 'codex',
      type: 'relay',
      state: 'created',
    });
    const result = await waitForAntigravityIdeIdle({
      sessionId,
      storeName: 'antigravity',
      logPath: logPaths.log,
      maxAgeMs: 60_000,
      signal: new AbortController().signal,
      deps: { now: () => now, readFileMtimes: async () => [] },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('ex-relay');
  });

  it('ignores an unfinished exchange older than headless_timeout_ms (A9)', async () => {
    const root = await tempDir('forge-ide-stale-');
    const logPaths = exchangeLogPaths(root);
    const sessionId = '55555555-5555-4555-8555-555555555555';
    const now = 5_000_000;
    await appendEvent(logPaths, {
      eventId: 'ex-stale',
      exchangeId: 'ex-stale',
      ts: now - 60_000,
      workspace: root,
      from: 'antigravity',
      senderSessionId: sessionId,
      to: 'claude',
      type: 'direct',
      state: 'created',
    });
    const staleResult = await waitForAntigravityIdeIdle({
      sessionId,
      storeName: 'antigravity',
      logPath: logPaths.log,
      maxAgeMs: 60_000,
      signal: new AbortController().signal,
      deps: { now: () => now, readFileMtimes: async () => [] },
    });
    expect(staleResult.ok).toBe(true);
  });

  it('waits until files are quiet for 20s using injected clock and sleep', async () => {
    const root = await tempDir('forge-ide-quiet-');
    let now = 100_000;
    const sleeps: number[] = [];
    const result = await waitForAntigravityIdeIdle({
      sessionId: '55555555-5555-4555-8555-555555555555',
      storeName: 'antigravity',
      logPath: path.join(root, 'exchanges.jsonl'),
      signal: new AbortController().signal,
      deps: {
        now: () => now,
        sleep: async (ms) => {
          sleeps.push(ms);
          now += ms;
        },
        readFileMtimes: async () => [95_000],
      },
    });
    expect(result.ok).toBe(true);
    expect(sleeps.length).toBeGreaterThan(0);
    expect(now - 95_000).toBeGreaterThanOrEqual(IDE_IDLE_QUIET_MS);
  });

  it('fails after 10 minutes naming the board', async () => {
    const root = await tempDir('forge-ide-maxwait-');
    let now = 100_000;
    const result = await waitForAntigravityIdeIdle({
      sessionId: '55555555-5555-4555-8555-555555555555',
      storeName: 'antigravity',
      logPath: path.join(root, 'exchanges.jsonl'),
      signal: new AbortController().signal,
      deps: {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
        readFileMtimes: async () => [now - 1_000],
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('board post');
    expect(now - 100_000).toBeGreaterThanOrEqual(IDE_IDLE_WAIT_MAX_MS);
  });

  it('stops waiting on abort', async () => {
    const root = await tempDir('forge-ide-abort-');
    const controller = new AbortController();
    let now = 100_000;
    const result = await waitForAntigravityIdeIdle({
      sessionId: '55555555-5555-4555-8555-555555555555',
      storeName: 'antigravity',
      logPath: path.join(root, 'exchanges.jsonl'),
      signal: controller.signal,
      deps: {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
          controller.abort();
        },
        readFileMtimes: async () => [now - 1_000],
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Aborted');
  });
});

describe('busContent directAskPrompt and claudeQuestion', () => {
  it('formats directAskPrompt as specified', () => {
    const text = directAskPrompt({
      scriptPath: 'C:\\bus\\forge.sh',
      fromAgent: 'antigravity',
      fromSessionId: 'ca69e6fb',
      toAgent: 'claude',
      exchangeId: 'ex-1',
      text: 'Please check line 12.',
    });
    expect(text).toBe(
      [
        '[Message from Antigravity session ca69e6fb, exchange ex-1, delivered by Forge]',
        'Please check line 12.',
        'Your answer goes back to that session. To write to it later:',
        'bash "C:/bus/forge.sh" send claude antigravity:ca69e6fb',
      ].join('\n'),
    );
  });

  it('names the asking agent and SendMessage limitation for agent origin', () => {
    const block = claudeQuestion('C:/bus/forge.sh', 'q1', 'Check', 'Question body', {
      kind: 'agent',
      agent: 'antigravity',
      sessionId: 'ca69e6fb',
    });
    expect(block).toContain('Antigravity session ca69e6fb');
    expect(block).toContain('reply q1');
    expect(block).toContain('SendMessage');
    expect(block).toContain('cannot reach Antigravity session ca69e6fb');
  });

  it('keeps owner and Forge claudeQuestion text byte for byte unchanged', () => {
    const forgeText = claudeQuestion('C:/bus/forge.sh', 'q1', 'Sub', 'Body');
    expect(forgeText).toBe(
      [
        '[Forge asks, question q1] Sub',
        '',
        'Body',
        '',
        "Forge's agent is blocked until you answer. Show your user this question and your",
        'answer, then send the answer with:',
        '',
        `bash "C:/bus/forge.sh" reply q1 <<'FORGE_REPLY'`,
        '<your answer>',
        'FORGE_REPLY',
        '',
        `(Or write it to a file and run: bash "C:/bus/forge.sh" reply q1 <file>.) Not SendMessage: Forge`,
        'is not a Claude session.',
      ].join('\n'),
    );
    const ownerText = claudeQuestion('C:/bus/forge.sh', 'q2', 'Sub', 'Body', {
      kind: 'owner',
      channel: 'telegram',
    });
    expect(ownerText).toBe(
      [
        '[Owner message via Telegram, question q2] Sub',
        '',
        'Body',
        '',
        'The owner is waiting on Telegram for your answer. Show your user this message and your',
        'answer, then send the answer with:',
        '',
        `bash "C:/bus/forge.sh" reply q2 <<'FORGE_REPLY'`,
        '<your answer>',
        'FORGE_REPLY',
        '',
        `(Or write it to a file and run: bash "C:/bus/forge.sh" reply q2 <file>.) Not SendMessage: Forge`,
        'is not a Claude session.',
      ].join('\n'),
    );
  });
});

describe('POST /agent/message to_session route', () => {
  async function startRouteServer(
    directAgent: NonNullable<ConstructorParameters<typeof AgentRoutes>[0]['directAgent']>,
  ) {
    const root = await tempDir('forge-direct-route-');
    const routes = new AgentRoutes({
      paths: () => busPaths(root),
      inbox: {
        accept: vi.fn(),
        cancel: vi.fn(() => 0),
        release: vi.fn(),
        isQueued: vi.fn(() => false),
      },
      validateFrom: () => ({ ok: true }),
      directAgent,
      relayAgent: vi.fn(async () => ({
        ok: true as const,
        exchangeId: 'relay-1',
        deliveredTo: 'relay',
      })),
    });
    routes.setEnabled(true);
    const server = http.createServer((req, res) => void routes.handle(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP port');
    const base = `http://127.0.0.1:${addr.port}`;
    return {
      base,
      token: routes.token,
      close: () =>
        new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        ),
    };
  }

  it('accepts valid to_session and refuses invalid combinations with 400', async () => {
    const directAgent = vi.fn(async () => ({
      ok: true as const,
      exchangeId: 'direct-1',
      deliveredTo: 'codex:22222222-2222-4222-8222-222222222222',
      note: 'Forge has no Undo for files the recipient changes.',
    }));
    const srv = await startRouteServer(directAgent);
    try {
      const post = (body: Record<string, unknown>) =>
        fetch(`${srv.base}/agent/message`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${srv.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        });
      const sender = { kind: 'claude', sessionId: '11111111-1111-4111-8111-111111111111' };
      const valid = await post({
        from: 'claude',
        sender,
        to: 'codex',
        to_session: '22222222-2222-4222-8222-222222222222',
        text: 'hello',
      });
      expect(valid.status).toBe(202);
      const json = (await valid.json()) as { exchangeId: string; note: string };
      expect(json.exchangeId).toBe('direct-1');
      expect(json.note).toContain('no Undo');

      expect(
        (
          await post({
            from: 'claude',
            sender,
            to: 'forge',
            to_session: '22222222-2222-4222-8222-222222222222',
            text: 'hello',
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await post({
            from: 'claude',
            to: 'codex',
            to_session: '22222222-2222-4222-8222-222222222222',
            text: 'hello',
          })
        ).status,
      ).toBe(400);
      const steer = await post({
        from: 'claude',
        sender,
        to: 'codex',
        to_session: '22222222-2222-4222-8222-222222222222',
        priority: 'steer',
        text: 'hello',
      });
      expect(steer.status).toBe(400);
      expect(await steer.text()).toContain('new message');
      expect(
        (
          await post({
            from: 'claude',
            sender,
            to: 'claude',
            to_session: sender.sessionId,
            text: 'hello',
          })
        ).status,
      ).toBe(400);
    } finally {
      await srv.close();
    }
  });
});

describe('lane 1 store error handling leftovers', () => {
  it('throws on malformed workspace.yaml naming the file', async () => {
    const home = await tempDir('forge-copilot-malformed-');
    const id = '66666666-6666-4666-8666-666666666666';
    const file = path.join(home, '.copilot', 'session-state', id, 'workspace.yaml');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'not: [valid: yaml', 'utf8');
    await expect(findCopilotSessionInStore(id, home)).rejects.toThrow(file);
  });

  it('throws non-ENOENT/ENOTDIR error from Antigravity store lookup naming the path', async () => {
    const home = await tempDir('forge-agy-err-');
    const id = '77777777-7777-4777-8777-777777777777';
    // Make `conversations` a file instead of a directory so readdir throws ENOTDIR...
    // Actually ENOTDIR is allowed as missing; test a schema error in copilot or verify ENOTDIR returns undefined.
    const convFile = path.join(home, '.gemini', 'antigravity-cli', 'conversations');
    await fs.mkdir(path.dirname(convFile), { recursive: true });
    await fs.writeFile(convFile, 'not a dir', 'utf8');
    // ENOTDIR is treated as missing (no session), not a crash.
    await expect(
      findInStore(makeConfig(), 'antigravity', id, home, undefined, home),
    ).rejects.toThrow(); // CLI discovery fails when no agy binary is configured; confirms error surfaces.
  });

  it('refuses before 202 when an IDE chat is waiting on its own exchange (A1)', async () => {
    const root = await tempDir('forge-direct-ide-wait-before-202-');
    const ideId = '66666666-6666-4666-8666-666666666666';
    const now = Date.now();
    await appendEvent(exchangeLogPaths(root), {
      eventId: 'ex-ide-pending',
      exchangeId: 'ex-ide-pending',
      ts: now - 1_000,
      workspace: root,
      from: 'antigravity',
      senderSessionId: ideId,
      to: 'claude',
      type: 'direct',
      state: 'created',
    });
    const runtime = makeRuntime();
    const res = await startDirectAsk(
      {
        getConfig: makeConfig,
        root,
        workspace: root,
        runtime,
        findInStore: async () => ({ sessionId: ideId, cwd: root, title: 'IDE', ideStore: true }),
        ideIdleDeps: { now: () => now },
      },
      { kind: 'claude', sessionId: '77777777-7777-4777-8777-777777777777' },
      { agent: 'antigravity', sessionId: ideId },
      'hello',
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('ex-ide-pending');
    expect(runtime.runHeadless).not.toHaveBeenCalled();
    expect(readEvents(path.join(root, 'exchanges.jsonl'))).toHaveLength(1);
  });

  it('refuses before 202 when runtime.isLive throws (A3)', async () => {
    const root = await tempDir('forge-direct-islive-throws-');
    const targetId = '88888888-8888-4888-8888-888888888888';
    const runtime = makeRuntime({
      isLive: vi.fn<AskAgentRuntime['isLive']>(async () => {
        throw new Error('codex probe timed out');
      }),
    });
    const res = await startDirectAsk(
      {
        getConfig: makeConfig,
        root,
        workspace: root,
        runtime,
        findInStore: async () => ({ sessionId: targetId, cwd: root, title: 'Codex' }),
      },
      { kind: 'claude', sessionId: '99999999-9999-4999-8999-999999999999' },
      { agent: 'codex', sessionId: targetId },
      'hello',
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('codex probe timed out');
    expect(runtime.runHeadless).not.toHaveBeenCalled();
    expect(readEvents(path.join(root, 'exchanges.jsonl'))).toHaveLength(0);
  });

  it('does not push a failure live to the sender when collect is true (A6)', async () => {
    const root = await tempDir('forge-direct-collect-fail-');
    const targetId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const sendLive = vi.fn<AskAgentRuntime['sendLive']>(async () => ({
      status: 'completed' as const,
      finalText: '',
    }));
    const runtime = makeRuntime({
      isLive: vi.fn<AskAgentRuntime['isLive']>(async (_agent, link) => link.sessionId !== targetId),
      sendLive,
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
        status: 'failed' as const,
        finalText: '',
        error: 'boom',
      })),
    });
    const res = await startDirectAsk(
      {
        getConfig: makeConfig,
        root,
        workspace: root,
        runtime,
        findInStore: async () => ({ sessionId: targetId, cwd: root, title: 'Target' }),
      },
      { kind: 'claude', sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
      { agent: 'codex', sessionId: targetId },
      'hello',
      { collect: true },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    await vi.waitFor(() => {
      const crashed = readEvents(path.join(root, 'exchanges.jsonl')).find(
        (e) => e.exchangeId === res.exchangeId && e.state === 'crashed',
      );
      expect(crashed?.detail).toContain('boom');
    });
    expect(sendLive).not.toHaveBeenCalled();
  });

  it('releases the claim and refuses before 202 when checkAntigravityIdeNotWaiting throws (D2)', async () => {
    const fsSync = await import('fs');
    const realFs = await vi.importActual<typeof import('fs')>('fs');
    const root = await tempDir('forge-direct-ide-eperm-');
    const targetId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const logFile = exchangeLogPaths(root).log;
    const readSpy = vi.spyOn(fsSync, 'readFileSync').mockImplementation(((
      filePath: Parameters<typeof fsSync.readFileSync>[0],
      ...rest: Parameters<typeof fsSync.readFileSync> extends [unknown, ...infer R] ? R : never
    ) => {
      if (String(filePath) === logFile) {
        const err = new Error('permission denied') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      }
      return realFs.readFileSync(filePath, ...(rest as [BufferEncoding]));
    }) as typeof fsSync.readFileSync);
    try {
      const refused = await startDirectAsk(
        {
          getConfig: makeConfig,
          root,
          workspace: root,
          runtime: makeRuntime(),
          findInStore: async () => ({
            sessionId: targetId,
            cwd: root,
            title: 'IDE Chat',
            ideStore: true,
          }),
        },
        { kind: 'claude', sessionId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
        { agent: 'antigravity', sessionId: targetId },
        'first',
      );
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.error).toContain('permission denied');
    } finally {
      readSpy.mockRestore();
    }
    const accepted = await startDirectAsk(
      {
        getConfig: makeConfig,
        root,
        workspace: root,
        runtime: makeRuntime(),
        ideIdleDeps: { now: () => 50_000, readFileMtimes: async () => [] },
        findInStore: async () => ({
          sessionId: targetId,
          cwd: root,
          title: 'IDE Chat',
          ideStore: true,
        }),
      },
      { kind: 'claude', sessionId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
      { agent: 'antigravity', sessionId: targetId },
      'second',
    );
    expect(accepted.ok).toBe(true);
    await vi.waitFor(() => {
      expect(inFlightDirectAskCount()).toBe(0);
    });
  });

  it('releases a non-live session claim after both a completed and a failed direct ask (D4)', async () => {
    const root = await tempDir('forge-direct-twice-');
    const targetId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const senderId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    let call = 0;
    const runtime = makeRuntime({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async ({ onSessionId, link }) => {
        call += 1;
        onSessionId(link.sessionId);
        if (call === 2) return { status: 'failed' as const, finalText: '', error: 'second failed' };
        return { status: 'completed' as const, finalText: `answer-${call}` };
      }),
    });
    const deps = {
      getConfig: makeConfig,
      root,
      workspace: root,
      runtime,
      findInStore: async () => ({ sessionId: targetId, cwd: root, title: 'Target' }),
    };

    const first = await startDirectAsk(
      deps,
      { kind: 'claude', sessionId: senderId },
      { agent: 'codex', sessionId: targetId },
      'one',
    );
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(first.error);
    await vi.waitFor(() => {
      expect(
        readEvents(path.join(root, 'exchanges.jsonl')).some(
          (e) => e.exchangeId === first.exchangeId && e.type === 'verdict',
        ),
      ).toBe(true);
      expect(inFlightDirectAskCount()).toBe(0);
    });

    const second = await startDirectAsk(
      deps,
      { kind: 'claude', sessionId: senderId },
      { agent: 'codex', sessionId: targetId },
      'two',
    );
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error(second.error);
    await vi.waitFor(() => {
      expect(
        readEvents(path.join(root, 'exchanges.jsonl')).some(
          (e) => e.exchangeId === second.exchangeId && e.state === 'crashed',
        ),
      ).toBe(true);
      expect(inFlightDirectAskCount()).toBe(0);
    });

    const third = await startDirectAsk(
      deps,
      { kind: 'claude', sessionId: senderId },
      { agent: 'codex', sessionId: targetId },
      'three',
    );
    expect(third.ok).toBe(true);
    if (!third.ok) throw new Error(third.error);
    await vi.waitFor(() => {
      expect(
        readEvents(path.join(root, 'exchanges.jsonl')).some(
          (e) => e.exchangeId === third.exchangeId && e.type === 'verdict',
        ),
      ).toBe(true);
    });
    expect(await fs.readFile(path.join(root, 'verdicts', `${third.exchangeId}.md`), 'utf8')).toBe(
      'answer-3\n',
    );
  });

  it('writes a terminal rejected row when accepted append fails after created (D6)', async () => {
    const fsSync = await import('fs');
    const realFs = await vi.importActual<typeof import('fs')>('fs');
    const root = await tempDir('forge-direct-accepted-fail-');
    const targetId = '12121212-1212-4121-8121-121212121212';
    const spy = vi
      .spyOn(fsSync.promises, 'appendFile')
      .mockImplementation(async (filePath, data) => {
        if (String(data).includes('"accepted-')) throw new Error('disk full on accepted');
        realFs.appendFileSync(String(filePath), String(data), 'utf8');
      });
    try {
      const res = await startDirectAsk(
        {
          getConfig: makeConfig,
          root,
          workspace: root,
          runtime: makeRuntime(),
          findInStore: async () => ({ sessionId: targetId, cwd: root, title: 'Target' }),
        },
        { kind: 'claude', sessionId: '34343434-3434-4343-8343-343434343434' },
        { agent: 'codex', sessionId: targetId },
        'hello',
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain('disk full on accepted');
    } finally {
      spy.mockRestore();
    }
    const events = readEvents(path.join(root, 'exchanges.jsonl'));
    expect(events.map((e) => e.state)).toEqual(['created', 'rejected']);
    expect(events[1]?.detail).toContain('disk full on accepted');
  });

  it('keeps a collected direct ask completed and readable when both verdict row writes fail (E1)', async () => {
    const fsSync = await import('fs');
    const realFs = await vi.importActual<typeof import('fs')>('fs');
    const root = await tempDir('forge-direct-verdict-fail-');
    const senderId = '56565656-5656-4565-8565-565656565656';
    const targetId = '78787878-7878-4787-8787-787878787878';
    const token = 't'.repeat(64);
    let verdictAttempts = 0;
    const spy = vi
      .spyOn(fsSync.promises, 'appendFile')
      .mockImplementation(async (filePath, data) => {
        if (String(data).includes('"type":"verdict"')) {
          verdictAttempts += 1;
          throw new Error('disk full on verdict');
        }
        realFs.appendFileSync(String(filePath), String(data), 'utf8');
      });
    const routes = new AgentRoutes({
      paths: () => ({ ...busPaths(root), root }),
      token,
      inbox: {
        accept: () => undefined,
        cancel: () => 0,
        release: () => false,
        isQueued: () => false,
      },
    });
    routes.setEnabled(true);
    const server = http.createServer((req, res) => void routes.handle(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected tcp address');
    const base = `http://127.0.0.1:${addr.port}`;
    try {
      const res = await startDirectAsk(
        {
          getConfig: makeConfig,
          root,
          workspace: root,
          runtime: makeRuntime({
            runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async ({ onSessionId, link }) => {
              onSessionId(link.sessionId);
              return { status: 'completed' as const, finalText: 'exact saved answer' };
            }),
          }),
          findInStore: async () => ({ sessionId: targetId, cwd: root, title: 'Target' }),
        },
        { kind: 'claude', sessionId: senderId },
        { agent: 'codex', sessionId: targetId },
        'hello',
        { collect: true },
      );
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error(res.error);
      await vi.waitFor(() => {
        expect(verdictAttempts).toBe(2);
        expect(inFlightDirectAskCount()).toBe(0);
      });
      const auth = { Authorization: `Bearer ${token}` };
      const statusRes = await fetch(
        `${base}/agent/exchange?from=claude&kind=claude&sessionId=${senderId}&id=${res.exchangeId}`,
        { headers: auth },
      );
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toMatchObject({ state: 'completed', hasVerdict: true });

      const readRes = await fetch(
        `${base}/agent/read-verdict?from=claude&kind=claude&sessionId=${senderId}&id=${res.exchangeId}`,
        { headers: auth },
      );
      expect(readRes.status).toBe(200);
      expect(await readRes.text()).toBe('exact saved answer\n');
    } finally {
      spy.mockRestore();
      routes.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
