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
import type { AskAgentRequest } from '../../src/agentMesh/links/askAgentRequest';
import type { AskAgentRuntime } from '../../src/agentMesh/links/liveSessionDelivery';
import type { AskAgentContext } from '../../src/agentMesh/links/askAgentService';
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
  args.onSessionId?.('reported-session');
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
    expect(result.notice).toContain('reported-session');
    expect(result.notice).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/u);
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
      'CLI target is unknown or expired. Call list_agent_targets again; nothing was sent.',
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
      'CLI target is unknown or expired. Call list_agent_targets again; nothing was sent. Rediscovery: Antigravity discovery failed: agy CLI not found on PATH',
    );
  });
});
