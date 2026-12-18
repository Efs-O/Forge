import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentTargetCatalog, agentTargetCatalog } from '../../src/agentMesh/links/agentTargets';
import { link, unlink } from '../../src/agentMesh/links/chatAgentLinks';
import { askSelectedAgent } from '../../src/agentMesh/links/selectedAgentAsk';
import type {
  AskAgentServiceOptions,
  AskAgentContext,
} from '../../src/agentMesh/links/askAgentService';
import type { AskAgentRuntime } from '../../src/agentMesh/links/liveSessionDelivery';
import type { AgentLinksConfig } from '../../src/config/agentBusSchema';
import type { ForgeConfig } from '../../src/config/types';
import type { CheckpointSession } from '../../src/checkpoint/CheckpointStack';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import type { ToolHandlerContext } from '../../src/tools/ToolRegistry';
import { makeAskAgentTool } from '../../src/tools/askAgentTool';
import { makeListAgentTargetsTool } from '../../src/tools/listAgentTargetsTool';

const mocks = vi.hoisted(() => ({
  discover: vi.fn(),
  claude: vi.fn(),
  cli: vi.fn(),
  loggerInfo: vi.fn(),
}));

vi.mock('../../src/agentMesh/state/codexDiscovery', () => ({
  CodexDiscovery: class {
    discoverTargets = mocks.discover;
  },
}));
vi.mock('../../src/agentMesh/state/antigravityDiscovery', () => ({
  AntigravityDiscovery: class {
    discoverSessions = async () => [];
  },
}));
vi.mock('../../src/agentMesh/bus/claudePeer', () => ({ readClaudeSessions: mocks.claude }));
vi.mock('../../src/agentMesh/bus/claudeSessionStore', () => ({
  listClaudeTranscriptsForCwd: async () => [],
  findClaudeTranscriptInStore: async () => undefined,
  readClaudeTranscriptMeta: async (_filePath: string, sessionId: string) => ({ title: sessionId }),
}));
vi.mock('../../src/cliAgents/resolveCliExecutable', () => ({
  resolveCliExecutable: mocks.cli,
}));
vi.mock('../../src/util/logger', () => ({
  getLogger: () => ({
    info: mocks.loggerInfo,
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

const cwd = process.cwd();
const CHAT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CHAT_ID = '22222222-2222-4222-8222-222222222222';
const CLAUDE_SESSION_ID = '33333333-3333-4333-8333-333333333333';

function makeConversation(id = CHAT_ID): ConversationRuntime {
  return {
    id,
    title: 'Design chat',
    createdAt: 1,
    updatedAt: 1,
    messages: [],
  };
}

function makeContext(conversation = makeConversation()): AskAgentContext {
  const checkpoint = {} as CheckpointSession;
  return {
    conversation,
    checkpoint,
    signal: new AbortController().signal,
    workspaceRoot: cwd,
    persistConversation: vi.fn(),
  };
}

function makeConfig(enabled = true): ForgeConfig {
  return {
    agent_bus: {
      enabled,
      codex_cli: 'codex',
      claude_cli: 'claude',
      antigravity_cli: 'agy',
    },
  } as ForgeConfig;
}

function makeRuntime(overrides: Partial<AskAgentRuntime> = {}): AskAgentRuntime {
  return {
    openPanel: vi.fn<AskAgentRuntime['openPanel']>(async () => 'opened'),
    isLive: vi.fn<AskAgentRuntime['isLive']>(async () => true),
    sendLive: vi.fn<AskAgentRuntime['sendLive']>(async () => ({
      status: 'completed',
      finalText: 'linked reply',
    })),
    runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (args) => {
      args.onSessionId?.('44444444-4444-4444-8444-444444444444');
      return { status: 'completed', finalText: 'new task reply' };
    }),
    ...overrides,
  };
}

function makeOptions(runtime = makeRuntime(), cfg = makeConfig()): AskAgentServiceOptions {
  return {
    getConfig: () => cfg,
    runtime,
    getLinkConfig: () => ({ open_panel: 'never' }) as AgentLinksConfig,
  };
}

describe('ask_agent expired target_id handling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T12:00:00Z'));
    mocks.loggerInfo.mockClear();
    mocks.cli.mockResolvedValue('cli-executable');
    mocks.claude.mockReturnValue([]);
    mocks.discover.mockResolvedValue({
      models: [
        {
          id: 'codex-model',
          model: 'gpt-5-codex',
          displayName: 'GPT-5 Codex',
          supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
        },
      ],
      threads: [],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('AC1: routes an expired existing_session target_id to the linked session when still linked', async () => {
    const conversation = makeConversation();
    link(conversation, {
      kind: 'claude',
      sessionId: CLAUDE_SESSION_ID,
      cwd,
      title: 'Linked Claude',
      linkedAt: Date.now(),
      lastUsedAt: Date.now(),
      origin: 'user-set',
    });
    const [target] = agentTargetCatalog.publish(CHAT_ID, cwd, [
      {
        agent: 'claude',
        kind: 'existing_session',
        cwd,
        title: 'Linked Claude',
        sessionId: CLAUDE_SESSION_ID,
      },
    ]);

    vi.advanceTimersByTime(50 * 60_000 + 1);

    const runtime = makeRuntime();
    const result = await askSelectedAgent(
      { agent: 'claude', message: 'Check status', targetId: target!.targetId },
      makeContext(conversation),
      makeOptions(runtime),
    );

    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('linked reply');
    expect(runtime.sendLive).toHaveBeenCalledTimes(1);
    expect(runtime.runHeadless).not.toHaveBeenCalled();
    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      expect.stringContaining('"resolvedFrom":"retired"'),
    );
  });

  it('AC2: routes a publish()-replaced existing_session target_id to the linked session', async () => {
    const conversation = makeConversation();
    link(conversation, {
      kind: 'claude',
      sessionId: CLAUDE_SESSION_ID,
      cwd,
      title: 'Linked Claude',
      linkedAt: Date.now(),
      lastUsedAt: Date.now(),
      origin: 'user-set',
    });
    const [oldTarget] = agentTargetCatalog.publish(CHAT_ID, cwd, [
      {
        agent: 'claude',
        kind: 'existing_session',
        cwd,
        title: 'Linked Claude',
        sessionId: CLAUDE_SESSION_ID,
      },
    ]);
    // Replace snapshot with a new_task-only listing (no existing_session)
    agentTargetCatalog.publish(CHAT_ID, cwd, [
      { agent: 'claude', kind: 'new_task', cwd, title: 'Claude Code (new session)' },
    ]);

    const runtime = makeRuntime();
    const result = await askSelectedAgent(
      { agent: 'claude', message: 'Follow up', targetId: oldTarget!.targetId },
      makeContext(conversation),
      makeOptions(runtime),
    );

    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('linked reply');
    expect(runtime.sendLive).toHaveBeenCalledTimes(1);
    expect(runtime.runHeadless).not.toHaveBeenCalled();
  });

  it('AC3: refuses an expired existing_session target_id whose link was removed with safety-net text', async () => {
    const conversation = makeConversation();
    link(conversation, {
      kind: 'claude',
      sessionId: CLAUDE_SESSION_ID,
      cwd,
      title: 'Linked Claude',
      linkedAt: Date.now(),
      lastUsedAt: Date.now(),
      origin: 'user-set',
    });
    const [target] = agentTargetCatalog.publish(CHAT_ID, cwd, [
      {
        agent: 'claude',
        kind: 'existing_session',
        cwd,
        title: 'Linked Claude',
        sessionId: CLAUDE_SESSION_ID,
      },
    ]);

    vi.advanceTimersByTime(50 * 60_000 + 1);
    unlink(conversation, 'claude');

    const runtime = makeRuntime();
    await expect(
      askSelectedAgent(
        { agent: 'claude', message: 'Follow up', targetId: target!.targetId },
        makeContext(conversation),
        makeOptions(runtime),
      ),
    ).rejects.toThrow(
      `target_id ${target!.targetId} expired. Leave out target_id to reach this chat's linked claude, or call list_agent_targets with kind: existing_session (or no kind). kind: new_task does not show running sessions.`,
    );
    expect(runtime.sendLive).not.toHaveBeenCalled();
    expect(runtime.runHeadless).not.toHaveBeenCalled();
  });

  it('AC4: re-resolves an expired new_task target_id by identity and refuses if none matches', async () => {
    const [codexTarget] = agentTargetCatalog.publish(CHAT_ID, cwd, [
      {
        agent: 'codex',
        kind: 'new_task',
        cwd,
        title: 'GPT-5 Codex / high',
        model: 'gpt-5-codex',
        effort: 'high',
      },
    ]);

    vi.advanceTimersByTime(50 * 60_000 + 1);

    const runtime = makeRuntime();
    const result = await askSelectedAgent(
      { agent: 'codex', message: 'Run task', targetId: codexTarget!.targetId },
      makeContext(),
      makeOptions(runtime),
    );

    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('new task reply');
    expect(runtime.runHeadless).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'codex',
        model: 'gpt-5-codex',
        effort: 'high',
      }),
    );

    // Now expire and make discovery return no matching model/effort
    const [missingTarget] = agentTargetCatalog.publish(CHAT_ID, cwd, [
      {
        agent: 'codex',
        kind: 'new_task',
        cwd,
        title: 'Retired Model / ultra',
        model: 'retired-model',
        effort: 'ultra',
      },
    ]);
    vi.advanceTimersByTime(50 * 60_000 + 1);

    await expect(
      askSelectedAgent(
        { agent: 'codex', message: 'Run task', targetId: missingTarget!.targetId },
        makeContext(),
        makeOptions(runtime),
      ),
    ).rejects.toThrow(`target_id ${missingTarget!.targetId} expired.`);
  });

  it('AC5: never resolves another chat retired target_id', async () => {
    const otherConversation = makeConversation(OTHER_CHAT_ID);
    link(otherConversation, {
      kind: 'claude',
      sessionId: CLAUDE_SESSION_ID,
      cwd,
      title: 'Other Linked Claude',
      linkedAt: Date.now(),
      lastUsedAt: Date.now(),
      origin: 'user-set',
    });
    const [target] = agentTargetCatalog.publish(CHAT_ID, cwd, [
      {
        agent: 'claude',
        kind: 'existing_session',
        cwd,
        title: 'Linked Claude',
        sessionId: CLAUDE_SESSION_ID,
      },
    ]);

    vi.advanceTimersByTime(50 * 60_000 + 1);

    await expect(
      askSelectedAgent(
        { agent: 'claude', message: 'Hijack', targetId: target!.targetId },
        makeContext(otherConversation),
        makeOptions(),
      ),
    ).rejects.toThrow('CLI target is unknown or expired');
  });

  it('AC6: bounds the retired map to 64 entries and prunes entries after 24 h', () => {
    const catalog = new AgentTargetCatalog();
    const publishedIds: string[] = [];
    for (let i = 0; i < 65; i++) {
      const [item] = catalog.publish(CHAT_ID, cwd, [
        { agent: 'claude', kind: 'new_task', cwd, title: `Task ${i}`, model: `model-${i}` },
      ]);
      publishedIds.push(item!.targetId);
    }
    // Replacing 65 times retired the first 64; publishing one more retires #65 and evicts #1.
    catalog.publish(CHAT_ID, cwd, []);

    expect(catalog.findRetired(CHAT_ID, cwd, publishedIds[0]!)).toBeUndefined();
    expect(catalog.findRetired(CHAT_ID, cwd, publishedIds[1]!)).toBeDefined();
    expect(catalog.findRetired(CHAT_ID, cwd, publishedIds[64]!)).toBeDefined();

    // Advance 24 hours: all retired entries are pruned
    vi.advanceTimersByTime(24 * 60 * 60_000);
    expect(catalog.findRetired(CHAT_ID, cwd, publishedIds[1]!)).toBeUndefined();
    expect(catalog.findRetired(CHAT_ID, cwd, publishedIds[64]!)).toBeUndefined();
  });

  it('AC7: updates ask_agent target_id and list_agent_targets kind descriptions and default listing', async () => {
    const cfg = makeConfig();
    const askTool = makeAskAgentTool({ getConfig: () => cfg, getStarter: () => undefined });
    const listTool = makeListAgentTargetsTool(
      () => cfg,
      () => cwd,
    );

    const askProps = askTool.definition.function.parameters.properties as Record<
      string,
      { description?: string }
    >;
    expect(askProps['target_id']?.description).toBe(
      "Leave out target_id to reach this chat's linked session; use it only to pick a target from list_agent_targets, which expires after 50 minutes.",
    );

    const listProps = listTool.definition.function.parameters.properties as Record<
      string,
      { description?: string }
    >;
    expect(listProps['kind']?.description).toBe(
      'new_task lists only targets that start a new session; existing_session lists the sessions you can ask now; leave kind out to see both.',
    );

    // Leaving kind out returns both new_task and existing_session
    mocks.claude.mockReturnValue([
      { sessionId: CLAUDE_SESSION_ID, name: 'Live Claude', cwd, sdk: false },
    ]);
    const toolContext: ToolHandlerContext = {
      conversation: makeConversation(),
      beforeMutate: async () => undefined,
    };
    const listed = JSON.parse((await listTool.handler({}, toolContext)) as string) as {
      cli_agents: { targets: Array<{ kind: string; agent: string }> };
    };
    expect(listed.cli_agents.targets.some((t) => t.kind === 'new_task')).toBe(true);
    expect(listed.cli_agents.targets.some((t) => t.kind === 'existing_session')).toBe(true);
  });
});
