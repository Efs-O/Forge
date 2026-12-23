import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentTargetCatalog } from '../../src/agentMesh/links/agentTargets';
import {
  makeAskAgentHandler,
  type AskAgentContext,
  type AskAgentRuntime,
} from '../../src/agentMesh/links/askAgentService';
import { link, type AgentKind } from '../../src/agentMesh/links/chatAgentLinks';
import { findSession } from '../../src/agentMesh/links/chatAgentSessions';
import type { CheckpointSession } from '../../src/checkpoint/CheckpointStack';
import { AgentBusConfigSchema, type AgentLinksConfig } from '../../src/config/agentBusSchema';
import type { ForgeConfig } from '../../src/config/types';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import type { ToolHandlerContext } from '../../src/tools/ToolRegistry';
import { makeListAgentTargetsTool } from '../../src/tools/listAgentTargetsTool';

const storeMocks = vi.hoisted(() => ({
  codexDiscoverTargets: vi.fn(),
  codexDiscoverAll: vi.fn(),
  agyDiscoverSessions: vi.fn(),
  readClaudeSessions: vi.fn(),
  listClaudeTranscriptsForCwd: vi.fn(),
  findClaudeTranscriptInStore: vi.fn(),
  readClaudeTranscriptMeta: vi.fn(),
  resolveCliExecutable: vi.fn(),
}));

vi.mock('../../src/agentMesh/state/codexDiscovery', () => ({
  CodexDiscovery: class {
    discoverTargets = storeMocks.codexDiscoverTargets;
    discover = storeMocks.codexDiscoverAll;
  },
}));
vi.mock('../../src/agentMesh/state/antigravityDiscovery', () => ({
  AntigravityDiscovery: class {
    discoverSessions = storeMocks.agyDiscoverSessions;
  },
}));
vi.mock('../../src/agentMesh/bus/claudePeer', () => ({
  readClaudeSessions: storeMocks.readClaudeSessions,
  claudeSessionsDir: () => '.claude/sessions',
}));
vi.mock('../../src/agentMesh/bus/claudeSessionStore', () => ({
  listClaudeTranscriptsForCwd: storeMocks.listClaudeTranscriptsForCwd,
  findClaudeTranscriptInStore: storeMocks.findClaudeTranscriptInStore,
  readClaudeTranscriptMeta: storeMocks.readClaudeTranscriptMeta,
}));
vi.mock('../../src/cliAgents/resolveCliExecutable', () => ({
  resolveCliExecutable: storeMocks.resolveCliExecutable,
}));

const cwd = 'C:/repo';
const AGENTS = ['claude', 'codex', 'antigravity'] as const;
type MatrixAgent = (typeof AGENTS)[number];

const SESSION_IDS: Record<MatrixAgent, { first: string; second: string; replacement: string }> = {
  claude: {
    first: '11111111-1111-4111-8111-111111111101',
    second: '11111111-1111-4111-8111-111111111102',
    replacement: '11111111-1111-4111-8111-111111111103',
  },
  codex: {
    first: '22222222-2222-4222-8222-222222222201',
    second: '22222222-2222-4222-8222-222222222202',
    replacement: '22222222-2222-4222-8222-222222222203',
  },
  antigravity: {
    first: '33333333-3333-4333-8333-333333333301',
    second: '33333333-3333-4333-8333-333333333302',
    replacement: '33333333-3333-4333-8333-333333333303',
  },
};

function makeConfig(): ForgeConfig {
  return {
    agent_bus: AgentBusConfigSchema.parse({
      enabled: true,
      claude_cli: 'claude',
      codex_cli: 'codex',
      antigravity_cli: 'agy',
    }),
  } as ForgeConfig;
}

function makeConversation(id = 'reach-chat-1'): ConversationRuntime {
  return {
    id,
    title: 'Reachability chat',
    createdAt: 1,
    updatedAt: 1,
    messages: [],
  };
}

function makeContext(conversation: ConversationRuntime): AskAgentContext {
  const checkpoint = {
    prepareWorkspace: vi.fn(async () => ({
      finish: async () => undefined,
      discard: async () => undefined,
    })),
  } as unknown as CheckpointSession;
  return {
    conversation,
    checkpoint,
    signal: new AbortController().signal,
    workspaceRoot: cwd,
    persistConversation: vi.fn(),
  };
}

interface FakeCliState {
  live: boolean;
  nextSessionId: string;
  lastDeliveredSessionId?: string;
  lastTransport?: 'live' | 'headless';
  gone?: boolean;
  locked?: boolean;
}

function makeHarness(agent: MatrixAgent) {
  const ids = SESSION_IDS[agent];
  const state: FakeCliState = {
    live: false,
    nextSessionId: ids.first,
  };
  let mintedIndex = 0;
  const mintedIds = [ids.first, ids.second];

  const runtime: AskAgentRuntime = {
    openPanel: vi.fn<AskAgentRuntime['openPanel']>(async () => 'unavailable'),
    isLive: vi.fn<AskAgentRuntime['isLive']>(async () => state.live),
    hasLocalTranscript: vi.fn(() => true),
    sendLive: vi.fn<AskAgentRuntime['sendLive']>(async (_agent, targetLink) => {
      state.lastDeliveredSessionId = targetLink.sessionId;
      state.lastTransport = 'live';
      return {
        status: 'completed',
        finalText: `live reply from ${targetLink.sessionId}`,
      };
    }),
    runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (args) => {
      if (state.gone) {
        return {
          status: 'failed',
          finalText: '',
          error:
            agent === 'antigravity'
              ? `conversation "${args.link.sessionId}" not found`
              : `session ${args.link.sessionId} not found`,
          sessionGone: true,
        };
      }
      if (state.locked) {
        return {
          status: 'failed',
          finalText: '',
          error: 'Another Codex process holds the writer lock for this thread.',
          sessionLocked: true,
        };
      }
      const reportedId = args.createSessionId
        ? args.createSessionId
        : args.link.sessionId === 'pending-codex-session'
          ? state.nextSessionId
          : args.link.sessionId;
      state.lastDeliveredSessionId = reportedId;
      state.lastTransport = 'headless';
      args.onSessionId?.(reportedId);
      return {
        status: 'completed',
        finalText: `headless reply from ${reportedId}`,
      };
    }),
  };

  const config = makeConfig();
  const handler = makeAskAgentHandler({
    getConfig: () => config,
    runtime,
    getLinkConfig: () =>
      ({
        open_panel: 'never',
        panel_live_timeout_ms: 50,
        codex_liveness_timeout_ms: 50,
        headless_timeout_ms: 5_000,
      }) as AgentLinksConfig,
    createSessionId: () => mintedIds[mintedIndex++] ?? ids.second,
  });

  const listTool = makeListAgentTargetsTool(
    () => config,
    () => cwd,
  );

  return { state, runtime, handler, listTool };
}

async function listCliTargets(
  listTool: ReturnType<typeof makeListAgentTargetsTool>,
  conversation: ConversationRuntime,
) {
  return JSON.parse(
    (await listTool.handler({}, { conversation } as unknown as ToolHandlerContext)) as string,
  ) as {
    cli_agents: {
      targets: Array<{
        agent: AgentKind;
        kind: 'new_task' | 'existing_session';
        target_id?: string;
        session_id?: string;
        this_chat?: boolean;
        title: string;
        state?: string;
      }>;
    };
  };
}

describe('agent session reachability matrix (AC3, AC4, AC5, AC6, AC7, AC16)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T10:00:00Z'));
    storeMocks.resolveCliExecutable.mockResolvedValue('resolved-cli');
    storeMocks.codexDiscoverTargets.mockResolvedValue({
      models: [
        {
          model: 'gpt-5',
          displayName: 'GPT-5',
          supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
        },
      ],
      threads: [],
    });
    storeMocks.codexDiscoverAll.mockResolvedValue({ models: [], threads: [] });
    storeMocks.agyDiscoverSessions.mockResolvedValue([]);
    storeMocks.readClaudeSessions.mockReturnValue([]);
    storeMocks.listClaudeTranscriptsForCwd.mockResolvedValue([]);
    storeMocks.findClaudeTranscriptInStore.mockResolvedValue(undefined);
    storeMocks.readClaudeTranscriptMeta.mockResolvedValue({ title: 'meta' });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  describe.each(AGENTS)('%s reachability across the 6 lifecycle events', (agent) => {
    it('reaches the exact first session id across all 6 events and keeps new_task target_id working a day later', async () => {
      const conversation = makeConversation(`matrix-${agent}`);
      const context = makeContext(conversation);
      const { state, runtime, handler, listTool } = makeHarness(agent);

      // Initial listing: pick the agent's new_task target_id.
      const initialList = await listCliTargets(listTool, conversation);
      const newTaskRow = initialList.cli_agents.targets.find(
        (t) => t.agent === agent && t.kind === 'new_task',
      );
      expect(newTaskRow?.target_id).toBeTruthy();

      // Start the first task via target_id.
      const firstAck = await handler(
        {
          agent,
          message: 'start task',
          subject: 'Reach test',
          targetId: newTaskRow!.target_id!,
        },
        context,
      );
      expect(firstAck.status).toBe('completed');
      const firstSessionId = state.lastDeliveredSessionId!;
      expect(firstSessionId).toBeTruthy();
      expect(firstAck.notice).toContain(firstSessionId);
      expect(findSession(conversation, agent, firstSessionId)).toMatchObject({
        agent,
        sessionId: firstSessionId,
        title: 'Reach test',
      });

      // 1. Just finished (not live → resumed headlessly via session_id, AC3 & AC4).
      state.live = false;
      const justFinished = await handler(
        { agent, message: 'event 1', sessionId: firstSessionId },
        context,
      );
      expect(justFinished.status).toBe('completed');
      expect(state.lastDeliveredSessionId).toBe(firstSessionId);
      expect(state.lastTransport).toBe('headless');

      // 2. A day later (fake timers: nothing expires, AC3 & AC16).
      vi.advanceTimersByTime(24 * 60 * 60_000);
      const dayLater = await handler(
        { agent, message: 'event 2', sessionId: firstSessionId },
        context,
      );
      expect(dayLater.status).toBe('completed');
      expect(state.lastDeliveredSessionId).toBe(firstSessionId);

      // 3. After a later listing (listed row carries session_id, this_chat: true, no target_id).
      const laterList = await listCliTargets(listTool, conversation);
      const recordedRow = laterList.cli_agents.targets.find(
        (t) =>
          t.agent === agent && t.kind === 'existing_session' && t.session_id === firstSessionId,
      );
      expect(recordedRow).toMatchObject({
        agent,
        kind: 'existing_session',
        session_id: firstSessionId,
        this_chat: true,
        title: 'Reach test',
      });
      expect(recordedRow?.target_id).toBeUndefined();
      const afterListing = await handler(
        { agent, message: 'event 3', sessionId: firstSessionId },
        context,
      );
      expect(afterListing.status).toBe('completed');
      expect(state.lastDeliveredSessionId).toBe(firstSessionId);

      // 4. After catalog re-creation / reload (evict chat from catalog).
      for (let i = 0; i < 64; i++) {
        agentTargetCatalog.publish(`reload-evictor-${i}`, cwd, []);
      }
      const afterReload = await handler(
        { agent, message: 'event 4', sessionId: firstSessionId },
        context,
      );
      expect(afterReload.status).toBe('completed');
      expect(state.lastDeliveredSessionId).toBe(firstSessionId);

      // 5. After the agent's process exited (live send -> process exit -> headless resume, AC4).
      state.live = true;
      const whileLive = await handler(
        { agent, message: 'event 5a', sessionId: firstSessionId },
        context,
      );
      expect(whileLive.status).toBe('completed');
      expect(state.lastTransport).toBe('live');

      state.live = false;
      const afterExit = await handler(
        { agent, message: 'event 5b', sessionId: firstSessionId },
        context,
      );
      expect(afterExit.status).toBe('completed');
      expect(state.lastTransport).toBe('headless');
      expect(state.lastDeliveredSessionId).toBe(firstSessionId);

      // 6. After the link was replaced (session_id still reaches firstSessionId, not replacement).
      link(conversation, {
        kind: agent,
        sessionId: SESSION_IDS[agent].replacement,
        cwd,
        title: 'Replacement link',
        linkedAt: Date.now(),
        lastUsedAt: Date.now(),
        origin: 'forge-created',
      });
      const afterReplace = await handler(
        { agent, message: 'event 6', sessionId: firstSessionId },
        context,
      );
      expect(afterReplace.status).toBe('completed');
      expect(state.lastDeliveredSessionId).toBe(firstSessionId);
      expect(conversation.agentLinks?.[agent]?.sessionId).toBe(SESSION_IDS[agent].replacement);

      // new_task target_id from the first listing still starts a new session a day later (AC16).
      state.nextSessionId = SESSION_IDS[agent].second;
      const secondTask = await handler(
        {
          agent,
          message: 'second task a day later',
          subject: 'Second task',
          targetId: newTaskRow!.target_id!,
        },
        context,
      );
      expect(secondTask.status).toBe('completed');
      expect(state.lastDeliveredSessionId).toBeTruthy();
      expect(state.lastDeliveredSessionId).not.toBe(firstSessionId);
      expect(runtime.runHeadless).toHaveBeenCalled();
    });
  });

  describe('refusal cases', () => {
    it('gone -> refuses, sends nothing new, and removes the recorded entry (AC5)', async () => {
      const conversation = makeConversation('refuse-gone');
      const context = makeContext(conversation);
      const { state, handler, listTool } = makeHarness('antigravity');

      const listed = await listCliTargets(listTool, conversation);
      const newTask = listed.cli_agents.targets.find(
        (t) => t.agent === 'antigravity' && t.kind === 'new_task',
      )!;
      await handler(
        { agent: 'antigravity', message: 'start', targetId: newTask.target_id! },
        context,
      );
      const id = state.lastDeliveredSessionId!;
      expect(findSession(conversation, 'antigravity', id)).toBeDefined();

      state.gone = true;
      const refused = await handler(
        { agent: 'antigravity', message: 'resume', sessionId: id },
        context,
      );
      expect(refused.status).toBe('failed');
      expect(refused.error).toContain(id);
      expect(refused.error).toContain('no longer exists');
      expect(findSession(conversation, 'antigravity', id)).toBeUndefined();
    });

    it('locked -> refuses with writer conflict and keeps the recorded entry (AC6)', async () => {
      const conversation = makeConversation('refuse-locked');
      const context = makeContext(conversation);
      const { state, handler, listTool } = makeHarness('codex');

      const listed = await listCliTargets(listTool, conversation);
      const newTask = listed.cli_agents.targets.find(
        (t) => t.agent === 'codex' && t.kind === 'new_task',
      )!;
      await handler({ agent: 'codex', message: 'start', targetId: newTask.target_id! }, context);
      const id = SESSION_IDS.codex.first;

      state.locked = true;
      const refused = await handler({ agent: 'codex', message: 'resume', sessionId: id }, context);
      expect(refused.status).toBe('failed');
      expect(refused.error).toContain('open in another Codex window');
      expect(findSession(conversation, 'codex', id)).toBeDefined();
    });

    it('unknown session_id -> refuses without spawning any CLI process (AC7)', async () => {
      const conversation = makeConversation('refuse-unknown');
      const context = makeContext(conversation);
      const { runtime, handler } = makeHarness('claude');

      const unknownId = '99999999-9999-4999-8999-999999999999';
      const refused = await handler(
        { agent: 'claude', message: 'ping', sessionId: unknownId },
        context,
      );
      expect(refused.status).toBe('failed');
      expect(refused.error).toContain(unknownId);
      expect(refused.error).toContain('nothing was sent');
      expect(runtime.runHeadless).not.toHaveBeenCalled();
      expect(runtime.sendLive).not.toHaveBeenCalled();
    });

    // claude, codex and antigravity now resume a session recorded in another
    // folder that still exists (ExplicitSessionDelivery.test.ts pins that);
    // the mismatch refusal fires for copilot, or for a folder that is gone.
    it('other folder that is gone -> refuses naming the folder without spawning any CLI process (AC7)', async () => {
      const conversation = makeConversation('refuse-folder');
      const context = makeContext(conversation);
      const { runtime, handler } = makeHarness('claude');
      const otherFolderId = '88888888-8888-4888-8888-888888888888';

      storeMocks.findClaudeTranscriptInStore.mockResolvedValueOnce({
        sessionId: otherFolderId,
        cwd: 'C:/other-repo',
        title: 'Other repo task',
      });

      const refused = await handler(
        { agent: 'claude', message: 'ping', sessionId: otherFolderId },
        context,
      );
      expect(refused.status).toBe('failed');
      expect(refused.error).toContain('C:/other-repo');
      expect(refused.error).toContain('no longer exists');
      expect(runtime.runHeadless).not.toHaveBeenCalled();
    });

    it('unknown target_id after reload with no rediscovery match -> refuses "not available now", never "expired" (AC16)', async () => {
      const conversation = makeConversation('refuse-target');
      const context = makeContext(conversation);
      const { runtime, handler } = makeHarness('claude');
      const unknownTargetId = '77777777-7777-4777-8777-777777777777';

      const result = await handler(
        { agent: 'claude', message: 'ping', targetId: unknownTargetId },
        context,
      );
      expect(result.status).toBe('failed');
      expect(result.error).toContain(
        `target ${unknownTargetId} is not available now; nothing was sent. Call list_agent_targets.`,
      );
      expect(result.error?.toLowerCase()).not.toContain('expired');
      expect(runtime.runHeadless).not.toHaveBeenCalled();
    });
  });
});
