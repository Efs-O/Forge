import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  AgentTargetCatalog,
  agentTargetCatalog,
  discoverAgentTargets,
  rediscoverTarget,
  stableTargetId,
  TARGET_TTL_MS,
} from '../../src/agentMesh/links/agentTargets';
import {
  makeAskAgentHandler,
  type AskAgentRuntime,
} from '../../src/agentMesh/links/askAgentService';
import { resolvesToConfiguredModel } from '../../src/config/modelReferences';
import {
  NO_OTHER_HANDOFF_TARGET,
  currentModelLine,
  handoffModelLines,
  hasHandoffTargets,
  makeListAgentTargetsTool,
} from '../../src/tools/listAgentTargetsTool';
import { makeAskAgentTool } from '../../src/tools/askAgentTool';
import type { ForgeConfig } from '../../src/config/types';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import type { CheckpointSession } from '../../src/checkpoint/CheckpointStack';
import type { ToolHandlerContext } from '../../src/tools/ToolRegistry';

const mocks = vi.hoisted(() => ({ discover: vi.fn(), claude: vi.fn(), cli: vi.fn() }));
vi.mock('../../src/agentMesh/state/codexDiscovery', () => ({
  CodexDiscovery: class {
    discoverTargets = mocks.discover;
  },
}));
vi.mock('../../src/agentMesh/bus/claudePeer', () => ({ readClaudeSessions: mocks.claude }));
vi.mock('../../src/cliAgents/resolveCliExecutable', () => ({
  resolveCliExecutable: mocks.cli,
}));

const cwd = process.cwd();
const config = {
  agent_bus: {
    enabled: true,
    codex_cli: 'codex',
    codex_model: 'saved-default',
    antigravity_cli: 'agy',
    // The owner's review default: a configured model must be visible on the row
    // rather than hidden behind a nameless entry.
    antigravity_model: 'gemini-4-neon-medium',
  },
} as ForgeConfig;
const fresh = {
  agent: 'codex' as const,
  kind: 'new_task' as const,
  cwd,
  title: 'Runtime / ultra',
  model: 'new-runtime-model',
  effort: 'ultra',
};
const claudeNew = {
  agent: 'claude' as const,
  kind: 'new_task' as const,
  cwd,
  title: 'Claude Code (new session)',
};
/** Antigravity has no discovery command, so the row is one entry carrying the
 *  configured model and nothing else — no effort pair it never asked about. */
const antigravityNew = {
  agent: 'antigravity' as const,
  kind: 'new_task' as const,
  cwd,
  title: 'Antigravity (gemini-4-neon-medium)',
  model: 'gemini-4-neon-medium',
};

beforeEach(() => {
  mocks.cli.mockResolvedValue('cli-executable');
  mocks.claude.mockReturnValue([]);
  mocks.discover.mockResolvedValue({
    models: [
      {
        id: 'runtime-id',
        model: 'new-runtime-model',
        displayName: 'Runtime',
        supportedReasoningEfforts: [{ reasoningEffort: 'ultra' }],
      },
    ],
    threads: [],
  });
});

describe('CLI target discovery and capabilities', () => {
  it('pins accepted queued work across expiry while refusing new uses of an expired id', () => {
    let now = 0;
    const catalog = new AgentTargetCatalog(() => now);
    const [target] = catalog.publish('chat', cwd, [fresh]);
    const request = {};
    catalog.pin(request, 'chat', cwd, target!.targetId);
    now = 600_001;
    catalog.publish('chat', cwd, []);
    expect(catalog.resolve('chat', cwd, target!.targetId, request)).toEqual(target);
    expect(() => catalog.resolve('chat', cwd, target!.targetId)).toThrow('unknown or expired');
    expect(() => catalog.resolve('other', cwd, target!.targetId, request)).toThrow(
      'unknown or expired',
    );
  });
  it('discovers new model names and efforts, with explicit errors rather than hidden fallback', async () => {
    expect(await discoverAgentTargets(config, cwd)).toEqual({
      targets: [fresh, claudeNew, antigravityNew],
      errors: [],
    });
    mocks.discover.mockRejectedValueOnce(new Error('not logged in'));
    expect(await discoverAgentTargets(config, cwd)).toEqual({
      targets: [claudeNew, antigravityNew],
      errors: ['Codex discovery failed: not logged in'],
    });
  });

  it('lists the fresh session rows for both bus agents, and drops each when its CLI does not resolve', async () => {
    const resolved = await discoverAgentTargets(config, cwd);
    expect(resolved.targets.filter((t) => t.kind === 'new_task' && t.agent !== 'codex')).toEqual([
      claudeNew,
      antigravityNew,
    ]);
    mocks.cli.mockImplementation(async (_cli, label) => {
      if (label === 'claude') throw new Error('claude CLI not found on PATH');
      if (label === 'antigravity') throw new Error('agy CLI not found on PATH');
      return 'codex-executable';
    });
    const unresolved = await discoverAgentTargets(config, cwd);
    expect(unresolved.targets).toEqual([fresh]);
    expect(unresolved.errors).toEqual([
      'Claude discovery failed: claude CLI not found on PATH',
      'Antigravity discovery failed: agy CLI not found on PATH',
    ]);
  });

  it('carries no model on the Antigravity row when none is configured', async () => {
    const bare = {
      agent_bus: { enabled: true, codex_cli: 'codex', antigravity_cli: 'agy' },
    } as ForgeConfig;
    const resolved = await discoverAgentTargets(bare, cwd);
    expect(resolved.targets.filter((t) => t.agent === 'antigravity')).toEqual([
      {
        agent: 'antigravity',
        kind: 'new_task',
        cwd,
        title: 'Antigravity (new session)',
      },
    ]);
  });

  it('never lists a fresh session row for an existing_session listing', async () => {
    const result = await discoverAgentTargets(config, cwd, undefined, 'existing_session');
    expect(result.targets.some((t) => t.agent === 'claude' && t.kind === 'new_task')).toBe(false);
    // B4: antigravity has no thread listing, so an existing_session listing has
    // nothing to offer it either — a row here would name a session it never saw.
    expect(result.targets.some((t) => t.agent === 'antigravity')).toBe(false);
    expect(result.errors).toEqual([]);
  });

  it('lists exact workspace sessions without guessing model from their names', async () => {
    mocks.claude.mockReturnValue([
      { sessionId: 'live', name: 'Sol high', cwd, sdk: false },
      { sessionId: 'sdk', name: 'SDK', cwd, sdk: true },
      { sessionId: 'elsewhere', cwd: `${cwd}/elsewhere`, sdk: false },
    ]);
    mocks.discover.mockResolvedValueOnce({
      models: [],
      threads: [
        { id: 'codex-live', cwd, name: 'Luna' },
        { id: 'foreign', cwd: `${cwd}/foreign` },
      ],
    });
    expect((await discoverAgentTargets(config, cwd)).targets).toEqual([
      { agent: 'claude', kind: 'existing_session', title: 'Sol high', cwd, sessionId: 'live' },
      { agent: 'codex', kind: 'existing_session', title: 'Luna', cwd, sessionId: 'codex-live' },
      claudeNew,
      antigravityNew,
    ]);
  });

  it('rejects forged, cross-chat, cross-folder, expired and replaced target ids', () => {
    let now = 0;
    const catalog = new AgentTargetCatalog(() => now);
    const [target] = catalog.publish('chat', cwd, [fresh]);
    for (const args of [
      ['other', cwd, target!.targetId],
      ['chat', 'other', target!.targetId],
      ['chat', cwd, 'forged'],
    ])
      expect(() => catalog.resolve(args[0]!, args[1]!, args[2]!)).toThrow('unknown or expired');
    now = 3_000_000 - 1;
    expect(catalog.resolve('chat', cwd, target!.targetId).targetId).toBe(target!.targetId);
    now = 3_000_000;
    expect(() => catalog.resolve('chat', cwd, target!.targetId)).toThrow('unknown or expired');
    const [same] = catalog.publish('chat', cwd, [fresh]);
    catalog.publish('chat', cwd, [fresh]);
    expect(catalog.resolve('chat', cwd, same!.targetId).targetId).toBe(same!.targetId);
    catalog.publish('chat', cwd, []);
    expect(() => catalog.resolve('chat', cwd, same!.targetId)).toThrow('unknown or expired');
  });

  it('produces stable UUIDs across catalog instances, scopes by chat and folder, and deduplicates', () => {
    const firstCatalog = new AgentTargetCatalog();
    const secondCatalog = new AgentTargetCatalog();
    const [a] = firstCatalog.publish('chat', cwd, [fresh, { ...fresh, title: 'Duplicate' }]);
    const [b] = secondCatalog.publish('chat', cwd, [fresh]);
    const [otherChat] = secondCatalog.publish('other-chat', cwd, [fresh]);
    const [otherFolder] = secondCatalog.publish('chat', `${cwd}/other`, [fresh]);

    expect(a!.targetId).toBe(b!.targetId);
    expect(z.string().uuid().safeParse(a!.targetId).success).toBe(true);
    expect(otherChat!.targetId).not.toBe(a!.targetId);
    expect(otherFolder!.targetId).not.toBe(a!.targetId);
    expect(
      firstCatalog.publish('chat', cwd, [fresh, { ...fresh, title: 'Duplicate' }]),
    ).toHaveLength(1);
  });

  it('rediscovers Claude, Antigravity and Codex targets by stable id without spawning Codex for Claude/Antigravity', async () => {
    mocks.claude.mockReturnValue([{ sessionId: 'live-claude-1', name: 'Sol', cwd, sdk: false }]);
    mocks.discover.mockResolvedValue({
      models: [],
      threads: [{ id: 'codex-thread-1', cwd, name: 'Luna' }],
    });

    const claudeId = stableTargetId('chat', cwd, {
      agent: 'claude',
      kind: 'existing_session',
      cwd,
      title: 'Sol',
      sessionId: 'live-claude-1',
    });
    const agyId = stableTargetId('chat', cwd, antigravityNew);
    const codexId = stableTargetId('chat', cwd, {
      agent: 'codex',
      kind: 'existing_session',
      cwd,
      title: 'Luna',
      sessionId: 'codex-thread-1',
    });

    mocks.discover.mockClear();
    mocks.claude.mockClear();
    const foundClaude = await rediscoverTarget(config, 'chat', cwd, claudeId, 'claude');
    expect(foundClaude.target).toMatchObject({
      targetId: claudeId,
      agent: 'claude',
      sessionId: 'live-claude-1',
    });
    expect(foundClaude.errors).toEqual([]);
    expect(mocks.discover).not.toHaveBeenCalled();

    mocks.discover.mockClear();
    mocks.claude.mockClear();
    const foundAgy = await rediscoverTarget(config, 'chat', cwd, agyId, 'antigravity');
    expect(foundAgy.target).toMatchObject({
      targetId: agyId,
      agent: 'antigravity',
      model: 'gemini-4-neon-medium',
    });
    expect(foundAgy.errors).toEqual([]);
    expect(mocks.discover).not.toHaveBeenCalled();
    expect(mocks.claude).not.toHaveBeenCalled();

    const foundCodex = await rediscoverTarget(config, 'chat', cwd, codexId, 'codex');
    expect(foundCodex.target).toMatchObject({
      targetId: codexId,
      agent: 'codex',
      sessionId: 'codex-thread-1',
    });
    expect(foundCodex.errors).toEqual([]);

    // Changing configured Antigravity model invalidates the old id.
    const changedConfig = {
      ...config,
      agent_bus: { ...config.agent_bus!, antigravity_model: 'gemini-4-carbon-high' },
    } as ForgeConfig;
    await expect(
      rediscoverTarget(changedConfig, 'chat', cwd, agyId, 'antigravity'),
    ).resolves.toEqual({ errors: [] });

    // Discovery errors are returned rather than swallowed.
    mocks.cli.mockRejectedValueOnce(new Error('agy CLI missing'));
    await expect(rediscoverTarget(config, 'chat', cwd, agyId, 'antigravity')).resolves.toEqual({
      errors: ['Antigravity discovery failed: agy CLI missing'],
    });
  });

  it('bounds chat snapshots and does not let returned objects mutate the capability', () => {
    const catalog = new AgentTargetCatalog();
    const [target] = catalog.publish('first', cwd, [fresh]);
    target!.model = 'tampered';
    expect(catalog.resolve('first', cwd, target!.targetId).model).toBe('new-runtime-model');
    for (let i = 0; i < 128; i++) catalog.publish(String(i), cwd, []);
    expect(() => catalog.resolve('first', cwd, target!.targetId)).toThrow('unknown or expired');
  });

  it('offers discovery through the tool and passes its selected id through ask_agent', async () => {
    const context = { conversation: { id: 'tool-chat' } } as ToolHandlerContext;
    const tool = makeListAgentTargetsTool(
      () => config,
      () => cwd,
    );
    const result = JSON.parse((await tool.handler({}, context)) as string);
    expect(result.cli_agents.targets[0]).toMatchObject({
      agent: 'codex',
      model: 'new-runtime-model',
      effort: 'ultra',
    });
    const start = vi.fn(async () => 'started');
    await makeAskAgentTool({ getConfig: () => config, getStarter: () => start }).handler(
      {
        agent: 'codex',
        target_id: result.cli_agents.targets[0].target_id,
        message: 'Review',
      },
      context,
    );
    expect(start).toHaveBeenCalledWith('tool-chat', {
      agent: 'codex',
      targetId: result.cli_agents.targets[0].target_id,
      message: 'Review',
    });
  });

  // A laptop chat on the desktop relay found no local target and went and
  // dialed the relay's own endpoints, which load and unload the desktop's
  // models. The result now says where the targets live.
  it('adds the machine note only when this chat is on the desktop relay', async () => {
    const context = { conversation: { id: 'tool-chat' } } as ToolHandlerContext;
    const laptopConfig = {
      ...config,
      groups: { 'desktop-relay': { endpoint: 'https://desktop.example:8765' } },
    } as ForgeConfig;

    const onRelay = JSON.parse(
      (await makeListAgentTargetsTool(
        () => laptopConfig,
        () => cwd,
      ).handler({}, context)) as string,
    );
    expect(onRelay.machine_note).toBe(
      "These targets run on this machine only. Agents on the desktop this laptop connects to (its Forge chats, Codex and Claude sessions) cannot be reached from here: ask the user to run that task on the desktop. Do not call the desktop relay's endpoints yourself; they load and unload the desktop's models.",
    );

    const offRelay = JSON.parse(
      (await makeListAgentTargetsTool(
        () => config,
        () => cwd,
      ).handler({}, context)) as string,
    );
    expect('machine_note' in offRelay).toBe(false);
  });
});

// The one list (AGENT_HANDOFF_SIMPLIFY_PLAN.md B): what a chat is TOLD it can
// hand work to — the order it is told in, the cost tag that names each one, and
// whether a name it was given actually resolves.
describe('the one hand-off list', () => {
  /** Three kinds at once: this chat's model on a managed external engine,
   *  another local model with its own slot count, and a cloud-routed one. */
  const handoffConfig = {
    active_model: 'strata-coder',
    llama_server: { n_parallel: 1 },
    models: [
      {
        name: 'strata-coder',
        provider: 'openai-compatible',
        endpoint: 'http://127.0.0.1:8092/v1',
        unload_path: 'N:/Strata/stop-coder.bat',
      },
      { name: 'inkling-mini', n_parallel: 4 },
      { name: 'glm-cloud', provider: 'ollama' },
    ],
    agent_bus: { enabled: true, codex_cli: 'codex' },
  } as unknown as ForgeConfig;

  const context = { conversation: { id: 'handoff-list-chat' } } as ToolHandlerContext;
  const list = async (cfg: ForgeConfig) =>
    (await makeListAgentTargetsTool(
      () => cfg,
      () => cwd,
    ).handler({}, context)) as string;

  it('names the current model first, then the other models, then the CLI agents', async () => {
    const result = JSON.parse(await list(handoffConfig));
    expect(Object.keys(result)).toEqual([
      'current_model',
      'models',
      'cli_agents',
      'errors',
      'expires_in_minutes',
      'usage',
    ]);
    expect(result.current_model).toEqual({
      name: 'strata-coder',
      note: "this chat's model, on an external engine: a worker on another local model replaces this one",
    });
    expect(JSON.stringify(result.models)).toBe(
      '[{"name":"inkling-mini","kind":"local","note":"loads into GPU memory next to what is running; needs a free model slot"},{"name":"glm-cloud","kind":"cloud","note":"bills per call"}]',
    );
    expect(result.cli_agents.bus_on).toBe(true);
    expect(result.cli_agents.targets[0]).toMatchObject({ agent: 'codex', kind: 'new_task' });
    // The reported lifetime is the catalog's real one; a stale literal told
    // models ids die after 10 minutes while they lived 50.
    expect(result.expires_in_minutes).toBe(TARGET_TTL_MS / 60_000);
  });

  // An external engine is a cloud PROVIDER but a GPU user: naming it "bills
  // per call" would send the caller to it for a cheap second opinion and get a
  // refused load back.
  it('calls an external engine a GPU holder, not a per-call bill', () => {
    expect(handoffModelLines({ ...handoffConfig, active_model: 'inkling-mini' })).toEqual([
      {
        name: 'strata-coder',
        kind: 'local',
        note: 'on its own engine, which holds the GPU; it cannot start while another model is loaded',
      },
      { name: 'glm-cloud', kind: 'cloud', note: 'bills per call' },
    ]);
  });

  it('answers with one line when nothing but this chat’s model is configured', async () => {
    const solo = { active_model: 'solo', models: [{ name: 'solo' }] } as unknown as ForgeConfig;
    expect(await list(solo)).toBe(NO_OTHER_HANDOFF_TARGET);
  });

  // A2: Forge's own models need no bus, and `discoverAgentTargets` throws
  // without one, so the bus-off config must skip that source rather than
  // answer its own list with an error.
  it('lists the models without the bus, and marks the CLI section off', async () => {
    const result = JSON.parse(await list({ ...handoffConfig, agent_bus: undefined }));
    expect(result.cli_agents).toEqual({ bus_on: false, targets: [] });
    expect(result.models.map((model: { name: string }) => model.name)).toEqual([
      'inkling-mini',
      'glm-cloud',
    ]);
  });

  it('says what a second chat on this chat’s own model costs', () => {
    const local = {
      active_model: 'inkling-mini',
      llama_server: { n_parallel: 1 },
      models: [{ name: 'inkling-mini', n_parallel: 4 }, { name: 'other-local' }],
    } as unknown as ForgeConfig;
    expect(currentModelLine(local)?.note).toBe(
      "this chat's model; a new chat on it loads nothing new. With 4 slots, a worker and this chat run side by side; with one, they take turns.",
    );
    expect(
      currentModelLine({
        ...local,
        models: [{ name: 'inkling-mini' }, { name: 'other-local' }],
      })?.note,
    ).toBe(
      "this chat's model; a new chat on it loads nothing new. With one slot, a worker and this chat take turns.",
    );
    expect(
      currentModelLine({ active_model: 'ghost', models: [] } as unknown as ForgeConfig),
    ).toEqual({ name: 'ghost', note: "this chat's model; it is not in the config's model list" });
  });

  it('advertises the list only when there is someone to reach', () => {
    const solo = { active_model: 'solo', models: [{ name: 'solo' }] } as unknown as ForgeConfig;
    expect(hasHandoffTargets(solo)).toBe(false);
    expect(hasHandoffTargets({ ...solo, models: [...solo.models, { name: 'second' }] })).toBe(true);
    expect(
      hasHandoffTargets({
        ...solo,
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
    ).toBe(true);
    expect(
      hasHandoffTargets({
        ...solo,
        agent_bridge: {
          enabled: true,
          port: 1,
          expose: [],
          allow_unrestricted_cli: false,
          max_hops: 1,
        },
      }),
    ).toBe(true);
    // A `provider: 'cli'` entry is not a model, and a CLI agent is reachable
    // only through the bus: with the bus off it names nothing, so it must not
    // make the list advertise.
    expect(
      hasHandoffTargets({
        ...solo,
        models: [...solo.models, { name: 'claude', provider: 'cli' }],
      }),
    ).toBe(false);
  });

  it('prints only names message_chat action:new model: accepts', async () => {
    const result = JSON.parse(await list(handoffConfig));
    const names: string[] = [
      result.current_model.name,
      ...result.models.map((m: { name: string }) => m.name),
    ];
    expect(names).toEqual(['strata-coder', 'inkling-mini', 'glm-cloud']);
    for (const name of names) expect(resolvesToConfiguredModel(handoffConfig, name)).toBe(name);
  });
});

function setup() {
  const conversation = {
    id: 'selection-chat',
    title: 'Design',
    messages: [],
    agentLinks: {
      codex: {
        kind: 'codex',
        sessionId: 'original-linked-session',
        cwd: 'different-folder',
        title: 'Original link',
        linkedAt: 1,
        lastUsedAt: 1,
        origin: 'forge-created',
      },
    },
  } as unknown as ConversationRuntime;
  const runtime: AskAgentRuntime = {
    isLive: vi.fn(async () => true),
    openPanel: vi.fn<AskAgentRuntime['openPanel']>(async () => 'opened'),
    sendLive: vi.fn<AskAgentRuntime['sendLive']>(async () => ({
      status: 'completed',
      finalText: 'live reply',
    })),
    runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (options) => {
      options.onSessionId('actual-session');
      return { status: 'completed', finalText: 'task reply' };
    }),
  };
  const persist = vi.fn();
  const handler = makeAskAgentHandler({
    getConfig: () => config,
    runtime,
    getLinkConfig: () => ({
      open_panel: 'never',
      panel_live_timeout_ms: 2,
      codex_liveness_timeout_ms: 2,
      headless_timeout_ms: 2_700_000,
    }),
  });
  const context = {
    conversation,
    checkpoint: {} as CheckpointSession,
    workspaceRoot: cwd,
    signal: new AbortController().signal,
    persistConversation: persist,
  };
  return { handler, runtime, context, persist };
}

describe('explicit selection respects identity and task scope', () => {
  it('does not send when Stop arrives during the session availability check', async () => {
    const state = setup();
    const controller = new AbortController();
    vi.mocked(state.runtime.isLive).mockImplementation(async () => {
      controller.abort();
      return true;
    });
    const [target] = agentTargetCatalog.publish('selection-chat', cwd, [
      { agent: 'claude', kind: 'existing_session', cwd, title: 'Session', sessionId: 'exact' },
    ]);
    await state.handler(
      { agent: 'claude', message: 'Review', targetId: target!.targetId },
      { ...state.context, signal: controller.signal },
    );
    expect(state.runtime.sendLive).not.toHaveBeenCalled();
    expect(state.runtime.runHeadless).not.toHaveBeenCalled();
  });
  it('does not dispatch when the asking turn is already cancelled', async () => {
    const state = setup();
    const [target] = agentTargetCatalog.publish('selection-chat', cwd, [fresh]);
    const controller = new AbortController();
    controller.abort();
    await state.handler(
      { agent: 'codex', message: 'Review', targetId: target!.targetId },
      { ...state.context, signal: controller.signal },
    );
    expect(state.runtime.runHeadless).not.toHaveBeenCalled();
    expect(state.runtime.sendLive).not.toHaveBeenCalled();
  });
  it('starts a separate selected task and leaves saved defaults and chat links untouched', async () => {
    const state = setup();
    const before = JSON.stringify({ config, conversation: state.context.conversation });
    const [target] = agentTargetCatalog.publish('selection-chat', cwd, [fresh]);
    const result = await state.handler(
      { agent: 'codex', message: 'Review', targetId: target!.targetId },
      state.context,
    );
    expect(result).toMatchObject({ status: 'completed', finalText: 'task reply', live: false });
    expect(result.notice).toContain('new-runtime-model, effort ultra');
    expect(result.notice).toContain('<actual-session>');
    expect(state.runtime.runHeadless).toHaveBeenCalledWith(
      expect.objectContaining({ startNew: true, model: 'new-runtime-model', effort: 'ultra' }),
    );
    expect(state.runtime.sendLive).not.toHaveBeenCalled();
    expect(state.runtime.isLive).not.toHaveBeenCalled();
    expect(state.persist).not.toHaveBeenCalled();
    expect(JSON.stringify({ config, conversation: state.context.conversation })).toBe(before);
  });

  it.each(['codex', 'claude'] as const)(
    'addresses the exact %s identity and never replaces links',
    async (agent) => {
      const state = setup();
      const [target] = agentTargetCatalog.publish('selection-chat', cwd, [
        {
          agent,
          kind: 'existing_session',
          title: 'Named session',
          cwd,
          sessionId: 'exact-session',
        },
      ]);
      const result = await state.handler(
        { agent, message: 'Review', targetId: target!.targetId },
        state.context,
      );
      expect(result.status).toBe('completed');
      expect(state.runtime.sendLive).toHaveBeenCalledWith(
        agent,
        expect.objectContaining({ sessionId: 'exact-session' }),
        expect.any(String),
        state.context.signal,
        'ask',
        expect.any(Function),
      );
      expect(state.runtime.runHeadless).not.toHaveBeenCalled();
      expect(state.persist).not.toHaveBeenCalled();
    },
  );

  it('refuses an unavailable exact session without starting another', async () => {
    const state = setup();
    vi.mocked(state.runtime.isLive).mockResolvedValue(false);
    const [target] = agentTargetCatalog.publish('selection-chat', cwd, [
      { agent: 'codex', kind: 'existing_session', title: 'Gone', cwd, sessionId: 'gone' },
    ]);
    const result = await state.handler(
      { agent: 'codex', message: 'Review', targetId: target!.targetId },
      state.context,
    );
    expect(result.error).toBe(
      'Selected session is unavailable; nothing was sent. Discover targets again.',
    );
    expect(state.runtime.runHeadless).not.toHaveBeenCalled();
    expect(state.runtime.sendLive).not.toHaveBeenCalled();
  });

  it('rejects a mismatched agent and an unknown target before delivery', async () => {
    const state = setup();
    const [target] = agentTargetCatalog.publish('selection-chat', cwd, [fresh]);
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
    ).toBe('CLI target is unknown or expired. Call list_agent_targets again; nothing was sent.');
    expect(state.runtime.runHeadless).not.toHaveBeenCalled();
    expect(state.runtime.sendLive).not.toHaveBeenCalled();
  });

  it('starts a fresh Claude Code session with a fresh UUID, no model or effort', async () => {
    const state = setup();
    const [target] = agentTargetCatalog.publish('selection-chat', cwd, [claudeNew]);
    const result = await state.handler(
      { agent: 'claude', message: 'Review', targetId: target!.targetId },
      state.context,
    );
    expect(result.status).toBe('completed');
    expect(result.live).toBe(false);
    expect(result.notice).toContain('Requested a new Claude Code session; separate task session');
    const options = vi.mocked(state.runtime.runHeadless).mock.calls[0]![0];
    expect(options.agent).toBe('claude');
    expect(options.createSessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
    );
    expect(options.link.sessionId).toBe(options.createSessionId);
    expect(options.startNew).toBeUndefined();
    expect(options.model).toBeUndefined();
    expect(options.effort).toBeUndefined();
    expect(options.sessionTitle).toBe('Forge · Design');
    expect(state.runtime.sendLive).not.toHaveBeenCalled();
    expect(state.persist).not.toHaveBeenCalled();
  });

  it('still refuses a codex task target with no model or effort', async () => {
    const state = setup();
    const [target] = agentTargetCatalog.publish('selection-chat', cwd, [
      { agent: 'codex', kind: 'new_task', cwd, title: 'Codex task' },
    ]);
    const result = await state.handler(
      { agent: 'codex', message: 'Review', targetId: target!.targetId },
      state.context,
    );
    expect(result.error).toBe('Selected task has no supported model/effort; nothing was sent.');
    expect(state.runtime.runHeadless).not.toHaveBeenCalled();
    expect(state.runtime.sendLive).not.toHaveBeenCalled();
  });
});
