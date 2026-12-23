import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AskAgentRunResult, AskAgentRuntime } from '../../src/agentMesh/links/askAgentService';
import { isAskAgentRunning } from '../../src/agentMesh/links/askAgentService';
import { agentTargetCatalog, stableTargetId } from '../../src/agentMesh/links/agentTargets';
import {
  BACKGROUND_ASK_LIMIT_MS,
  pendingAgentAsksFor,
  pendingAgentAsksNotice,
} from '../../src/agentMesh/links/pendingAgentAsks';
import {
  rebuildIndex,
  type AgentKind,
  type AgentLink,
} from '../../src/agentMesh/links/chatAgentLinks';
import { recordSession } from '../../src/agentMesh/links/chatAgentSessions';
import type { CheckpointStack } from '../../src/checkpoint/CheckpointStack';
import type { ForgeConfig } from '../../src/config/types';
import { testConfig } from '../support/configFixture';
import type {
  ConversationRuntime,
  SidebarRuntime,
} from '../../src/sidebar/conversation/sessionTypes';
import { runningBackgroundExecutionsNotice } from '../../src/sidebar/backgroundExitNotice';

interface PendingRun {
  agent: AgentKind;
  signal: AbortSignal;
  cwd?: string;
  settle(result: AskAgentRunResult): void;
  fail(error: Error): void;
}

const runs: PendingRun[] = [];
const runtime: AskAgentRuntime = {
  openPanel: vi.fn(async () => 'unavailable' as const),
  isLive: vi.fn(async () => false),
  sendLive: vi.fn(async () => ({ status: 'failed' as const, finalText: '' })),
  runHeadless: vi.fn(
    (request: {
      agent: AgentKind;
      signal: AbortSignal;
      link?: { cwd?: string };
      onAccepted?: () => void;
    }) =>
      new Promise<AskAgentRunResult>((resolve, reject) => {
        const run: PendingRun = {
          agent: request.agent,
          signal: request.signal,
          ...(request.link?.cwd ? { cwd: request.link.cwd } : {}),
          settle: resolve,
          fail: reject,
        };
        runs.push(run);
        // The real runHeadless throws on an already-aborted signal before it
        // spawns, so a cancel that lands while the liveness check reads the
        // store still ends the run; matching that keeps this fake from hanging
        // on a run nobody can settle.
        if (request.signal.aborted) {
          resolve({ status: 'failed', finalText: '', error: 'The operation was aborted.' });
          return;
        }
        // The real driver fires acceptance at spawn (CliAgentDriver onSpawned),
        // and the handler's `onStarted` now comes from that acceptance — so the
        // fake must fire it too, or every background ask would block until
        // settled instead of returning "Asked" at handover.
        request.onAccepted?.();
        request.signal.addEventListener('abort', () =>
          resolve({ status: 'cancelled', finalText: '' }),
        );
      }),
  ) as unknown as AskAgentRuntime['runHeadless'],
};

const runtimeOptions: Array<{ waitLimitMs?: number }> = [];
vi.mock('../../src/agentMesh/links/askAgentRuntime', () => ({
  makeAskAgentRuntime: (options: { waitLimitMs?: number }) => {
    runtimeOptions.push(options);
    return runtime;
  },
}));

const discoveryMocks = vi.hoisted(() => ({
  claude: vi.fn<() => Array<{ sessionId: string; name: string; cwd: string; sdk: boolean }>>(
    () => [],
  ),
  cli: vi.fn(async () => 'cli-executable'),
  discover: vi.fn(async () => ({ models: [], threads: [] })),
}));
vi.mock('../../src/agentMesh/bus/claudePeer', () => ({
  readClaudeSessions: discoveryMocks.claude,
  claudeSessionsDir: () => '.claude/sessions',
}));
// The liveness check before every ask reads the transcript store. Left real, it
// scans this machine's ~/.claude/projects, which under full-CI load outlasts the
// waits below; the store answers "no transcript" at once instead.
vi.mock('../../src/agentMesh/bus/claudeSessionStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/agentMesh/bus/claudeSessionStore')>()),
  findClaudeTranscriptInStore: vi.fn(async () => undefined),
}));
vi.mock('../../src/cliAgents/resolveCliExecutable', () => ({
  resolveCliExecutable: discoveryMocks.cli,
}));
vi.mock('../../src/agentMesh/state/codexDiscovery', () => ({
  CodexDiscovery: class {
    discoverTargets = discoveryMocks.discover;
  },
}));

const { createSidebarAgentAsk } = await import('../../src/sidebar/sidebarAgentAsk');

const chatId = '5b0d9a62-8f5a-4d55-9c1e-1f0f6c1f4a11';

function link(kind: AgentKind): AgentLink {
  return {
    kind,
    sessionId:
      kind === 'claude'
        ? '11111111-1111-4111-8111-111111111111'
        : '22222222-2222-4222-8222-222222222222',
    cwd: 'C:/repo',
    title: `Forge · ${kind}`,
    linkedAt: 1,
    lastUsedAt: 1,
    origin: 'forge-created',
  };
}

function setup(
  config: ForgeConfig = testConfig({
    agent_bus: {
      enabled: true,
      claude_cli: '',
      codex_cli: '',
      copilot_cli: '',
      copilot_model: '',
      antigravity_cli: '',
      antigravity_ide_store: 'antigravity',
    },
  }),
) {
  const conv: ConversationRuntime = {
    id: chatId,
    title: 'Design chat',
    createdAt: 1,
    updatedAt: 1,
    messages: [],
    agentLinks: { claude: link('claude'), codex: link('codex') },
  };
  rebuildIndex([conv]);
  const sidebar: SidebarRuntime = {
    activeConversationId: chatId,
    conversations: [conv],
    history: [],
  };
  const checkpoints = {
    beginTurn: vi.fn((turnId: string) => ({
      turnId,
      // the ask handler's checkpoint comes from beginTurn, and copilot and
      // antigravity snapshot the workspace through it before dispatching.
      prepareWorkspace: vi.fn(async () => ({ finish: vi.fn(), discard: vi.fn() })),
    })),
    commitTurn: vi.fn(),
  };
  const deliver = vi.fn<Parameters<typeof createSidebarAgentAsk>[0]['deliver']>(async () => ({
    kind: 'turn' as const,
  }));
  const onPendingChanged = vi.fn();
  const asker = createSidebarAgentAsk({
    getConfig: () => ({ ...config, agent_links: { ...config.agent_links, open_panel: 'never' } }),
    getSidebar: () => sidebar,
    checkpoints: checkpoints as unknown as CheckpointStack,
    workspaceRoot: 'C:/repo',
    persist: vi.fn(),
    onPendingChanged,
    deliver,
  });
  return { asker, sidebar, checkpoints, deliver, onPendingChanged };
}

// A macrotask boundary instead of a 0 ms timer: these flushes let an accepted
// ask's promise chain run down, and Node drains every pending microtask before
// the next macrotask, so nothing here needs the clock.
const flush = () => new Promise((resolve) => setImmediate(resolve));
const waitForRun = (signal: AbortSignal) =>
  vi.waitFor(() => expect(runs.some((run) => run.signal === signal)).toBe(true));
const runFor = (signal: AbortSignal) => runs.find((run) => run.signal === signal)!;

describe('ask_agent background asks', () => {
  it('keeps an accepted queued selection across rediscovery and suppresses its semantic duplicate', async () => {
    const { asker } = setup();
    await asker.start(chatId, { agent: 'codex', message: 'Long first task' });
    const target = {
      agent: 'codex' as const,
      kind: 'new_task' as const,
      cwd: 'C:/repo',
      title: 'Runtime',
      model: 'runtime-model',
      effort: 'high',
    };
    const [first] = agentTargetCatalog.publish(chatId, 'C:/repo', [target]);
    await asker.start(chatId, { agent: 'codex', message: 'Review', targetId: first!.targetId });
    const selected = pendingAgentAsksFor(chatId)[1]!;
    const [rediscovered] = agentTargetCatalog.publish(chatId, 'C:/repo', [target]);
    const duplicate = await asker.start(chatId, {
      agent: 'codex',
      message: 'Review',
      targetId: rediscovered!.targetId,
    });
    expect(duplicate).toContain('nothing new was sent');
    expect(pendingAgentAsksFor(chatId)).toHaveLength(2);
    runs[0]!.settle({ status: 'completed', finalText: 'First done' });
    await waitForRun(selected.controller.signal);
    expect(runtime.runHeadless).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: 'runtime-model', effort: 'high', startNew: true }),
    );
    asker.cancel(chatId);
  });
  it('queues identical briefs for different selected targets instead of suppressing one', async () => {
    const { asker } = setup();
    const targets = agentTargetCatalog.publish(
      chatId,
      'C:/repo',
      ['first-model', 'second-model'].map((model) => ({
        agent: 'codex' as const,
        kind: 'new_task' as const,
        cwd: 'C:/repo',
        title: model,
        model,
        effort: 'high',
      })),
    );
    await asker.start(chatId, {
      agent: 'codex',
      message: 'Review',
      targetId: targets[0]!.targetId,
    });
    const second = await asker.start(chatId, {
      agent: 'codex',
      message: 'Review',
      targetId: targets[1]!.targetId,
    });
    expect(second).toContain('it starts when exchange');
    expect(pendingAgentAsksFor(chatId)).toHaveLength(2);
    expect(pendingAgentAsksFor(chatId)[1]!.request.targetId).toBe(targets[1]!.targetId);
    asker.cancel(chatId);
  });
  beforeEach(async () => {
    for (const run of runs.splice(0)) run.settle({ status: 'cancelled', finalText: '' });
    await flush();
    vi.mocked(runtime.runHeadless).mockClear();
    vi.mocked(runtime.isLive).mockReset().mockResolvedValue(false);
    vi.mocked(runtime.sendLive).mockReset().mockResolvedValue({ status: 'failed', finalText: '' });
    discoveryMocks.claude.mockReset().mockReturnValue([]);
    discoveryMocks.cli.mockReset().mockResolvedValue('cli-executable');
    discoveryMocks.discover.mockReset().mockResolvedValue({ models: [], threads: [] });
  });

  afterEach(async () => {
    for (const entry of pendingAgentAsksFor(chatId)) entry.controller.abort();
    for (const run of runs.splice(0)) run.settle({ status: 'cancelled', finalText: '' });
    for (let i = 0; i < 4; i += 1) await flush();
  });

  it('returns at once with an exchange id and delivers the reply once', async () => {
    const { asker, deliver, checkpoints, onPendingChanged } = setup();
    const text = await asker.start(chatId, { agent: 'claude', message: 'Review the plan' });
    const exchange = /exchange ([0-9a-f]{8})/u.exec(text)?.[1];
    expect(text).toMatch(
      /^resuming Forge · claude [0-9a-f-]+\nAsked Claude \(exchange [0-9a-f]{8}\)\. Its reply will arrive/u,
    );
    expect(isAskAgentRunning(chatId)).toBe(true);
    expect(pendingAgentAsksNotice(chatId)).toContain(`exchange ${exchange}`);
    expect(onPendingChanged).toHaveBeenCalledWith(chatId);
    expect(
      runningBackgroundExecutionsNotice(chatId, Date.now(), {
        listRunningForConversation: () => [],
      }),
    ).toContain('Waiting on Claude');
    expect(checkpoints.beginTurn).toHaveBeenCalledWith(`agent-ask-${exchange}`, chatId);
    expect(deliver).not.toHaveBeenCalled();

    // The liveness check reads the store before the resume, so the run is not
    // pushed by the time `start` returns: wait for it, never for a fixed tick.
    const signal = pendingAgentAsksFor(chatId)[0]!.controller.signal;
    await waitForRun(signal);
    runFor(signal).settle({ status: 'completed', finalText: 'Looks right.' });
    await flush();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]![1]).toBe(chatId);
    // No live link here, so the heading says a new background session answered.
    expect(deliver.mock.calls[0]![0]).toBe(
      `**Claude replied** (ask_agent exchange ${exchange}: Review the plan; ` +
        'a new background Claude session answered, not a session the owner has open)\n\n' +
        'Session <11111111-1111-4111-8111-111111111111>.\nLooks right.',
    );
    expect(checkpoints.commitTurn).toHaveBeenCalledTimes(1);
    expect(isAskAgentRunning(chatId)).toBe(false);
    expect(pendingAgentAsksFor(chatId)).toEqual([]);
    expect(onPendingChanged).toHaveBeenLastCalledWith(chatId);
    expect(onPendingChanged).toHaveBeenCalledTimes(2);
  });

  it('uses the work folder for a queued ask after the active ask settles', async () => {
    const { asker, sidebar } = setup();
    const conversation = sidebar.conversations[0]!;
    delete conversation.agentLinks;
    conversation.workFolder = 'C:/repo-worktree';
    await asker.start(chatId, { agent: 'claude', message: 'First task' });
    const first = runs.at(-1)!;
    const queued = await asker.start(chatId, { agent: 'claude', message: 'Queued task' });
    expect(queued).toContain('starts when exchange');

    first.settle({ status: 'completed', finalText: 'First done' });
    await vi.waitFor(() => expect(runs).toHaveLength(2));

    expect(runs[1]?.cwd).toBe('C:/repo-worktree');
    asker.cancel(chatId);
  });

  it('gives the background ask a 30-minute limit and leaves the remote ask on the defaults', () => {
    runtimeOptions.length = 0;
    setup();
    expect(BACKGROUND_ASK_LIMIT_MS).toBe(30 * 60_000);
    expect(runtimeOptions.map((options) => options.waitLimitMs)).toEqual([
      undefined,
      BACKGROUND_ASK_LIMIT_MS,
    ]);
  });

  it('queues a different ask, refuses its repeat, and runs another agent at once', async () => {
    const { asker } = setup();
    const first = await asker.start(chatId, { agent: 'claude', message: 'one' });
    const firstId = /exchange ([0-9a-f]{8})/u.exec(first)?.[1];
    const queued = await asker.start(chatId, { agent: 'claude', message: 'two' });
    const queuedId = /exchange ([0-9a-f]{8})/u.exec(queued)?.[1];
    expect(queued).toBe(
      `Asked Claude (exchange ${queuedId}); it starts when exchange ${firstId} finishes. Its reply will arrive as a message in this chat; carry on with the rest of the task.`,
    );
    const again = await asker.start(chatId, { agent: 'claude', message: 'two' });
    expect(again).toBe(
      `Claude is still working on exchange ${queuedId} (asked under a minute ago); nothing new was sent. Its reply will arrive as a message: do not ask again. Carry on, or end your turn if you cannot continue without it.`,
    );
    await vi.waitFor(() => expect(runs.filter((run) => run.agent === 'claude')).toHaveLength(1));
    const codex = await asker.start(chatId, { agent: 'codex', message: 'three' });
    expect(codex).toMatch(/^resuming Forge · codex [0-9a-f-]+\nAsked Codex/u);
    await vi.waitFor(() => expect(runs.filter((run) => run.agent === 'codex')).toHaveLength(1));
    for (const run of runs) run.settle({ status: 'completed', finalText: 'done' });
    await flush();
  });

  it('starts queued asks only after the previous ask settles and delivers replies in order', async () => {
    const { asker, deliver } = setup();
    await asker.start(chatId, { agent: 'claude', message: 'one' });
    const firstSignal = pendingAgentAsksFor(chatId)[0]!.controller.signal;
    await asker.start(chatId, { agent: 'claude', message: 'two' });
    await waitForRun(firstSignal);
    expect(runs.filter((run) => run.signal === firstSignal)).toHaveLength(1);
    runFor(firstSignal).settle({ status: 'completed', finalText: 'first reply' });
    await flush();
    const secondSignal = pendingAgentAsksFor(chatId)[0]!.controller.signal;
    await waitForRun(secondSignal);
    expect(
      runs.filter((run) => run.signal === firstSignal || run.signal === secondSignal),
    ).toHaveLength(2);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]![0]).toContain('first reply');
    runFor(secondSignal).settle({ status: 'completed', finalText: 'second reply' });
    await flush();
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls[1]![0]).toContain('second reply');
  });

  it('refuses trimmed duplicate questions without queueing them', async () => {
    const { asker } = setup();
    await asker.start(chatId, { agent: 'claude', message: ' one ' });
    const signal = pendingAgentAsksFor(chatId)[0]!.controller.signal;
    const duplicate = await asker.start(chatId, { agent: 'claude', message: 'one' });
    expect(duplicate).toBe(
      'Claude is still working on exchange ' +
        `${pendingAgentAsksFor(chatId)[0]!.exchangeId} (asked under a minute ago); nothing new was sent. ` +
        'Its reply will arrive as a message: do not ask again. Carry on, or end your turn if you cannot continue without it.',
    );
    expect(pendingAgentAsksFor(chatId)).toHaveLength(1);
    await waitForRun(signal);
    expect(runs.filter((run) => run.signal === signal)).toHaveLength(1);
    runFor(signal).settle({ status: 'completed', finalText: 'done' });
    await flush();
  });

  it('cancel aborts every pending exchange of the chat and delivers nothing', async () => {
    const { asker, deliver } = setup();
    await asker.start(chatId, { agent: 'claude', message: 'one' });
    await asker.start(chatId, { agent: 'claude', message: 'two' });
    const signals = pendingAgentAsksFor(chatId).map((entry) => entry.controller.signal);
    asker.cancel(chatId);
    // A cancel can land while the liveness check reads the store: that run is
    // then pushed with an already-aborted signal and settles itself, and the
    // queued second one drains without ever reaching the runtime. Wait for the
    // drain, never for a fixed tick.
    await vi.waitFor(() => expect(pendingAgentAsksFor(chatId)).toEqual([]));
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
    expect(runs.filter((run) => run.signal === signals[0])).toHaveLength(1);
    expect(deliver).not.toHaveBeenCalled();
    expect(pendingAgentAsksFor(chatId)).toEqual([]);
    expect(isAskAgentRunning(chatId)).toBe(false);
  });

  it('lists running and queued exchanges in the end-of-turn notice', async () => {
    const { asker } = setup();
    await asker.start(chatId, { agent: 'claude', message: 'one' });
    const running = pendingAgentAsksFor(chatId)[0]!;
    await asker.start(chatId, { agent: 'claude', message: 'two' });
    const queued = pendingAgentAsksFor(chatId)[1]!;
    expect(pendingAgentAsksNotice(chatId, running.startedAt)).toBe(
      `Waiting on Claude (exchange ${running.exchangeId}, under a minute); its reply will start a new turn.\n` +
        `Waiting on Claude (exchange ${queued.exchangeId}, queued after ${running.exchangeId}); its reply will start a new turn.`,
    );
  });

  it('reports a queued exchange as running once it starts', async () => {
    const { asker } = setup();
    await asker.start(chatId, { agent: 'claude', message: 'one' });
    const firstSignal = pendingAgentAsksFor(chatId)[0]!.controller.signal;
    await asker.start(chatId, { agent: 'claude', message: 'two' });
    const queued = pendingAgentAsksFor(chatId)[1]!;
    await waitForRun(firstSignal);
    runFor(firstSignal).settle({ status: 'completed', finalText: 'first' });
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    expect(pendingAgentAsksNotice(chatId, queued.startedAt)).toBe(
      `Waiting on Claude (exchange ${queued.exchangeId}, under a minute); its reply will start a new turn.`,
    );
  });

  it('delivers a queued refusal as a reply when it never starts', async () => {
    const config = testConfig({
      agent_bus: {
        enabled: true,
        claude_cli: '',
        codex_cli: '',
        copilot_cli: '',
        copilot_model: '',
        antigravity_cli: '',
        antigravity_ide_store: 'antigravity',
      },
    });
    const { asker, deliver } = setup(config);
    await asker.start(chatId, { agent: 'claude', message: 'one' });
    const firstSignal = pendingAgentAsksFor(chatId)[0]!.controller.signal;
    await asker.start(chatId, { agent: 'claude', message: 'two' });
    config.agent_bus = { ...config.agent_bus!, enabled: false };
    await waitForRun(firstSignal);
    runFor(firstSignal).settle({ status: 'completed', finalText: 'first' });
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));
    expect(runs.filter((run) => run.signal === firstSignal)).toHaveLength(1);
    expect(deliver.mock.calls[1]![0]).toContain('"Talk to Forge" is off on this PC');
  });

  it('delivers a failure, and a runtime that throws, as a reply that did not come', async () => {
    const { asker, deliver } = setup();
    await asker.start(chatId, { agent: 'claude', message: 'one' });
    const firstSignal = pendingAgentAsksFor(chatId)[0]!.controller.signal;
    await waitForRun(firstSignal);
    runFor(firstSignal).settle({
      status: 'timed_out',
      finalText: '',
      error: 'timed out after 10 min',
    });
    await flush();
    await asker.start(chatId, { agent: 'codex', message: 'two' });
    const secondSignal = pendingAgentAsksFor(chatId)[0]!.controller.signal;
    await waitForRun(secondSignal);
    runFor(secondSignal).fail(new Error('spawn failed'));
    await flush();
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls[0]![0]).toMatch(/^\*\*Claude did not reply\*\*/u);
    expect(deliver.mock.calls[0]![0]).toContain('timed out after 10 min');
    expect(deliver.mock.calls[1]![0]).toContain('spawn failed');
    expect(isAskAgentRunning(chatId)).toBe(false);
    expect(pendingAgentAsksFor(chatId)).toEqual([]);
  });

  it('returns a refusal as the tool result without starting anything', async () => {
    const { asker, deliver, checkpoints } = setup(
      testConfig({
        agent_bus: {
          enabled: false,
          claude_cli: '',
          codex_cli: '',
          copilot_cli: '',
          copilot_model: '',
          antigravity_cli: '',
          antigravity_ide_store: 'antigravity',
        },
      }),
    );
    const text = await asker.start(chatId, { agent: 'claude', message: 'one' });
    expect(text).toMatch(/^Error: Claude could not answer: "Talk to Forge" is off on this PC/u);
    await flush();
    expect(runtime.runHeadless).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(checkpoints.commitTurn).toHaveBeenCalledTimes(1);
    expect(pendingAgentAsksFor(chatId)).toEqual([]);
  });

  // Bug 2: the route-level checks (folder, missing session, missing transcript)
  // run after the old `onStarted`, so a refusal came back as "Asked" one second
  // before the notice said nothing was sent. Acceptance now gates "Asked": the
  // refusal is the tool's own error result and no CLI process starts.
  // Copilot is the one agent still refused for a session recorded in another
  // folder (2026-12-23): claude, codex and antigravity resume there.
  it('returns a folder refusal as the tool result instead of "Asked"', async () => {
    const { asker, deliver, sidebar } = setup();
    recordSession(sidebar.conversations[0]!, {
      agent: 'copilot',
      sessionId: '77777777-7777-4777-8777-777777777777',
      cwd: 'D:/strata-night',
      title: 'Overnight watcher',
      origin: 'linked',
      createdAt: 1,
      lastUsedAt: 1,
    });
    const text = await asker.start(chatId, {
      agent: 'copilot',
      message: 'status?',
      sessionId: '77777777-7777-4777-8777-777777777777',
    });
    expect(text).toContain('belongs to folder D:/strata-night');
    expect(text).not.toContain('Asked Copilot');
    expect(runtime.runHeadless).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(pendingAgentAsksFor(chatId)).toEqual([]);
  });

  it('drops the reply of a chat that is no longer open', async () => {
    const { asker, deliver, sidebar } = setup();
    await asker.start(chatId, { agent: 'claude', message: 'one' });
    const signal = pendingAgentAsksFor(chatId)[0]!.controller.signal;
    sidebar.history = sidebar.conversations.splice(0);
    await waitForRun(signal);
    runFor(signal).settle({ status: 'completed', finalText: 'late' });
    await flush();
    expect(deliver).not.toHaveBeenCalled();
    expect(pendingAgentAsksFor(chatId)).toEqual([]);
  });

  it('rediscovers reload-lost Claude ids, lets retired ids reach retired recovery, and refuses unknown UUIDs', async () => {
    const { asker, deliver } = setup();
    const liveClaudeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    discoveryMocks.claude.mockReturnValue([
      { sessionId: liveClaudeId, name: 'Live Claude', cwd: 'C:/repo', sdk: false },
    ]);
    vi.mocked(runtime.isLive).mockResolvedValueOnce(true);
    // The real sendLive fires onAccepted once the message is queued (its 6th
    // argument), and the handler's `onStarted` now comes from that acceptance —
    // without firing it this ask would answer inline instead of "Asked".
    vi.mocked(runtime.sendLive).mockImplementationOnce(async (...args) => {
      args[5]?.();
      return { status: 'completed' as const, finalText: 'rediscovered reply' };
    });

    const reloadLostId = stableTargetId(chatId, 'C:/repo', {
      agent: 'claude',
      kind: 'existing_session',
      cwd: 'C:/repo',
      title: 'Live Claude',
      sessionId: liveClaudeId,
    });
    const started = await asker.start(chatId, {
      agent: 'claude',
      message: 'Ping after reload',
      targetId: reloadLostId,
    });
    expect(started).toMatch(/^Asked Claude \(exchange [0-9a-f]{8}\)\./u);
    await flush();
    expect(runtime.sendLive).toHaveBeenCalledWith(
      'claude',
      expect.objectContaining({ sessionId: liveClaudeId }),
      expect.stringContaining('Ping after reload'),
      expect.anything(),
      'ask',
      expect.any(Function),
    );
    expect(deliver).toHaveBeenCalledWith(expect.stringContaining('rediscovered reply'), chatId);

    // Missing target_id with no rediscovery match refuses with "not available now" (never "expired").
    discoveryMocks.claude.mockReturnValue([]);
    const missingId = '99999999-9999-4999-8999-999999999999';
    const missingResult = await asker.start(chatId, {
      agent: 'claude',
      message: 'Ping missing',
      targetId: missingId,
    });
    expect(missingResult).toContain(`target ${missingId} is not available now; nothing was sent.`);
    expect(missingResult.toLowerCase()).not.toContain('expired');

    // Random UUID returns the existing error text.
    const unknown = await asker.start(chatId, {
      agent: 'claude',
      message: 'Hello',
      targetId: '99999999-9999-4999-8999-999999999999',
    });
    expect(unknown).toBe(
      'Error: target 99999999-9999-4999-8999-999999999999 is not available now; nothing was sent. Call list_agent_targets.',
    );
  });

  it('surfaces discovery failures in the sidebar error when rediscovery fails', async () => {
    const { asker } = setup();
    discoveryMocks.cli.mockRejectedValueOnce(new Error('claude CLI not found on PATH'));
    const failed = await asker.start(chatId, {
      agent: 'claude',
      message: 'Hello',
      targetId: '99999999-9999-4999-8999-999999999999',
    });
    expect(failed).toBe(
      'Error: target 99999999-9999-4999-8999-999999999999 is not available now; nothing was sent. Call list_agent_targets. Rediscovery: Claude discovery failed: claude CLI not found on PATH',
    );
  });

  it('says starting a new session on an unlinked chat even when the background run links it before resolving', async () => {
    const { asker, sidebar } = setup();
    const conv = sidebar.conversations[0]!;
    const clearLinks = (c: ConversationRuntime) => {
      delete c.agentLinks;
    };
    clearLinks(conv);
    const text = await asker.start(chatId, { agent: 'claude', message: 'First ask' });
    expect(text.split('\n')[0]).toBe('starting a new claude session (this chat had no link)');
    expect(conv.agentLinks?.claude).toBeDefined();
    runs[0]!.settle({ status: 'completed', finalText: 'done' });
    await flush();
  });

  it('records into agentSessions on a remote ask through ask (D1.4)', async () => {
    const { asker, sidebar } = setup();
    const conv = sidebar.conversations[0]!;
    const remotePromise = asker.ask(
      chatId,
      { agent: 'claude', message: 'Remote ping', subject: 'Remote check' },
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    runs[0]!.settle({ status: 'completed', finalText: 'remote answer' });
    const res = await remotePromise;
    expect(res.status).toBe('completed');
    expect(
      conv.agentSessions?.some(
        (s) => s.agent === 'claude' && s.sessionId === link('claude').sessionId,
      ),
    ).toBe(true);
  });
});
