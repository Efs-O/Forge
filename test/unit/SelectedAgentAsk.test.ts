/**
 * `askSelectedAgent` is the path a `target_id` from `list_agent_targets` takes,
 * so a target the list can offer must be one it can run. Antigravity is the case
 * that proves the two halves stay together: it has no discovery command, so its
 * row carries a configured model and no effort, and the runtime resolves both
 * from `agent_bus`. A listed-but-unusable row is the defect this file closes.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agentTargetCatalog,
  stableTargetId,
  type AgentTarget,
} from '../../src/agentMesh/links/agentTargets';
import { askSelectedAgent } from '../../src/agentMesh/links/selectedAgentAsk';
import {
  makeAskAgentHandler,
  type AskAgentContext,
} from '../../src/agentMesh/links/askAgentService';
import type { AskAgentRequest } from '../../src/agentMesh/links/askAgentRequest';
import type { AskAgentRuntime } from '../../src/agentMesh/links/liveSessionDelivery';
import type { AgentLinksConfig } from '../../src/config/agentBusSchema';
import type { ForgeConfig } from '../../src/config/types';
import type { CheckpointSession } from '../../src/checkpoint/CheckpointStack';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';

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
vi.mock('../../src/cliAgents/resolveCliExecutable', () => ({
  resolveCliExecutable: discoveryMocks.cli,
}));
vi.mock('../../src/agentMesh/state/codexDiscovery', () => ({
  CodexDiscovery: class {
    discoverTargets = discoveryMocks.discover;
  },
}));

const CHAT_ID = '12d37c90-6da6-4c1c-853c-13487b137fca';
const REPORTED_SESSION = '11111111-1111-4111-8111-111111111111';

function context(): AskAgentContext {
  const conv: ConversationRuntime = {
    id: CHAT_ID,
    title: 'Design chat',
    createdAt: 1,
    updatedAt: 1,
    messages: [],
  };
  return {
    conversation: conv,
    // Unused on this path: the ask service owns the checkpoint, not the selection.
    checkpoint: {} as CheckpointSession,
    signal: new AbortController().signal,
    workspaceRoot: process.cwd(),
    persistConversation: () => {},
  };
}

/** Held as its own mock so an assertion can read `calls`, not just the interface
 *  type of the property it sits behind. */
/** A real driver reports the session it started, so the default stand-in does too:
 *  a run that reports nothing is a separate case, tested below. */
const headless = vi.fn<AskAgentRuntime['runHeadless']>(async (args) => {
  args.onSessionId?.(REPORTED_SESSION);
  return { status: 'completed', finalText: 'task answer' };
});
const live = vi.fn<AskAgentRuntime['sendLive']>(async () => ({
  status: 'completed',
  finalText: 'live answer',
}));

function runtime(overrides: Partial<AskAgentRuntime> = {}): AskAgentRuntime {
  return {
    openPanel: vi.fn<AskAgentRuntime['openPanel']>(async () => 'opened'),
    isLive: vi.fn<AskAgentRuntime['isLive']>(async () => false),
    sendLive: live,
    runHeadless: headless,
    ...overrides,
  };
}

const options = {
  getConfig: () => ({}) as never,
  runtime: runtime(),
  getLinkConfig: () => ({}) as AgentLinksConfig,
};

/** Publish one target on the shared catalog and return the request that selects it.
 *  `askSelectedAgent` reads the singleton, so a fresh instance would resolve nothing. */
function publish(target: Omit<AgentTarget, 'targetId'>): AskAgentRequest {
  const [listed] = agentTargetCatalog.publish(CHAT_ID, process.cwd(), [target]);
  return {
    agent: listed!.agent,
    message: 'Do the review',
    targetId: listed!.targetId,
  };
}

beforeEach(() => {
  headless.mockClear();
  live.mockClear();
  discoveryMocks.claude.mockReset();
  discoveryMocks.claude.mockReturnValue([]);
  discoveryMocks.cli.mockResolvedValue('cli-executable');
  discoveryMocks.discover.mockResolvedValue({ models: [], threads: [] });
  options.runtime = runtime();
});

describe('a selected Antigravity target runs, without a model pair the row never had', () => {
  it('starts its own session and passes no minted id, model or effort', async () => {
    const request = publish({
      agent: 'antigravity',
      kind: 'new_task',
      cwd: process.cwd(),
      title: 'Antigravity (new session)',
    });
    const result = await askSelectedAgent(request, context(), options);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('task answer');
    expect(headless).toHaveBeenCalledWith(
      expect.objectContaining({ agent: 'antigravity', startNew: true }),
    );
    const args = headless.mock.calls[0]![0] as Record<string, unknown>;
    // No `createSessionId`: antigravity names its own session, and a minted UUID
    // passed here would become its `--session-id`.
    expect(args).not.toHaveProperty('createSessionId');
    expect(args).not.toHaveProperty('model');
    expect(args).not.toHaveProperty('effort');
    expect(result.notice).toContain('Antigravity');
    // The id in the notice is the one the driver reported, never the placeholder.
    expect(result.notice).toContain(REPORTED_SESSION);
  });

  it('refuses a completed run that reports no session id, rather than naming a placeholder', async () => {
    headless.mockImplementationOnce(async () => ({ status: 'completed', finalText: 'answer' }));
    const request = publish({
      agent: 'antigravity',
      kind: 'new_task',
      cwd: process.cwd(),
      title: 'Antigravity (new session)',
    });
    await expect(askSelectedAgent(request, context(), options)).rejects.toThrow(
      'Selected Antigravity task returned no session id; its reply was not accepted.',
    );
  });

  it('passes the row model when it carries one, and nothing else', async () => {
    const request = publish({
      agent: 'antigravity',
      kind: 'new_task',
      cwd: process.cwd(),
      title: 'Antigravity (gemini-4-neon-medium)',
      model: 'gemini-4-neon-medium',
      effort: 'high',
    });
    await askSelectedAgent(request, context(), options);
    expect(headless).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'antigravity',
        model: 'gemini-4-neon-medium',
        effort: 'high',
      }),
    );
  });

  it('still demands a model and effort for a Codex target, and never for Antigravity', async () => {
    const bare = publish({
      agent: 'codex',
      kind: 'new_task',
      cwd: process.cwd(),
      title: 'Runtime / (no effort)',
    });
    await expect(askSelectedAgent(bare, context(), options)).rejects.toThrow(
      'Selected task has no supported model/effort; nothing was sent.',
    );
    // The same row shape for antigravity is usable, which is the whole point.
    const agy = publish({
      agent: 'antigravity',
      kind: 'new_task',
      cwd: process.cwd(),
      title: 'Antigravity (new session)',
    });
    await expect(askSelectedAgent(agy, context(), options)).resolves.toMatchObject({
      status: 'completed',
    });
  });

  it('sends an existing Antigravity session through the live path, not a fresh run', async () => {
    const request = publish({
      agent: 'antigravity',
      kind: 'existing_session',
      cwd: process.cwd(),
      title: 'An IDE session',
      sessionId: 'aa579f7d-5118-4e03-be95-4e53b37f3fb5',
    });
    const liveRuntime = runtime({
      isLive: vi.fn<AskAgentRuntime['isLive']>(async () => true),
    });
    const result = await askSelectedAgent(request, context(), {
      ...options,
      runtime: liveRuntime,
    });
    expect(result.live).toBe(true);
    expect(headless).not.toHaveBeenCalled();
    expect(live).toHaveBeenCalled();
  });

  it('rediscovers a target missing from catalog and retired map, and throws original error when absent', async () => {
    const agyConfig = {
      agent_bus: {
        enabled: true,
        antigravity_cli: 'agy',
        antigravity_model: 'gemini-4-neon-medium',
      },
    } as ForgeConfig;
    const targetId = stableTargetId(CHAT_ID, process.cwd(), {
      agent: 'antigravity',
      kind: 'new_task',
      cwd: process.cwd(),
      title: 'Antigravity (gemini-4-neon-medium)',
      model: 'gemini-4-neon-medium',
    });

    const result = await askSelectedAgent(
      { agent: 'antigravity', message: 'Check status', targetId },
      context(),
      { ...options, getConfig: () => agyConfig },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe('completed');
    expect(headless).toHaveBeenCalledWith(
      expect.objectContaining({ agent: 'antigravity', model: 'gemini-4-neon-medium' }),
    );

    const missingId = '99999999-9999-4999-8999-999999999999';
    await expect(
      askSelectedAgent(
        { agent: 'antigravity', message: 'Check status', targetId: missingId },
        context(),
        { ...options, getConfig: () => agyConfig },
      ),
    ).rejects.toThrow(
      `target ${missingId} is not available now; nothing was sent. Call list_agent_targets.`,
    );
  });

  it('appends discovery failures to the miss error when rediscovery fails', async () => {
    const agyConfig = {
      agent_bus: {
        enabled: true,
        antigravity_cli: 'agy',
        antigravity_model: 'gemini-4-neon-medium',
      },
    } as ForgeConfig;
    discoveryMocks.cli.mockRejectedValueOnce(new Error('agy CLI not found on PATH'));
    const missingId = '99999999-9999-4999-8999-999999999999';
    await expect(
      askSelectedAgent(
        { agent: 'antigravity', message: 'Check status', targetId: missingId },
        context(),
        { ...options, getConfig: () => agyConfig },
      ),
    ).rejects.toThrow(
      `target ${missingId} is not available now; nothing was sent. Call list_agent_targets. Rediscovery: Antigravity discovery failed: agy CLI not found on PATH`,
    );
  });
});

const selectionCwd = process.cwd();
const selectionConfig = {
  agent_bus: {
    enabled: true,
    codex_cli: 'codex',
    codex_model: 'saved-default',
    antigravity_cli: 'agy',
    antigravity_model: 'gemini-4-neon-medium',
  },
} as ForgeConfig;
const codexFresh = {
  agent: 'codex' as const,
  kind: 'new_task' as const,
  cwd: selectionCwd,
  title: 'Runtime / ultra',
  model: 'new-runtime-model',
  effort: 'ultra',
};
const claudeFresh = {
  agent: 'claude' as const,
  kind: 'new_task' as const,
  cwd: selectionCwd,
  title: 'Claude Code (new session)',
};
const ORIGINAL_LINK_ID = '22222222-2222-4222-8222-222222222222';
const ACTUAL_SESSION_ID = '33333333-3333-4333-8333-333333333333';
const EXACT_SESSION_ID = '44444444-4444-4444-8444-444444444444';
const GONE_SESSION_ID = '55555555-5555-4555-8555-555555555555';

function selectionSetup() {
  const conversation = {
    id: 'selection-chat',
    title: 'Design',
    messages: [],
    agentLinks: {
      codex: {
        kind: 'codex',
        sessionId: ORIGINAL_LINK_ID,
        cwd: 'different-folder',
        title: 'Original link',
        linkedAt: 1,
        lastUsedAt: 1,
        origin: 'forge-created',
      },
    },
  } as unknown as ConversationRuntime;
  const selectionRuntime: AskAgentRuntime = {
    isLive: vi.fn(async () => true),
    openPanel: vi.fn<AskAgentRuntime['openPanel']>(async () => 'opened'),
    sendLive: vi.fn<AskAgentRuntime['sendLive']>(async () => ({
      status: 'completed',
      finalText: 'live reply',
    })),
    runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (runOptions) => {
      runOptions.onSessionId(runOptions.createSessionId ?? ACTUAL_SESSION_ID);
      return { status: 'completed', finalText: 'task reply' };
    }),
  };
  const persist = vi.fn();
  const handler = makeAskAgentHandler({
    getConfig: () => selectionConfig,
    runtime: selectionRuntime,
    getLinkConfig: () => ({
      open_panel: 'never',
      panel_live_timeout_ms: 2,
      codex_liveness_timeout_ms: 2,
      headless_timeout_ms: 2_700_000,
    }),
  });
  const selectionContext: AskAgentContext = {
    conversation,
    checkpoint: {} as CheckpointSession,
    workspaceRoot: selectionCwd,
    signal: new AbortController().signal,
    persistConversation: persist,
  };
  return { handler, runtime: selectionRuntime, context: selectionContext, persist };
}

describe('explicit selection respects identity and task scope', () => {
  it('does not send when Stop arrives during the session availability check', async () => {
    const state = selectionSetup();
    const controller = new AbortController();
    vi.mocked(state.runtime.isLive).mockImplementation(async () => {
      controller.abort();
      return true;
    });
    const [target] = agentTargetCatalog.publish('selection-chat', selectionCwd, [
      {
        agent: 'claude',
        kind: 'existing_session',
        cwd: selectionCwd,
        title: 'Session',
        sessionId: EXACT_SESSION_ID,
      },
    ]);
    await state.handler(
      { agent: 'claude', message: 'Review', targetId: target!.targetId },
      { ...state.context, signal: controller.signal },
    );
    expect(state.runtime.sendLive).not.toHaveBeenCalled();
    expect(state.runtime.runHeadless).not.toHaveBeenCalled();
  });

  it('does not dispatch when the asking turn is already cancelled', async () => {
    const state = selectionSetup();
    const [target] = agentTargetCatalog.publish('selection-chat', selectionCwd, [codexFresh]);
    const controller = new AbortController();
    controller.abort();
    await state.handler(
      { agent: 'codex', message: 'Review', targetId: target!.targetId },
      { ...state.context, signal: controller.signal },
    );
    expect(state.runtime.runHeadless).not.toHaveBeenCalled();
    expect(state.runtime.sendLive).not.toHaveBeenCalled();
  });

  it('starts a separate selected task, records it, and leaves saved defaults and chat links untouched', async () => {
    const state = selectionSetup();
    const beforeLinks = JSON.stringify(state.context.conversation.agentLinks);
    const beforeConfig = JSON.stringify(selectionConfig);
    const [target] = agentTargetCatalog.publish('selection-chat', selectionCwd, [codexFresh]);
    const result = await state.handler(
      { agent: 'codex', message: 'Review', targetId: target!.targetId },
      state.context,
    );
    expect(result).toMatchObject({ status: 'completed', finalText: 'task reply', live: false });
    expect(result.notice).toContain('new-runtime-model, effort ultra');
    expect(result.notice).toContain(`<${ACTUAL_SESSION_ID}>`);
    expect(state.runtime.runHeadless).toHaveBeenCalledWith(
      expect.objectContaining({ startNew: true, model: 'new-runtime-model', effort: 'ultra' }),
    );
    expect(state.runtime.sendLive).not.toHaveBeenCalled();
    expect(state.runtime.isLive).not.toHaveBeenCalled();
    expect(state.persist).toHaveBeenCalledOnce();
    expect(JSON.stringify(state.context.conversation.agentLinks)).toBe(beforeLinks);
    expect(JSON.stringify(selectionConfig)).toBe(beforeConfig);
    expect(state.context.conversation.agentSessions).toEqual([
      expect.objectContaining({ agent: 'codex', sessionId: ACTUAL_SESSION_ID, origin: 'new_task' }),
    ]);
  });

  it.each(['codex', 'claude'] as const)(
    'addresses the exact %s identity, records it, and never replaces links',
    async (agent) => {
      const state = selectionSetup();
      const beforeLinks = JSON.stringify(state.context.conversation.agentLinks);
      const [target] = agentTargetCatalog.publish('selection-chat', selectionCwd, [
        {
          agent,
          kind: 'existing_session',
          title: 'Named session',
          cwd: selectionCwd,
          sessionId: EXACT_SESSION_ID,
        },
      ]);
      const result = await state.handler(
        { agent, message: 'Review', targetId: target!.targetId },
        state.context,
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe('completed');
      expect(state.runtime.sendLive).toHaveBeenCalledWith(
        agent,
        expect.objectContaining({ sessionId: EXACT_SESSION_ID }),
        expect.any(String),
        state.context.signal,
        'ask',
        expect.any(Function),
      );
      expect(state.runtime.runHeadless).not.toHaveBeenCalled();
      expect(state.persist).toHaveBeenCalledOnce();
      expect(JSON.stringify(state.context.conversation.agentLinks)).toBe(beforeLinks);
      expect(state.context.conversation.agentSessions).toEqual([
        expect.objectContaining({ agent, sessionId: EXACT_SESSION_ID, origin: 'existing_session' }),
      ]);
    },
  );

  it('resumes a non-live exact session headlessly instead of refusing (AC4)', async () => {
    const state = selectionSetup();
    vi.mocked(state.runtime.isLive).mockResolvedValue(false);
    vi.mocked(state.runtime.runHeadless).mockImplementationOnce(async (runOptions) => {
      runOptions.onSessionId(GONE_SESSION_ID);
      return { status: 'completed', finalText: 'resumed reply' };
    });
    const [target] = agentTargetCatalog.publish('selection-chat', selectionCwd, [
      {
        agent: 'codex',
        kind: 'existing_session',
        title: 'Offline Codex',
        cwd: selectionCwd,
        sessionId: GONE_SESSION_ID,
      },
    ]);
    const result = await state.handler(
      { agent: 'codex', message: 'Review', targetId: target!.targetId },
      state.context,
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('resumed reply');
    expect(state.runtime.runHeadless).toHaveBeenCalledOnce();
    expect(state.runtime.sendLive).not.toHaveBeenCalled();
  });

  it('rejects a mismatched agent and an unknown target before delivery', async () => {
    const state = selectionSetup();
    const [target] = agentTargetCatalog.publish('selection-chat', selectionCwd, [codexFresh]);
    expect(
      (
        await state.handler(
          { agent: 'claude', message: 'Review', targetId: target!.targetId },
          state.context,
        )
      ).error,
    ).toBe('CLI target belongs to a different agent; nothing was sent.');
    expect(
      (
        await state.handler(
          { agent: 'codex', message: 'Review', targetId: 'unknown' },
          state.context,
        )
      ).error,
    ).toBe('target unknown is not available now; nothing was sent. Call list_agent_targets.');
    expect(state.runtime.runHeadless).not.toHaveBeenCalled();
    expect(state.runtime.sendLive).not.toHaveBeenCalled();
  });

  it('starts a fresh Claude Code session with a fresh UUID, no model or effort', async () => {
    const state = selectionSetup();
    const [target] = agentTargetCatalog.publish('selection-chat', selectionCwd, [claudeFresh]);
    const result = await state.handler(
      { agent: 'claude', message: 'Review', targetId: target!.targetId },
      state.context,
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe('completed');
    expect(result.live).toBe(false);
    expect(result.notice).toContain('Requested a new Claude Code session; separate task session');
    const runOptions = vi.mocked(state.runtime.runHeadless).mock.calls[0]![0];
    expect(runOptions.agent).toBe('claude');
    expect(runOptions.createSessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
    );
    expect(runOptions.link.sessionId).toBe(runOptions.createSessionId);
    expect(runOptions.startNew).toBeUndefined();
    expect(runOptions.model).toBeUndefined();
    expect(runOptions.effort).toBeUndefined();
    expect(runOptions.sessionTitle).toBe('Forge · Design');
    expect(state.runtime.sendLive).not.toHaveBeenCalled();
    expect(state.persist).toHaveBeenCalledOnce();
  });

  it('still refuses a codex task target with no model or effort', async () => {
    const state = selectionSetup();
    const [target] = agentTargetCatalog.publish('selection-chat', selectionCwd, [
      { agent: 'codex', kind: 'new_task', cwd: selectionCwd, title: 'Codex task' },
    ]);
    const result = await state.handler(
      { agent: 'codex', message: 'Review', targetId: target!.targetId },
      state.context,
    );
    expect(result.error).toBe('Selected task has no supported model/effort; nothing was sent.');
    expect(state.runtime.runHeadless).not.toHaveBeenCalled();
    expect(state.runtime.sendLive).not.toHaveBeenCalled();
  });

  it('passes listSessions(conversation) into rediscoverTarget so a chat-recorded session resolves on miss', async () => {
    const state = selectionSetup();
    vi.mocked(state.runtime.isLive).mockResolvedValue(false);
    vi.mocked(state.runtime.runHeadless).mockImplementationOnce(async (runOptions) => {
      runOptions.onSessionId(runOptions.createSessionId ?? runOptions.link.sessionId);
      return { status: 'completed', finalText: 'resumed recorded reply' };
    });
    const recordedId = '55555555-5555-4555-8555-555555555555';
    state.context.conversation.agentSessions = [
      {
        agent: 'claude',
        sessionId: recordedId,
        cwd: selectionCwd,
        title: 'Recorded only in chat',
        origin: 'new_task',
        createdAt: 1,
        lastUsedAt: 2,
      },
    ];
    discoveryMocks.claude.mockReturnValue([]);
    const recordedTargetId = stableTargetId(state.context.conversation.id, selectionCwd, {
      agent: 'claude',
      kind: 'existing_session',
      cwd: selectionCwd,
      sessionId: recordedId,
      title: 'Recorded only in chat',
    });

    const result = await state.handler(
      { agent: 'claude', message: 'Resume recorded session', targetId: recordedTargetId },
      state.context,
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe('completed');
    expect(state.runtime.runHeadless).toHaveBeenCalledWith(
      expect.objectContaining({
        link: expect.objectContaining({
          kind: 'claude',
          sessionId: recordedId,
          title: 'Recorded only in chat',
        }),
      }),
    );
  });
});
