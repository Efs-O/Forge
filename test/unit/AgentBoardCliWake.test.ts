import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('fs', { spy: true });
import { AgentBoardStore, type AgentBoardEvent } from '../../src/agentMesh/board/agentBoardStore';
import {
  createBoardCliWaker,
  resetBoardCliWakeForTests,
  wakeCliFromBoard,
  type BoardCliWakeOptions,
} from '../../src/agentMesh/board/agentBoardCliWake';
import type {
  AskAgentRunResult,
  AskAgentRuntime,
} from '../../src/agentMesh/links/liveSessionDelivery';
import type { ForgeConfig } from '../../src/config/types';
import { getLogger } from '../../src/util/logger';

/** Let the detached wake chain settle: every step is a microtask, so one macrotask turn drains it all. */
const flushTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const getConfig = (): ForgeConfig => ({ agent_bus: { enabled: true } }) as ForgeConfig;

let tempRoot: string;
let store: AgentBoardStore;

function makeRuntime(
  options: { live?: boolean; headless?: () => Promise<AskAgentRunResult> } = {},
): AskAgentRuntime & {
  isLive: ReturnType<typeof vi.fn>;
  sendLive: ReturnType<typeof vi.fn>;
  runHeadless: ReturnType<typeof vi.fn>;
} {
  const isLive = vi.fn(async () => options.live === true);
  const sendLive = vi.fn(async () => ({ status: 'completed' as const, finalText: '' }));
  const runHeadless = vi.fn(() =>
    options.headless
      ? options.headless()
      : Promise.resolve({ status: 'completed' as const, finalText: 'cli reply' }),
  );
  return {
    openPanel: async () => 'unavailable',
    isLive,
    hasLocalTranscript: () => true,
    sendLive,
    runHeadless,
  };
}

function wakeOptions(overrides: Partial<BoardCliWakeOptions> = {}): BoardCliWakeOptions {
  return {
    agent: 'antigravity',
    sessionId: 'sess-1',
    workspaceRoot: '/repo',
    threadId: 'thread-1',
    threadTitle: 'Wake thread',
    triggerSeq: 1,
    prompt: 'wake prompt',
    store,
    runtime: makeRuntime(),
    getConfig,
    onNotice: vi.fn(),
    findInStore: async (_agent, sessionId) => ({ sessionId, title: sessionId }),
    busRoot: tempRoot,
    ...overrides,
  };
}

async function seedThread(): Promise<void> {
  await store.append({
    threadId: 'thread-1',
    kind: 'start',
    title: 'Wake thread',
    body: 'Start',
    from: { kind: 'owner', id: 'owner', name: 'owner' },
  });
}

const threadEvents = (): AgentBoardEvent[] => store.readThread('thread-1')?.events ?? [];

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-cli-wake-'));
  store = new AgentBoardStore({ root: tempRoot, board: '/repo' });
});

afterEach(() => {
  resetBoardCliWakeForTests();
  vi.restoreAllMocks();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('wakeCliFromBoard', () => {
  it('delivers to a live session over a complete link and releases the guard', async () => {
    await seedThread();
    const runtime = makeRuntime({ live: true });
    expect(await wakeCliFromBoard(wakeOptions({ runtime }))).toBe('woken (live)');
    expect(runtime.runHeadless).not.toHaveBeenCalled();
    const [agent, link, prompt, signal] = runtime.sendLive.mock.calls[0];
    expect(agent).toBe('antigravity');
    expect({
      kind: link.kind,
      sessionId: link.sessionId,
      cwd: link.cwd,
      title: link.title,
      origin: link.origin,
      linkedAt: typeof link.linkedAt,
      lastUsedAt: typeof link.lastUsedAt,
    }).toEqual({
      kind: 'antigravity',
      sessionId: 'sess-1',
      cwd: '/repo',
      title: 'antigravity board session',
      origin: 'first-inbound',
      linkedAt: 'number',
      lastUsedAt: 'number',
    });
    expect(prompt).toBe('wake prompt');
    expect(signal).toBeInstanceOf(AbortSignal);
    // The guard is released after a live wake: the same session can be woken again.
    expect(await wakeCliFromBoard(wakeOptions({ runtime }))).toBe('woken (live)');
    expect(runtime.sendLive).toHaveBeenCalledTimes(2);
  });

  it('falls back to a detached headless turn when the live session did not accept', async () => {
    await seedThread();
    const runtime = makeRuntime({ live: true });
    runtime.sendLive.mockImplementation(async () => ({
      status: 'failed' as const,
      finalText: '',
      error: 'session gone',
    }));
    expect(await wakeCliFromBoard(wakeOptions({ runtime }))).toBe(
      'waking antigravity in background…',
    );
    await vi.waitFor(() => expect(runtime.runHeadless).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(threadEvents()).toHaveLength(2));
  });

  it('uses recorded ideStore for Antigravity without calling findInStore', async () => {
    await seedThread();
    const findInStore = vi.fn(async () => ({ sessionId: 'sess-1', title: 'cli' }));
    const ideStore = (): ForgeConfig =>
      ({ agent_bus: { enabled: true, antigravity_ide_store: 'my-ide-store' } }) as ForgeConfig;

    const cliRecorded = makeRuntime();
    await wakeCliFromBoard(
      wakeOptions({
        runtime: cliRecorded,
        getConfig: ideStore,
        findInStore,
        findRecordedSession: () => ({
          agent: 'antigravity',
          sessionId: 'sess-1',
          cwd: '/repo',
          title: 'cli task',
          origin: 'new_task',
          createdAt: 1,
          lastUsedAt: 1,
        }),
      }),
    );
    await flushTurn();
    expect(findInStore).not.toHaveBeenCalled();
    expect(cliRecorded.runHeadless.mock.calls[0]?.[0]).not.toHaveProperty('appDataDir');

    const ideRecorded = makeRuntime();
    await wakeCliFromBoard(
      wakeOptions({
        runtime: ideRecorded,
        sessionId: 'sess-2',
        getConfig: ideStore,
        findInStore,
        findRecordedSession: () => ({
          agent: 'antigravity',
          sessionId: 'sess-2',
          cwd: '/repo',
          title: 'ide task',
          origin: 'linked',
          ideStore: true,
          createdAt: 1,
          lastUsedAt: 1,
        }),
      }),
    );
    await vi.waitFor(() => {
      expect(findInStore).not.toHaveBeenCalled();
      expect(ideRecorded.runHeadless.mock.calls[0]?.[0]).toMatchObject({
        appDataDir: 'my-ide-store',
      });
    });
  });

  it('uses findInStore for unrecorded Antigravity: omits appDataDir when in CLI store, else uses IDE store', async () => {
    await seedThread();
    const ideStore = (): ForgeConfig =>
      ({ agent_bus: { enabled: true, antigravity_ide_store: 'my-ide-store' } }) as ForgeConfig;
    const cliFound = makeRuntime();
    const findInStore = vi.fn(async () => ({ sessionId: 'sess-1', title: 'cli' }));
    await wakeCliFromBoard(wakeOptions({ runtime: cliFound, getConfig: ideStore, findInStore }));
    await flushTurn();
    expect(findInStore).toHaveBeenCalledWith(
      'antigravity',
      'sess-1',
      '/repo',
      expect.any(AbortSignal),
    );
    expect(cliFound.runHeadless.mock.calls[0]?.[0]).not.toHaveProperty('appDataDir');

    // A chat found only by the conversation file check (no cwd, title === id) still wakes in its store.
    const ideFileHit = makeRuntime();
    await wakeCliFromBoard(
      wakeOptions({
        runtime: ideFileHit,
        sessionId: 'sess-ide-file',
        getConfig: ideStore,
        findInStore: async () => ({
          sessionId: 'sess-ide-file',
          title: 'sess-ide-file',
          ideStore: true,
        }),
      }),
    );
    await vi.waitFor(() =>
      expect(ideFileHit.runHeadless.mock.calls[0]?.[0]).toMatchObject({
        appDataDir: 'my-ide-store',
      }),
    );
  });

  it('reports session not found and skips runHeadless when findInStore returns undefined', async () => {
    await seedThread();
    const runtime = makeRuntime();
    const onNotice = vi.fn();
    await wakeCliFromBoard(
      wakeOptions({
        runtime,
        sessionId: 'missing-id',
        onNotice,
        findInStore: async () => undefined,
      }),
    );
    await vi.waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith(
        'board: antigravity session not found: missing-id; the post is on the board but nothing was delivered.',
      ),
    );
    expect(runtime.runHeadless).not.toHaveBeenCalled();
  });

  it('passes the configured Antigravity IDE store, and no appDataDir to any other agent', async () => {
    await seedThread();
    const claude = makeRuntime();
    await wakeCliFromBoard(wakeOptions({ runtime: claude, agent: 'claude', sessionId: 'c-1' }));
    await flushTurn();
    expect(claude.runHeadless.mock.calls[0]?.[0]).not.toHaveProperty('appDataDir');
    const antigravity = makeRuntime();
    const ideStore = (): ForgeConfig =>
      ({ agent_bus: { enabled: true, antigravity_ide_store: 'my-ide-store' } }) as ForgeConfig;
    await wakeCliFromBoard(
      wakeOptions({
        runtime: antigravity,
        getConfig: ideStore,
        findInStore: async () => ({ sessionId: 'sess-1', title: 'ide', ideStore: true }),
      }),
    );
    await vi.waitFor(() => {
      expect(antigravity.runHeadless.mock.calls[0]?.[0]).toMatchObject({
        appDataDir: 'my-ide-store',
        sessionTitle: 'antigravity board session',
      });
      expect(typeof antigravity.runHeadless.mock.calls[0]?.[0]?.onSessionId).toBe('function');
    });
  });

  it('appends the headless reply to the open thread, addressed to the owner', async () => {
    await seedThread();
    const runtime = makeRuntime({
      headless: async () => ({ status: 'completed' as const, finalText: 'cli reply text' }),
    });
    const onNotice = vi.fn();
    expect(await wakeCliFromBoard(wakeOptions({ runtime, onNotice }))).toBe(
      'waking antigravity in background…',
    );
    expect(onNotice).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(threadEvents()).toHaveLength(2));
    expect(threadEvents()[1]).toMatchObject({
      kind: 'post',
      threadId: 'thread-1',
      from: { kind: 'cli_agent', id: 'antigravity:sess-1', name: 'antigravity' },
      to: 'owner',
      body: 'cli reply text',
    });
  });

  it('does not append when the session already posted after the trigger', async () => {
    await seedThread();
    await store.append({
      threadId: 'thread-1',
      kind: 'post',
      body: 'agent answer',
      from: { kind: 'cli_agent', id: 'antigravity:sess-1', name: 'antigravity' },
      ts: 50,
    });
    const runtime = makeRuntime();
    const onNotice = vi.fn();
    await wakeCliFromBoard(wakeOptions({ runtime, onNotice }));
    await flushTurn();
    expect(threadEvents()).toHaveLength(2);
    expect(threadEvents()[1]).toMatchObject({ body: 'agent answer' });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('does not append to a closed thread', async () => {
    await seedThread();
    await store.append({
      threadId: 'thread-1',
      kind: 'close',
      from: { kind: 'owner', id: 'owner', name: 'owner' },
    });
    const runtime = makeRuntime();
    const onNotice = vi.fn();
    await wakeCliFromBoard(wakeOptions({ runtime, onNotice }));
    await flushTurn();
    expect(threadEvents()).toHaveLength(2);
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('keeps a reply of exactly the 16000-character limit whole', async () => {
    await seedThread();
    const exact = 'x'.repeat(16_000);
    const runtime = makeRuntime({
      headless: async () => ({ status: 'completed' as const, finalText: exact }),
    });
    await wakeCliFromBoard(wakeOptions({ runtime }));
    await vi.waitFor(() => expect(threadEvents()).toHaveLength(2));
    const body = threadEvents()[1]?.body ?? '';
    expect(body).toHaveLength(16_000);
    expect(body).toBe(exact);
  });

  it('truncates a longer reply to the limit with a trailing ellipsis', async () => {
    await seedThread();
    const runtime = makeRuntime({
      headless: async () => ({
        status: 'completed' as const,
        finalText: `${'x'.repeat(16_000)}y`,
      }),
    });
    await wakeCliFromBoard(wakeOptions({ runtime }));
    await vi.waitFor(() => expect(threadEvents()).toHaveLength(2));
    const body = threadEvents()[1]?.body ?? '';
    expect(body).toHaveLength(16_000);
    expect(body.endsWith('…')).toBe(true);
    expect(body.slice(0, 15_999)).toBe('x'.repeat(15_999));
  });

  it('reports a refused append through onNotice and the log', async () => {
    await seedThread();
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    const refusedThread = store.readThread('thread-1');
    expect(refusedThread?.state).toBe('open');
    const refusedStore = {
      readThread: () => refusedThread,
      appendChecked: async () => ({ ok: false as const, error: 'board is busy; try again' }),
    };
    const runtime = makeRuntime();
    const onNotice = vi.fn();
    await wakeCliFromBoard(
      wakeOptions({
        runtime,
        onNotice,
        store: refusedStore as unknown as AgentBoardStore,
      }),
    );
    await vi.waitFor(() => expect(onNotice).toHaveBeenCalledWith('board is busy; try again'));
    expect(warn).toHaveBeenCalledWith(
      '[board] the antigravity reply to "Wake thread" was refused: board is busy; try again',
    );
  });

  it('reports a headless run that did not complete, failed or cancelled', async () => {
    await seedThread();
    const failed = makeRuntime({
      headless: async () => ({
        status: 'failed' as const,
        finalText: '',
        error: 'codex cli not found',
      }),
    });
    const cancelled = makeRuntime({
      headless: async () => ({ status: 'cancelled' as const, finalText: '' }),
    });
    const onNotice = vi.fn();
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    await wakeCliFromBoard(wakeOptions({ runtime: failed, sessionId: 'sess-failed', onNotice }));
    await wakeCliFromBoard(
      wakeOptions({ runtime: cancelled, sessionId: 'sess-cancelled', onNotice }),
    );
    await vi.waitFor(() => expect(onNotice).toHaveBeenCalledTimes(2));
    expect(onNotice).toHaveBeenCalledWith(
      'board: waking antigravity session sess-failed failed: codex cli not found; the post is on the board.',
    );
    expect(onNotice).toHaveBeenCalledWith(
      'board: waking antigravity session sess-cancelled failed: cancelled; the post is on the board.',
    );
    expect(warn).toHaveBeenCalled();
    expect(threadEvents()).toHaveLength(1);
  });

  it('reports the gone notice when runHeadless sets sessionGone or local transcript is missing', async () => {
    await seedThread();
    const goneRuntime = makeRuntime({
      headless: async () => ({
        status: 'failed' as const,
        finalText: '',
        error: 'conversation "sess-gone" not found',
        sessionGone: true,
      }),
    });
    const onNotice = vi.fn();
    await wakeCliFromBoard(wakeOptions({ runtime: goneRuntime, sessionId: 'sess-gone', onNotice }));
    await vi.waitFor(() => expect(onNotice).toHaveBeenCalledTimes(1));
    expect(onNotice).toHaveBeenCalledWith(
      "board: antigravity session sess-gone no longer exists in antigravity's store; the post is on the board but nothing was delivered.",
    );

    const noTranscript = makeRuntime();
    noTranscript.hasLocalTranscript = () => false;
    const syncNotice = vi.fn();
    const wakeText = await wakeCliFromBoard(
      wakeOptions({
        runtime: noTranscript,
        agent: 'claude',
        sessionId: 'c-missing',
        onNotice: syncNotice,
      }),
    );
    const expected =
      "board: claude session c-missing no longer exists in claude's store; the post is on the board but nothing was delivered.";
    expect(wakeText).toBe(expected);
    expect(syncNotice).toHaveBeenCalledWith(expected);
    expect(noTranscript.runHeadless).not.toHaveBeenCalled();
  });

  it('reports a headless run that throws', async () => {
    await seedThread();
    const runtime = makeRuntime({
      headless: async () => {
        throw new Error('spawn failed');
      },
    });
    const onNotice = vi.fn();
    await wakeCliFromBoard(wakeOptions({ runtime, onNotice }));
    await vi.waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith(
        'board: waking antigravity session sess-1 failed: spawn failed; the post is on the board.',
      ),
    );
    expect(threadEvents()).toHaveLength(1);
  });

  it('releases the guard when runHeadless throws synchronously', async () => {
    await seedThread();
    const runHeadless = vi.fn(() => {
      throw new Error('sync spawn failed');
    });
    const runtime = { ...makeRuntime(), runHeadless };
    const onNotice = vi.fn();
    expect(await wakeCliFromBoard(wakeOptions({ runtime, onNotice }))).toBe(
      'waking antigravity in background…',
    );
    await vi.waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith(
        'board: waking antigravity session sess-1 failed: sync spawn failed; the post is on the board.',
      ),
    );
    expect(threadEvents()).toHaveLength(1);
    // The guard was released: the same session can be woken again.
    await expect(
      wakeCliFromBoard(wakeOptions({ runtime, onNotice, threadTitle: 'Second wake' })),
    ).resolves.toBe('waking antigravity in background…');
    expect(runHeadless).toHaveBeenCalledTimes(2);
    await flushTurn();
    // Both synchronous throws are handled; no leftover rejection escapes.
    expect(onNotice).toHaveBeenCalledTimes(2);
  });

  it('keeps an empty reply off the board', async () => {
    await seedThread();
    const runtime = makeRuntime({
      headless: async () => ({ status: 'completed' as const, finalText: '   ' }),
    });
    const onNotice = vi.fn();
    await wakeCliFromBoard(wakeOptions({ runtime, onNotice }));
    await flushTurn();
    expect(threadEvents()).toHaveLength(1);
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('skips a second concurrent wake of the same session, naming the skipped thread', async () => {
    await seedThread();
    let finish: (result: AskAgentRunResult) => void = () => undefined;
    const runHeadless = vi.fn(
      () =>
        new Promise<AskAgentRunResult>((resolve) => {
          finish = resolve;
        }),
    );
    const runtime = { ...makeRuntime(), runHeadless };
    expect(await wakeCliFromBoard(wakeOptions({ runtime }))).toBe(
      'waking antigravity in background…',
    );
    expect(
      await wakeCliFromBoard(
        wakeOptions({ runtime, threadId: 'thread-2', threadTitle: 'Second thread' }),
      ),
    ).toBe('already waking antigravity; skipped "Second thread" — re-post once it finishes');
    expect(runHeadless).toHaveBeenCalledTimes(1);
    finish({ status: 'completed' as const, finalText: 'done' });
    await flushTurn();
    // The guard released when the chain settled: the thread holds the reply and a
    // fresh wake of the same session starts a new run instead of being skipped.
    expect(threadEvents()).toHaveLength(2);
    expect(threadEvents()[1]).toMatchObject({ body: 'done' });
    expect(await wakeCliFromBoard(wakeOptions({ runtime }))).toBe(
      'waking antigravity in background…',
    );
    await vi.waitFor(() => expect(runHeadless).toHaveBeenCalledTimes(2));
  });

  it('createBoardCliWaker wires shared CLI wake and forwards notices with threadId', async () => {
    await seedThread();
    const runtime = makeRuntime({
      headless: async () => ({
        status: 'failed' as const,
        finalText: '',
        error: 'conversation "sess-1" not found',
        sessionGone: true,
      }),
    });
    const onNotice = vi.fn();
    const waker = createBoardCliWaker({
      runtime,
      getConfig,
      getWorkspaceRoot: () => '/repo',
      findInStore: async (_agent, sessionId) => ({ sessionId, title: sessionId }),
    });
    const hook = waker({ store, onNotice });
    const status = await hook('antigravity', 'sess-1', 'wake prompt', 1, 'thread-1', 'Wake thread');
    expect(status).toBe('waking antigravity in background…');
    await vi.waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith(
        "board: antigravity session sess-1 no longer exists in antigravity's store; the post is on the board but nothing was delivered.",
        'thread-1',
      ),
    );
  });

  it('refuses to wake an Antigravity IDE chat that is mid-turn without blocking (A8)', async () => {
    await seedThread();
    const runtime = makeRuntime();
    const onNotice = vi.fn();
    const result = await wakeCliFromBoard(
      wakeOptions({
        runtime,
        sessionId: 'sess-midturn',
        onNotice,
        busRoot: tempRoot,
        ideIdleDeps: {
          now: () => 50_000,
          readFileMtimes: async () => [49_000],
        },
        findRecordedSession: () => ({
          agent: 'antigravity',
          sessionId: 'sess-midturn',
          cwd: '/repo',
          title: 'ide task',
          origin: 'linked',
          ideStore: true,
          createdAt: 1,
          lastUsedAt: 1,
        }),
      }),
    );
    expect(result).toContain('busy, not woken');
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('busy, not woken'));
    expect(runtime.runHeadless).not.toHaveBeenCalled();
  });

  it('releases the claim and notifies when hasLocalTranscript throws (D1)', async () => {
    await seedThread();
    const runtime = makeRuntime();
    runtime.hasLocalTranscript = vi.fn(() => {
      throw new Error('transcript stat failed');
    });
    const onNotice = vi.fn();
    const first = await wakeCliFromBoard(
      wakeOptions({ runtime, sessionId: 'sess-tr-throw', onNotice }),
    );
    expect(first).toContain('transcript stat failed');
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('transcript stat failed'));
    runtime.hasLocalTranscript = () => true;
    expect(await wakeCliFromBoard(wakeOptions({ runtime, sessionId: 'sess-tr-throw' }))).toBe(
      'waking antigravity in background…',
    );
    await flushTurn();
  });

  it('releases the claim and notifies when findRecordedSession throws (D1)', async () => {
    await seedThread();
    const runtime = makeRuntime();
    const onNotice = vi.fn();
    const first = await wakeCliFromBoard(
      wakeOptions({
        runtime,
        sessionId: 'sess-rec-throw',
        onNotice,
        findRecordedSession: () => {
          throw new Error('recorded lookup failed');
        },
      }),
    );
    expect(first).toContain('recorded lookup failed');
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('recorded lookup failed'));
    expect(await wakeCliFromBoard(wakeOptions({ runtime, sessionId: 'sess-rec-throw' }))).toBe(
      'waking antigravity in background…',
    );
    await flushTurn();
  });

  it('releases the claim and notifies when checkIdeStoreIdleOnce throws (D1)', async () => {
    await seedThread();
    const runtime = makeRuntime();
    const onNotice = vi.fn();
    const first = await wakeCliFromBoard(
      wakeOptions({
        runtime,
        sessionId: 'sess-idle-throw',
        onNotice,
        ideIdleDeps: {
          now: () => 50_000,
          readFileMtimes: async () => {
            throw new Error('ide store EPERM');
          },
        },
        findRecordedSession: () => ({
          agent: 'antigravity',
          sessionId: 'sess-idle-throw',
          cwd: '/repo',
          title: 'ide task',
          origin: 'linked',
          ideStore: true,
          createdAt: 1,
          lastUsedAt: 1,
        }),
      }),
    );
    expect(first).toContain('ide store EPERM');
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('ide store EPERM'));
    expect(await wakeCliFromBoard(wakeOptions({ runtime, sessionId: 'sess-idle-throw' }))).toBe(
      'waking antigravity in background…',
    );
    await flushTurn();
  });

  it('reports a notice when claimHeadlessSession throws (D1)', async () => {
    await seedThread();
    const mkdirSpy = vi.spyOn(fs, 'mkdirSync').mockImplementationOnce(() => {
      throw new Error('lock dir EPERM');
    });
    const onNotice = vi.fn();
    try {
      const result = await wakeCliFromBoard(
        wakeOptions({ sessionId: 'sess-claim-throw', onNotice }),
      );
      expect(result).toContain('lock dir EPERM');
      expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('lock dir EPERM'));
    } finally {
      mkdirSpy.mockRestore();
    }
    expect(await wakeCliFromBoard(wakeOptions({ sessionId: 'sess-claim-throw' }))).toBe(
      'waking antigravity in background…',
    );
    await flushTurn();
  });
});
