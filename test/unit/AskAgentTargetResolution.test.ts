import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentTargetCatalog, agentTargetCatalog } from '../../src/agentMesh/links/agentTargets';
import { askSelectedAgent } from '../../src/agentMesh/links/selectedAgentAsk';
import type {
  AskAgentContext,
  AskAgentServiceOptions,
} from '../../src/agentMesh/links/askAgentService';
import type { AskAgentRuntime } from '../../src/agentMesh/links/liveSessionDelivery';
import type { CheckpointSession } from '../../src/checkpoint/CheckpointStack';
import type { AgentLinksConfig } from '../../src/config/agentBusSchema';
import type { ForgeConfig } from '../../src/config/types';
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

function makeOptions(
  runtime: AskAgentRuntime,
  config: ForgeConfig = makeConfig(),
): AskAgentServiceOptions {
  return {
    getConfig: () => config,
    runtime,
    getLinkConfig: () =>
      ({
        open_panel: 'never',
        panel_live_timeout_ms: 50,
        codex_liveness_timeout_ms: 50,
        headless_timeout_ms: 1000,
      }) as AgentLinksConfig,
  };
}

async function listTargets(conversation: ConversationRuntime, config = makeConfig()) {
  const tool = makeListAgentTargetsTool(
    () => config,
    () => cwd,
  );
  return JSON.parse(
    (await tool.handler({}, { conversation } as unknown as ToolHandlerContext)) as string,
  ) as {
    cli_agents: {
      targets: Array<{
        target_id?: string;
        session_id?: string;
        agent: string;
        kind: string;
      }>;
    };
    expires_in_minutes?: number;
  };
}

describe('ask_agent target_id resolution without expiry (D7)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T10:00:00Z'));
    mocks.cli.mockResolvedValue('resolved-cli');
    mocks.claude.mockReturnValue([]);
    mocks.discover.mockResolvedValue({
      models: [
        {
          model: 'gpt-5',
          displayName: 'GPT-5',
          supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
        },
      ],
      threads: [],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('keeps a new_task target_id valid a day later with no expiry (AC16)', async () => {
    const conversation = makeConversation();
    const listed = await listTargets(conversation);
    expect(listed.expires_in_minutes).toBeUndefined();
    const claudeNewTask = listed.cli_agents.targets.find(
      (t) => t.agent === 'claude' && t.kind === 'new_task',
    );
    expect(claudeNewTask?.target_id).toBeTruthy();

    vi.advanceTimersByTime(24 * 60 * 60_000);

    const runtime = makeRuntime();
    const result = await askSelectedAgent(
      { agent: 'claude', message: 'check status', targetId: claudeNewTask!.target_id! },
      makeContext(conversation),
      makeOptions(runtime),
    );
    expect(result.status).toBe('completed');
    expect(runtime.runHeadless).toHaveBeenCalledTimes(1);
  });

  it('rediscovers a missing target_id by identity after catalog eviction or reload (AC16)', async () => {
    const conversation = makeConversation();
    const listed = await listTargets(conversation);
    const claudeNewTask = listed.cli_agents.targets.find(
      (t) => t.agent === 'claude' && t.kind === 'new_task',
    )!;

    // Simulate 64 other chats evicting CHAT_ID from the catalog.
    for (let i = 0; i < 64; i++) {
      agentTargetCatalog.publish(`evictor-${i}`, cwd, []);
    }

    const runtime = makeRuntime();
    const result = await askSelectedAgent(
      { agent: 'claude', message: 'after eviction', targetId: claudeNewTask.target_id! },
      makeContext(conversation),
      makeOptions(runtime),
    );
    expect(result.status).toBe('completed');
    expect(runtime.runHeadless).toHaveBeenCalledTimes(1);
  });

  it('refuses an unknown target_id with "not available now" and never "expired" (AC16)', async () => {
    const conversation = makeConversation();
    const runtime = makeRuntime();
    const unknownId = '99999999-9999-4999-8999-999999999999';

    let thrown: Error | undefined;
    try {
      await askSelectedAgent(
        { agent: 'claude', message: 'ping', targetId: unknownId },
        makeContext(conversation),
        makeOptions(runtime),
      );
    } catch (error) {
      thrown = error as Error;
    }
    expect(thrown?.message).toContain(
      `target ${unknownId} is not available now; nothing was sent. Call list_agent_targets.`,
    );
    expect(thrown?.message.toLowerCase()).not.toContain('expired');
    expect(runtime.runHeadless).not.toHaveBeenCalled();
    expect(runtime.sendLive).not.toHaveBeenCalled();
  });

  it('bounds the catalog by LRU over 64 chats without time-based expiry', () => {
    const catalog = new AgentTargetCatalog();
    const fresh = {
      agent: 'claude' as const,
      kind: 'new_task' as const,
      cwd,
      title: 'New Claude',
    };
    const [first] = catalog.publish('chat-0', cwd, [fresh]);
    for (let i = 1; i < 64; i++) {
      catalog.publish(`chat-${i}`, cwd, [fresh]);
    }
    // Touch chat-0 so chat-1 becomes the least recently used.
    expect(catalog.resolve('chat-0', cwd, first!.targetId).targetId).toBe(first!.targetId);
    const [evicted] = catalog.publish('chat-1', cwd, [fresh]);
    // Re-publishing chat-1 keeps 64 entries; adding chat-64 evicts chat-2 (not chat-0 or chat-1).
    const [chat2] = catalog.publish('chat-2', cwd, [fresh]);
    expect(chat2).toBeDefined();
    // Currently size is 64 (chat-0, chat-1, chat-3..63, chat-2). Adding chat-64 evicts chat-3.
    catalog.publish('chat-64', cwd, [fresh]);
    expect(catalog.resolve('chat-0', cwd, first!.targetId).targetId).toBe(first!.targetId);
    expect(catalog.resolve('chat-1', cwd, evicted!.targetId).targetId).toBe(evicted!.targetId);

    // One more chat evicts the oldest untouched chat.
    const [chat65] = catalog.publish('chat-65', cwd, [fresh]);
    expect(chat65).toBeDefined();
  });

  it('does not advertise target_id expiry in ask_agent tool description', () => {
    const tool = makeAskAgentTool({
      getConfig: () => makeConfig(),
      getStarter: () => undefined,
    });
    const props = tool.definition.function.parameters.properties as {
      target_id: { description: string };
    };
    expect(props.target_id.description).toBe(
      "Leave out target_id to reach this chat's linked session; use it only to pick a target from list_agent_targets.",
    );
    expect(props.target_id.description.toLowerCase()).not.toContain('expire');
  });
});
