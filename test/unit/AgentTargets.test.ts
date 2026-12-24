import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  AgentTargetCatalog,
  discoverAgentTargets,
  findInStore,
  rediscoverTarget,
  stableTargetId,
} from '../../src/agentMesh/links/agentTargets';
import { collectAntigravityExisting } from '../../src/agentMesh/links/agentTargetStores';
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
import type { ToolHandlerContext } from '../../src/tools/ToolRegistry';

const mocks = vi.hoisted(() => ({
  discover: vi.fn(),
  codexAll: vi.fn(),
  agy: vi.fn(),
  agyCalls: [] as Array<{ appDataDir?: string }>,
  claude: vi.fn(),
  claudeTranscripts: vi.fn(),
  claudeFind: vi.fn(),
  claudeMeta: vi.fn(),
  cli: vi.fn(),
}));
vi.mock('../../src/agentMesh/state/codexDiscovery', () => ({
  CodexDiscovery: class {
    discoverTargets = mocks.discover;
    discover = mocks.codexAll;
  },
}));
vi.mock('../../src/agentMesh/state/antigravityDiscovery', () => ({
  AntigravityDiscovery: class {
    constructor(private readonly options: { appDataDir?: string }) {}
    discoverSessions = () => {
      mocks.agyCalls.push(this.options);
      return mocks.agy(this.options);
    };
  },
}));
vi.mock('../../src/agentMesh/bus/claudePeer', () => ({
  readClaudeSessions: mocks.claude,
  claudeSessionsDir: () => '.claude/sessions',
}));
vi.mock('../../src/agentMesh/bus/claudeSessionStore', () => ({
  listClaudeTranscriptsForCwd: mocks.claudeTranscripts,
  findClaudeTranscriptInStore: mocks.claudeFind,
  readClaudeTranscriptMeta: mocks.claudeMeta,
}));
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
  mocks.claudeTranscripts.mockResolvedValue([]);
  mocks.claudeFind.mockResolvedValue(undefined);
  mocks.claudeMeta.mockClear();
  mocks.claudeMeta.mockImplementation(async (_filePath: string, sessionId: string) => ({
    title: sessionId,
  }));
  mocks.agy.mockReset();
  mocks.agy.mockResolvedValue([]);
  mocks.agyCalls = [];
  mocks.codexAll.mockResolvedValue({ threads: [] });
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
  it('pins accepted queued work across replacement while refusing unknown ids', () => {
    const catalog = new AgentTargetCatalog();
    const [target] = catalog.publish('chat', cwd, [fresh]);
    const request = {};
    catalog.pin(request, 'chat', cwd, target!.targetId);
    catalog.publish('chat', cwd, []);
    expect(catalog.resolve('chat', cwd, target!.targetId, request)).toEqual(target);
    expect(() => catalog.resolve('chat', cwd, target!.targetId)).toThrow('is not available now');
    expect(() => catalog.resolve('other', cwd, target!.targetId, request)).toThrow(
      'is not available now',
    );
  });
  it('discovers new model names and efforts, with explicit errors rather than hidden fallback', async () => {
    expect(await discoverAgentTargets(config, cwd)).toEqual({
      targets: [fresh, claudeNew, antigravityNew],
      errors: [],
      moreSessions: { claude: 0, codex: 0, antigravity: 0 },
    });
    mocks.discover.mockRejectedValueOnce(new Error('not logged in'));
    expect(await discoverAgentTargets(config, cwd)).toEqual({
      targets: [claudeNew, antigravityNew],
      errors: ['Codex discovery failed: not logged in'],
      moreSessions: { claude: 0, codex: 0, antigravity: 0 },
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
      'Antigravity discovery failed: agy CLI not found on PATH',
      'Claude discovery failed: claude CLI not found on PATH',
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
    expect(result.targets.some((t) => t.kind === 'new_task')).toBe(false);
    expect(result.errors).toEqual([]);
  });

  it('lists exact workspace sessions (including sdk and transcripts) with state and this_chat', async () => {
    mocks.claude.mockReturnValue([
      { sessionId: 'live', name: 'Sol high', cwd, sdk: false, status: 'busy', startedAt: 200 },
      { sessionId: 'sdk', name: 'SDK', cwd, sdk: true, status: 'idle', startedAt: 100 },
      { sessionId: 'elsewhere', cwd: `${cwd}/elsewhere`, sdk: false },
    ]);
    mocks.claudeTranscripts.mockResolvedValueOnce([
      { sessionId: 'live', updatedAtMs: 50, filePath: '/tmp/live.jsonl' },
      { sessionId: 'headless-1', updatedAtMs: 300, filePath: '/tmp/headless-1.jsonl' },
    ]);
    mocks.claudeMeta.mockImplementation(async (_filePath: string, id: string) => ({
      title: id === 'headless-1' ? 'Headless Task' : 'Transcript Title',
    }));
    mocks.discover.mockResolvedValueOnce({
      models: [],
      threads: [
        { id: 'codex-live', cwd, name: 'Luna', updatedAt: 150 },
        { id: 'foreign', cwd: `${cwd}/foreign` },
      ],
    });
    mocks.agy.mockResolvedValueOnce([
      { sessionId: 'agy-1', cwd, title: 'Agy Task', updatedAt: '2026-12-18T00:00:00Z' },
      { sessionId: 'agy-no-cwd', title: 'No Cwd Task' },
      { sessionId: 'agy-other', cwd: `${cwd}/other`, title: 'Other' },
    ]);
    const result = await discoverAgentTargets(
      config,
      cwd,
      undefined,
      'existing_session',
      undefined,
      [{ agent: 'codex', sessionId: 'codex-live', cwd, title: 'Recorded Codex Title' }],
    );
    expect(result.targets).toEqual([
      {
        agent: 'codex',
        kind: 'existing_session',
        cwd,
        sessionId: 'codex-live',
        title: 'Recorded Codex Title',
        state: 'resumable',
        thisChat: true,
      },
      {
        agent: 'antigravity',
        kind: 'existing_session',
        cwd,
        sessionId: 'agy-1',
        title: 'Agy Task',
        state: 'resumable',
        thisChat: false,
      },
      {
        agent: 'claude',
        kind: 'existing_session',
        cwd,
        sessionId: 'headless-1',
        title: 'Headless Task',
        state: 'resumable',
        thisChat: false,
      },
      {
        agent: 'claude',
        kind: 'existing_session',
        cwd,
        sessionId: 'live',
        title: 'Sol high',
        state: 'live',
        thisChat: false,
      },
      {
        agent: 'claude',
        kind: 'existing_session',
        cwd,
        sessionId: 'sdk',
        title: 'SDK',
        state: 'idle',
        thisChat: false,
      },
      {
        agent: 'antigravity',
        kind: 'existing_session',
        cwd,
        sessionId: 'agy-no-cwd',
        title: 'No Cwd Task',
        state: 'resumable',
        thisChat: false,
        folderUnknown: true,
      },
    ]);
  });

  it('caps other sessions at 20 per agent, keeps all recorded ones, and reports more_sessions', async () => {
    const agySessions = Array.from({ length: 25 }, (_, i) => ({
      sessionId: `agy-${i}`,
      cwd,
      title: `Task ${i}`,
      updatedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    }));
    mocks.agy.mockResolvedValueOnce(agySessions);
    const result = await discoverAgentTargets(
      config,
      cwd,
      undefined,
      'existing_session',
      'antigravity',
      [{ agent: 'antigravity', sessionId: 'agy-recorded-only', cwd, title: 'Recorded Only' }],
    );
    expect(result.targets).toHaveLength(21);
    expect(result.targets[0]).toMatchObject({
      sessionId: 'agy-recorded-only',
      thisChat: true,
      state: 'resumable',
    });
    expect(result.targets[1]).toMatchObject({ sessionId: 'agy-24', thisChat: false });
    expect(result.moreSessions).toEqual({ antigravity: 5 });
  });

  it('resolves Claude transcript titles only for the 20 shown non-recorded rows', async () => {
    const transcripts = Array.from({ length: 30 }, (_, i) => ({
      sessionId: `claude-${i}`,
      updatedAtMs: 1_700_000_000_000 + i * 1000,
      filePath: `/tmp/claude-${i}.jsonl`,
    }));
    mocks.claudeTranscripts.mockResolvedValueOnce(transcripts);
    mocks.claudeMeta.mockImplementation(async (_p: string, id: string) => ({
      title: `Title for ${id}`,
    }));
    const result = await discoverAgentTargets(
      config,
      cwd,
      undefined,
      'existing_session',
      'claude',
      [{ agent: 'claude', sessionId: 'claude-0', cwd, title: 'Recorded 0' }],
    );
    expect(mocks.claudeMeta).toHaveBeenCalledTimes(20);
    expect(result.targets).toHaveLength(21);
    expect(result.targets[0]).toMatchObject({ sessionId: 'claude-0', title: 'Recorded 0' });
    expect(result.targets[1]).toMatchObject({
      sessionId: 'claude-29',
      title: 'Title for claude-29',
    });
    expect(result.moreSessions).toEqual({ claude: 9 });
  });

  it('ignores empty or whitespace cwd entries in Claude registry and Codex threads', async () => {
    mocks.claude.mockReturnValueOnce([
      { sessionId: 'empty-claude', name: 'Empty', cwd: '', sdk: false, status: 'idle' },
      { sessionId: 'ws-claude', name: 'Whitespace', cwd: '   ', sdk: false, status: 'idle' },
    ]);
    mocks.discover.mockResolvedValueOnce({
      models: [],
      threads: [{ id: 'empty-codex', cwd: '', name: 'Empty Codex' }],
    });
    const result = await discoverAgentTargets(config, cwd, undefined, 'existing_session');
    expect(result.targets).toEqual([]);
  });

  it('drops Claude transcript slug collisions whose meta.cwd belongs to another folder and backfills up to 20', async () => {
    const transcripts = Array.from({ length: 22 }, (_, i) => ({
      sessionId: `claude-${i}`,
      updatedAtMs: 1_700_000_000_000 + i * 1000,
      filePath: `/tmp/claude-${i}.jsonl`,
    }));
    mocks.claudeTranscripts.mockResolvedValueOnce(transcripts);
    mocks.claudeMeta.mockImplementation(async (_p: string, id: string) => ({
      cwd: id === 'claude-21' || id === 'claude-20' ? 'D:\\OtherFolder' : cwd,
      title: `Title ${id}`,
    }));
    const result = await discoverAgentTargets(config, cwd, undefined, 'existing_session', 'claude');
    expect(result.targets).toHaveLength(20);
    expect(
      result.targets.some((t) => t.sessionId === 'claude-21' || t.sessionId === 'claude-20'),
    ).toBe(false);
    expect(result.targets[0]).toMatchObject({ sessionId: 'claude-19', title: 'Title claude-19' });
    expect(result.moreSessions).toEqual({ claude: 0 });
  });

  it('surfaces AntigravityDiscovery rejection under errors[] prefixed with Antigravity discovery failed:', async () => {
    mocks.agy.mockRejectedValueOnce(new Error('acp timed out'));
    const result = await discoverAgentTargets(
      config,
      cwd,
      undefined,
      'existing_session',
      'antigravity',
    );
    expect(result.targets).toEqual([]);
    expect(result.errors).toEqual(['Antigravity discovery failed: acp timed out']);
  });

  it('supports uncapped findInStore across claude, codex, antigravity, and copilot', async () => {
    mocks.claudeFind.mockResolvedValueOnce({
      sessionId: 'claude-old',
      cwd: 'D:\\Other',
      title: 'Old Claude',
    });
    expect(await findInStore(config, 'claude', 'claude-old', cwd)).toEqual({
      sessionId: 'claude-old',
      cwd: 'D:\\Other',
      title: 'Old Claude',
    });

    mocks.codexAll.mockResolvedValueOnce({
      threads: [{ id: 'codex-old', cwd: 'D:\\Other', name: 'Old Codex' }],
    });
    expect(await findInStore(config, 'codex', 'codex-old', cwd)).toEqual({
      sessionId: 'codex-old',
      cwd: 'D:\\Other',
      title: 'Old Codex',
    });

    mocks.agy.mockResolvedValueOnce([{ sessionId: 'agy-old', title: 'Old Agy' }]);
    expect(await findInStore(config, 'antigravity', 'agy-old', cwd)).toEqual({
      sessionId: 'agy-old',
      title: 'Old Agy',
    });

    expect(await findInStore(config, 'copilot', 'cop-1', cwd)).toBeUndefined();
  });

  it('finds Antigravity IDE sessions, prefers CLI on duplicates, falls back to conversation files, and throws on list failure with no hit', async () => {
    const tempHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'forge-agy-stores-'));
    const cliOnlyId = '11111111-1111-4111-8111-111111111111';
    const ideOnlyId = '22222222-2222-4222-8222-222222222222';
    const bothId = '33333333-3333-4333-8333-333333333333';
    const fileCliId = '44444444-4444-4444-8444-444444444444';
    const fileIdeId = '55555555-5555-4555-8555-555555555555';
    const customConfig = {
      agent_bus: {
        ...config.agent_bus!,
        antigravity_ide_store: 'custom-ide',
      },
    } as ForgeConfig;

    try {
      // Both stores contain bothId -> CLI wins without ideStore.
      mocks.agy.mockImplementation(async (opts: { appDataDir?: string }) =>
        opts.appDataDir === 'custom-ide'
          ? [
              { sessionId: bothId, cwd, title: 'IDE dup' },
              { sessionId: ideOnlyId, cwd: 'D:\\Other', title: 'IDE only' },
            ]
          : [
              { sessionId: bothId, cwd, title: 'CLI dup' },
              { sessionId: cliOnlyId, cwd, title: 'CLI only' },
            ],
      );
      expect(
        await findInStore(customConfig, 'antigravity', bothId, cwd, undefined, tempHome),
      ).toEqual({
        sessionId: bothId,
        cwd,
        title: 'CLI dup',
      });
      expect(
        await findInStore(customConfig, 'antigravity', ideOnlyId, cwd, undefined, tempHome),
      ).toEqual({
        sessionId: ideOnlyId,
        cwd: 'D:\\Other',
        title: 'IDE only',
        ideStore: true,
      });

      // One list fails and the other has no hit -> throw the failure.
      mocks.agy.mockImplementation(async (opts: { appDataDir?: string }) => {
        if (opts.appDataDir === 'custom-ide') return [];
        throw new Error('CLI store down');
      });
      await expect(
        findInStore(
          customConfig,
          'antigravity',
          '66666666-6666-4666-8666-666666666666',
          cwd,
          undefined,
          tempHome,
        ),
      ).rejects.toThrow('CLI store down');

      // One list fails and the other hits -> returns the hit without throwing.
      mocks.agy.mockImplementation(async (opts: { appDataDir?: string }) => {
        if (opts.appDataDir === 'custom-ide') return [{ sessionId: ideOnlyId, title: 'IDE hit' }];
        throw new Error('CLI store down');
      });
      expect(
        await findInStore(customConfig, 'antigravity', ideOnlyId, cwd, undefined, tempHome),
      ).toEqual({
        sessionId: ideOnlyId,
        title: 'IDE hit',
        ideStore: true,
      });

      // Conversation file fallback when neither list has the id, even if a list fails.
      const cliConvDir = path.join(tempHome, '.gemini', 'antigravity-cli', 'conversations');
      const ideConvDir = path.join(tempHome, '.gemini', 'custom-ide', 'conversations');
      await fsp.mkdir(cliConvDir, { recursive: true });
      await fsp.mkdir(ideConvDir, { recursive: true });
      await fsp.writeFile(path.join(cliConvDir, `${fileCliId}.db`), '');
      await fsp.writeFile(path.join(ideConvDir, `${fileIdeId}.db`), '');

      mocks.agy.mockImplementation(async (opts: { appDataDir?: string }) => {
        if (opts.appDataDir === 'custom-ide') throw new Error('IDE list down');
        return [];
      });
      expect(
        await findInStore(customConfig, 'antigravity', fileCliId, cwd, undefined, tempHome),
      ).toEqual({
        sessionId: fileCliId,
        title: fileCliId,
      });
      expect(
        await findInStore(customConfig, 'antigravity', fileIdeId, cwd, undefined, tempHome),
      ).toEqual({
        sessionId: fileIdeId,
        title: fileIdeId,
        ideStore: true,
      });

      // Non-UUID id never checks conversation files on disk.
      const readdirSpy = vi.spyOn(fsp, 'readdir');
      mocks.agy.mockResolvedValue([]);
      expect(
        await findInStore(customConfig, 'antigravity', '../not-uuid', cwd, undefined, tempHome),
      ).toBeUndefined();
      expect(readdirSpy).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(tempHome, { recursive: true, force: true });
    }
  });

  it('collectAntigravityExisting queries both stores in parallel, keeps surviving rows, and deduplicates by CLI', async () => {
    const errors: string[] = [];
    mocks.agy.mockImplementation(async (opts: { appDataDir?: string }) => {
      if (opts.appDataDir === 'my-ide') {
        return [
          { sessionId: 'dup', cwd, title: 'IDE dup', updatedAt: '2026-12-18T00:00:00Z' },
          { sessionId: 'ide-1', cwd, title: 'IDE one', updatedAt: '2026-12-18T01:00:00Z' },
        ];
      }
      return [
        { sessionId: 'dup', cwd, title: 'CLI dup', updatedAt: '2026-12-18T02:00:00Z' },
        { sessionId: 'cli-1', cwd, title: 'CLI one', updatedAt: '2026-12-18T03:00:00Z' },
      ];
    });
    const merged = await collectAntigravityExisting('agy', cwd, undefined, errors, 'my-ide');
    expect(errors).toEqual([]);
    expect(merged.map((c) => ({ id: c.sessionId, title: c.title, ideStore: c.ideStore }))).toEqual([
      { id: 'dup', title: 'CLI dup', ideStore: undefined },
      { id: 'cli-1', title: 'CLI one', ideStore: undefined },
      { id: 'ide-1', title: 'IDE one', ideStore: true },
    ]);

    const partialErrors: string[] = [];
    mocks.agy.mockImplementation(async (opts: { appDataDir?: string }) => {
      if (opts.appDataDir === 'my-ide') throw new Error('IDE offline');
      return [{ sessionId: 'cli-1', cwd, title: 'CLI one' }];
    });
    const partial = await collectAntigravityExisting(
      'agy',
      cwd,
      undefined,
      partialErrors,
      'my-ide',
    );
    expect(partialErrors).toEqual(['Antigravity IDE discovery failed: IDE offline']);
    expect(partial.map((c) => c.sessionId)).toEqual(['cli-1']);
  });

  it('finds Copilot sessions through workspace.yaml via findInStore while discoverAgentTargets keeps skipping Copilot', async () => {
    const tempHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'forge-cop-'));
    const copId = '03e2e6ec-4dd1-43ca-88af-34af2c20706d';
    try {
      const dir = path.join(tempHome, '.copilot', 'session-state', copId);
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(
        path.join(dir, 'workspace.yaml'),
        `id: ${copId}\ncwd: ${cwd}\nname: My Copilot Session\nupdated_at: 2026-12-18T00:00:00Z\n`,
        'utf8',
      );
      expect(await findInStore(config, 'copilot', copId, cwd, undefined, tempHome)).toEqual({
        sessionId: copId,
        cwd,
        title: 'My Copilot Session',
      });
      const listed = await discoverAgentTargets(config, cwd, undefined, 'existing_session');
      expect(listed.targets.some((t) => t.agent === 'copilot')).toBe(false);
    } finally {
      await fsp.rm(tempHome, { recursive: true, force: true });
    }
  });

  it('findInStore(codex) returns a thread recorded in another folder', async () => {
    mocks.codexAll.mockResolvedValueOnce({
      threads: [{ id: 'codex-other', cwd: 'D:\\DifferentRepo', name: 'Other Repo Thread' }],
    });
    expect(await findInStore(config, 'codex', 'codex-other', cwd)).toEqual({
      sessionId: 'codex-other',
      cwd: 'D:\\DifferentRepo',
      title: 'Other Repo Thread',
    });
  });

  it('rediscovers a recorded session even when store discovery misses it', async () => {
    const recorded = [{ agent: 'claude' as const, sessionId: 'rec-1', cwd, title: 'My Task' }];
    const { targets } = await discoverAgentTargets(
      config,
      cwd,
      undefined,
      'existing_session',
      'claude',
      recorded,
    );
    const id = stableTargetId('chat-1', cwd, targets[0]!);
    const rediscovered = await rediscoverTarget(
      config,
      'chat-1',
      cwd,
      id,
      'claude',
      undefined,
      recorded,
    );
    expect(rediscovered.target).toMatchObject({
      targetId: id,
      sessionId: 'rec-1',
      title: 'My Task',
      thisChat: true,
    });
  });

  it('rejects forged, cross-chat, cross-folder, and replaced target ids without time expiry', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T10:00:00Z'));
    try {
      const catalog = new AgentTargetCatalog();
      const [target] = catalog.publish('chat', cwd, [fresh]);
      for (const args of [
        ['other', cwd, target!.targetId],
        ['chat', 'other', target!.targetId],
        ['chat', cwd, 'forged'],
      ])
        expect(() => catalog.resolve(args[0]!, args[1]!, args[2]!)).toThrow('is not available now');
      vi.advanceTimersByTime(24 * 60 * 60_000);
      expect(catalog.resolve('chat', cwd, target!.targetId).targetId).toBe(target!.targetId);
      const [same] = catalog.publish('chat', cwd, [fresh]);
      catalog.publish('chat', cwd, [fresh]);
      expect(catalog.resolve('chat', cwd, same!.targetId).targetId).toBe(same!.targetId);
      catalog.publish('chat', cwd, []);
      expect(() => catalog.resolve('chat', cwd, same!.targetId)).toThrow('is not available now');
    } finally {
      vi.useRealTimers();
    }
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
    for (let i = 0; i < 64; i++) catalog.publish(String(i), cwd, []);
    expect(() => catalog.resolve('first', cwd, target!.targetId)).toThrow('is not available now');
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
      'linked',
      'cli_agents',
      'more_sessions',
      'errors',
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
    expect(result.cli_agents.targets[0].target_id).toBeTruthy();
    expect(result.expires_in_minutes).toBeUndefined();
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

  // Bug 4: the real config names the engine separately — the model entry carries
  // `engine: <name>` and `unload_path`/`start_command` live on the engine in
  // policy.yaml. The check read the RAW entry, so an engine-folded Strata model
  // read as a per-call cloud bill; it must read the merged entry.
  const engineConfig = {
    active_model: 'strata-coder',
    llama_server: { n_parallel: 1 },
    models: [
      {
        name: 'strata-coder',
        provider: 'openai-compatible',
        endpoint: 'http://127.0.0.1:8092/v1',
        engine: 'strata-engine',
      },
      { name: 'inkling-mini', n_parallel: 4 },
      { name: 'glm-cloud', provider: 'ollama' },
    ],
    engines: {
      'strata-engine': {
        start_command: 'N:/Strata/start-strata-coder.bat',
        stop_command: 'N:/Strata/stop-coder.bat',
        unload_path: 'N:/Strata/stop-coder.bat',
      },
    },
    agent_bus: { enabled: true, codex_cli: 'codex' },
  } as unknown as ForgeConfig;

  it('reads an engine-folded external model as local, not a per-call bill', () => {
    expect(handoffModelLines({ ...engineConfig, active_model: 'inkling-mini' })).toEqual([
      {
        name: 'strata-coder',
        kind: 'local',
        note: 'on its own engine, which holds the GPU; it cannot start while another model is loaded',
      },
      { name: 'glm-cloud', kind: 'cloud', note: 'bills per call' },
    ]);
  });

  it("reads an engine-folded external model as this chat's engine holder", () => {
    expect(currentModelLine(engineConfig)).toEqual({
      name: 'strata-coder',
      note: "this chat's model, on an external engine: a worker on another local model replaces this one",
    });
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

describe('list_agent_targets listing', () => {
  it('AC11 listing: reports linked.<agent>, never returns NO_OTHER_HANDOFF_TARGET when linked is non-empty, and mentions session_id in usage', async () => {
    const tool = makeListAgentTargetsTool(
      () => ({ models: [], agent_bus: { enabled: false } }) as unknown as ForgeConfig,
      () => cwd,
    );
    const unlinkedContext = { conversation: { id: 'empty-chat' } } as ToolHandlerContext;
    expect(await tool.handler({}, unlinkedContext)).toBe(NO_OTHER_HANDOFF_TARGET);

    const linkedContext = {
      conversation: {
        id: 'linked-chat',
        agentLinks: {
          claude: {
            kind: 'claude',
            sessionId: '11111111-1111-4111-8111-111111111111',
            cwd,
            title: 'Linked Claude',
            linkedAt: 1,
            lastUsedAt: 2,
            origin: 'forge-created',
          },
        },
      },
    } as unknown as ToolHandlerContext;
    const parsed = JSON.parse((await tool.handler({}, linkedContext)) as string);
    expect(parsed.linked).toEqual({
      claude: {
        session_id: '11111111-1111-4111-8111-111111111111',
        title: 'Linked Claude',
        state: 'resumable',
        liveness:
          'No transcript found under ~/.claude/projects — this machine never ran it; ask the owner to re-link; do not search the filesystem',
      },
    });
    expect(parsed.usage).toContain('session_id');
  });

  it('serializes existing_session fields (session_id, this_chat, folder_unknown) and non-zero more_sessions without camelCase leaks', async () => {
    const agySessions = Array.from({ length: 22 }, (_, i) => ({
      sessionId: `agy-${i}`,
      ...(i === 21 ? {} : { cwd }),
      title: `Agy ${i}`,
      updatedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    }));
    mocks.agy.mockResolvedValueOnce(agySessions);
    const tool = makeListAgentTargetsTool(
      () => config,
      () => cwd,
    );
    const parsed = JSON.parse(
      (await tool.handler({ kind: 'existing_session' }, {
        conversation: { id: 'list-existing-chat' },
      } as ToolHandlerContext)) as string,
    );
    expect(parsed.more_sessions).toEqual({ claude: 0, codex: 0, antigravity: 2 });
    const first = parsed.cli_agents.targets[0];
    expect(first).toMatchObject({
      agent: 'antigravity',
      kind: 'existing_session',
      session_id: 'agy-21',
      this_chat: false,
      folder_unknown: true,
      state: 'resumable',
    });
    expect(first.target_id).toBeUndefined();
    expect(first.sessionId).toBeUndefined();
    expect(first.thisChat).toBeUndefined();
    expect(first.folderUnknown).toBeUndefined();
  });

  it('lists a recorded session in list_agent_targets with this_chat: true and the recorded title (C1)', async () => {
    const tool = makeListAgentTargetsTool(
      () => config,
      () => cwd,
    );
    const parsed = JSON.parse(
      (await tool.handler({ kind: 'existing_session' }, {
        conversation: {
          id: 'recorded-chat',
          agentSessions: [
            {
              agent: 'claude',
              sessionId: '11111111-1111-4111-8111-111111111111',
              cwd,
              title: 'Recorded Claude task',
              origin: 'new_task',
              createdAt: 100,
              lastUsedAt: 200,
            },
          ],
        },
      } as unknown as ToolHandlerContext)) as string,
    );
    expect(parsed.cli_agents.targets).toContainEqual(
      expect.objectContaining({
        agent: 'claude',
        kind: 'existing_session',
        session_id: '11111111-1111-4111-8111-111111111111',
        title: 'Recorded Claude task',
        this_chat: true,
        state: 'resumable',
      }),
    );
  });
});
