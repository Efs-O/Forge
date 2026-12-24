import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const storeMocks = vi.hoisted(() => ({
  readClaudeSessions: vi.fn(() => []),
  findClaudeTranscriptInStore: vi.fn(),
}));
vi.mock('../../src/agentMesh/bus/claudePeer', () => ({
  readClaudeSessions: storeMocks.readClaudeSessions,
  claudeSessionsDir: () => '.claude/sessions',
}));
vi.mock('../../src/agentMesh/bus/claudeSessionStore', () => ({
  findClaudeTranscriptInStore: storeMocks.findClaudeTranscriptInStore,
  listClaudeTranscripts: vi.fn(async () => []),
  readClaudeSessionMeta: vi.fn(async () => undefined),
}));
import {
  makeAskAgentHandler,
  type AskAgentRuntime,
} from '../../src/agentMesh/links/askAgentService';
import { makeAskAgentRuntime } from '../../src/agentMesh/links/askAgentRuntime';
import { agentTargetCatalog } from '../../src/agentMesh/links/agentTargets';
import { link, unlink } from '../../src/agentMesh/links/chatAgentLinks';
import { findSession, recordSession } from '../../src/agentMesh/links/chatAgentSessions';
import type { FindInStore } from '../../src/agentMesh/links/explicitSessionDelivery';
import type { CliAgentDriver } from '../../src/cliAgents/CliAgentDriver';
import type { CheckpointSession } from '../../src/checkpoint/CheckpointStack';
import { AgentBusConfigSchema } from '../../src/config/agentBusSchema';
import type { ForgeConfig } from '../../src/config/types';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';

const CLAUDE_ID = '00000000-0000-4000-8000-000000000011';
const CODEX_ID = '00000000-0000-4000-8000-000000000022';
const AGY_ID = '00000000-0000-4000-8000-000000000033';
const IDE_ID = 'aa579f7d-5118-4e03-be95-4e53b37f3fb5';

function makeContext(conversation: ConversationRuntime, workspaceRoot = 'C:/repo') {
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
    workspaceRoot,
    persistConversation: vi.fn(),
  };
}

function makeSetup(runtimeOverrides: Partial<AskAgentRuntime> = {}, findInStore?: FindInStore) {
  const conversation: ConversationRuntime = {
    id: 'chat-1',
    title: 'Design chat',
    createdAt: 1,
    updatedAt: 1,
    messages: [],
  };
  const runtime: AskAgentRuntime = {
    openPanel: vi.fn<AskAgentRuntime['openPanel']>(async () => 'unavailable'),
    isLive: vi.fn(async () => false),
    hasLocalTranscript: vi.fn(() => true),
    sendLive: vi.fn<AskAgentRuntime['sendLive']>(async () => ({
      status: 'completed',
      finalText: 'live reply',
    })),
    runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (args) => {
      args.onSessionId?.(args.createSessionId ?? args.link.sessionId);
      return { status: 'completed', finalText: 'headless reply' };
    }),
    ...runtimeOverrides,
  };
  const busConfig = AgentBusConfigSchema.parse({ enabled: true });
  const handler = makeAskAgentHandler({
    getConfig: () => ({ agent_bus: busConfig }) as ForgeConfig,
    runtime,
    getLinkConfig: () => ({
      open_panel: 'never',
      panel_live_timeout_ms: 2,
      codex_liveness_timeout_ms: 2,
      headless_timeout_ms: 60_000,
    }),
    createSessionId: () => CLAUDE_ID,
    ...(findInStore ? { findInStore } : {}),
  });
  return { conversation, runtime, handler, context: makeContext(conversation) };
}

describe('explicit session delivery and recording', () => {
  it('refuses unknown session_id before spawning any CLI process (AC7)', async () => {
    const findInStore = vi.fn<FindInStore>(async () => undefined);
    const { handler, runtime, context } = makeSetup({}, findInStore);
    const result = await handler(
      { agent: 'claude', message: 'ping', sessionId: CLAUDE_ID },
      context,
    );
    expect(result.status).toBe('failed');
    expect(result.error).toContain(CLAUDE_ID);
    expect(result.error).toContain('nothing was sent');
    expect(runtime.runHeadless).not.toHaveBeenCalled();
    expect(runtime.sendLive).not.toHaveBeenCalled();
  });

  it('refuses session_id + target_id in validateRequest (AC7)', async () => {
    const { handler, context } = makeSetup();
    await expect(
      handler(
        { agent: 'claude', message: 'ping', sessionId: CLAUDE_ID, targetId: CODEX_ID },
        context,
      ),
    ).rejects.toThrow('not both');
  });

  it('looks up unrecorded copilot session_id in findInStore and enforces the same-folder rule (AC7)', async () => {
    const findInStore = vi.fn<FindInStore>(async () => ({
      sessionId: 'copilot-1',
      cwd: 'C:/repo',
      title: 'Copilot',
    }));
    const { handler, runtime, context } = makeSetup({}, findInStore);
    const ok = await handler(
      { agent: 'copilot', message: 'ping', sessionId: 'copilot-1' },
      context,
    );
    expect(ok.status).toBe('completed');
    expect(findInStore).toHaveBeenCalledWith(
      expect.anything(),
      'copilot',
      'copilot-1',
      'C:/repo',
      expect.any(AbortSignal),
    );
    expect(runtime.runHeadless).toHaveBeenCalledTimes(1);

    const otherFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-copilot-store-'));
    try {
      const otherStore = vi.fn<FindInStore>(async () => ({
        sessionId: 'copilot-2',
        cwd: otherFolder,
        title: 'Other Copilot',
      }));
      const other = makeSetup({}, otherStore);
      const refused = await other.handler(
        { agent: 'copilot', message: 'ping', sessionId: 'copilot-2' },
        other.context,
      );
      expect(refused.status).toBe('failed');
      expect(refused.error).toContain(otherFolder);
      expect(other.runtime.runHeadless).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(otherFolder, { recursive: true, force: true });
    }
  });

  it('routes discovered and store-hit IDE Antigravity targets with appDataDir', async () => {
    const discovered = makeSetup();
    const published = agentTargetCatalog.publish('chat-1', 'C:/repo', [
      {
        agent: 'antigravity',
        kind: 'existing_session',
        cwd: 'C:/repo',
        title: 'Discovered IDE chat',
        sessionId: IDE_ID,
        ideStore: true,
      },
    ]);
    const discoveredRes = await discovered.handler(
      { agent: 'antigravity', message: 'hello', targetId: published[0]!.targetId },
      discovered.context,
    );
    expect(discoveredRes.status).toBe('completed');
    expect(discovered.runtime.runHeadless).toHaveBeenCalledWith(
      expect.objectContaining({ appDataDir: 'antigravity' }),
    );

    const storeHit = makeSetup(
      {},
      vi.fn<FindInStore>(async () => ({
        sessionId: IDE_ID,
        cwd: 'C:/repo',
        title: 'Store IDE chat',
        ideStore: true,
      })),
    );
    const storeRes = await storeHit.handler(
      { agent: 'antigravity', message: 'hello', sessionId: IDE_ID },
      storeHit.context,
    );
    expect(storeRes.status).toBe('completed');
    expect(storeHit.runtime.runHeadless).toHaveBeenCalledWith(
      expect.objectContaining({ appDataDir: 'antigravity' }),
    );
  });

  it('refuses Claude session_id with no local transcript and keeps record (AC7)', async () => {
    const { conversation, handler, runtime, context } = makeSetup({
      hasLocalTranscript: vi.fn(() => false),
    });
    recordSession(conversation, {
      agent: 'claude',
      sessionId: CLAUDE_ID,
      cwd: 'C:/repo',
      title: 'Remote Claude',
      origin: 'linked',
      createdAt: 10,
      lastUsedAt: 10,
    });
    const result = await handler(
      { agent: 'claude', message: 'ping', sessionId: CLAUDE_ID },
      context,
    );
    expect(result.status).toBe('failed');
    expect(result.error).toContain('no local transcript');
    expect(runtime.runHeadless).not.toHaveBeenCalled();
    expect(findSession(conversation, 'claude', CLAUDE_ID)).toBeDefined();
  });

  // Bug (2026-12-23): a Claude session recorded in the main folder, asked from
  // a worktree chat, was refused although `claude --resume <id>` run from the
  // recorded folder finds it — the headless run spawns in `link.cwd`, the
  // recorded folder, and `claudeTranscriptExists` scans every project folder.
  it('resumes a Claude session recorded in another folder in that folder', async () => {
    const otherFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-claude-'));
    try {
      const { conversation, handler, runtime, context } = makeSetup();
      recordSession(conversation, {
        agent: 'claude',
        sessionId: CLAUDE_ID,
        cwd: otherFolder,
        title: 'Parity watcher',
        origin: 'linked',
        createdAt: 1,
        lastUsedAt: 1,
      });
      const result = await handler(
        { agent: 'claude', message: 'status?', sessionId: CLAUDE_ID },
        context,
      );
      expect(result.status).toBe('completed');
      expect(runtime.runHeadless).toHaveBeenCalledTimes(1);
      expect(vi.mocked(runtime.runHeadless).mock.calls[0]![0].link.cwd).toBe(otherFolder);
      expect(result.notice).toContain('works in its own folder');
      expect(result.notice).toContain(otherFolder);
    } finally {
      fs.rmSync(otherFolder, { recursive: true, force: true });
    }
  });

  it('refuses a Claude session whose folder no longer exists', async () => {
    const { conversation, handler, runtime, context } = makeSetup();
    recordSession(conversation, {
      agent: 'claude',
      sessionId: CLAUDE_ID,
      cwd: 'D:/gone-claude',
      title: 'Parity watcher',
      origin: 'linked',
      createdAt: 1,
      lastUsedAt: 1,
    });
    const result = await handler(
      { agent: 'claude', message: 'status?', sessionId: CLAUDE_ID },
      context,
    );
    expect(result.status).toBe('failed');
    expect(result.error).toContain('D:/gone-claude');
    expect(result.error).toContain('no longer exists');
    expect(runtime.runHeadless).not.toHaveBeenCalled();
  });

  // Codex joins the same rule on codex-cli 0.166.0's own evidence: at
  // rust-v0.166.0 `resolve_resume_thread_id` (exec/src/lib.rs) returns a UUID
  // as-is — the cwd filter applies to `--last` and thread names only — and a
  // live `codex exec resume <id>` from a different cwd resumed a thread
  // recorded in the main folder (thread.started, then the reply).
  it('resumes a Codex session recorded in another folder in that folder', async () => {
    const otherFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-codex-'));
    try {
      const { conversation, handler, runtime, context } = makeSetup();
      recordSession(conversation, {
        agent: 'codex',
        sessionId: CODEX_ID,
        cwd: otherFolder,
        title: 'Other repo thread',
        origin: 'linked',
        createdAt: 1,
        lastUsedAt: 1,
      });
      const result = await handler(
        { agent: 'codex', message: 'ping', sessionId: CODEX_ID },
        context,
      );
      expect(result.status).toBe('completed');
      expect(runtime.runHeadless).toHaveBeenCalledTimes(1);
      expect(vi.mocked(runtime.runHeadless).mock.calls[0]![0].link.cwd).toBe(otherFolder);
      expect(result.notice).toContain('works in its own folder');
    } finally {
      fs.rmSync(otherFolder, { recursive: true, force: true });
    }
  });

  // Copilot is the one agent still refused for a folder mismatch: nothing
  // shows its `--resume` store is folder-scoped or global, so the refusal
  // stays the safe answer (AC7).
  it('refuses session_id belonging to another folder for copilot, naming the folder (AC7)', async () => {
    const otherFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-copilot-'));
    try {
      const { conversation, handler, runtime, context } = makeSetup();
      recordSession(conversation, {
        agent: 'copilot',
        sessionId: 'copilot-1',
        cwd: otherFolder,
        title: 'Other',
        origin: 'linked',
        createdAt: 1,
        lastUsedAt: 1,
      });
      const result = await handler(
        { agent: 'copilot', message: 'ping', sessionId: 'copilot-1' },
        context,
      );
      expect(result.status).toBe('failed');
      expect(result.error).toContain(otherFolder);
      expect(result.error).toContain('nothing was sent');
      expect(runtime.runHeadless).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(otherFolder, { recursive: true, force: true });
    }
  });

  // Bug 3: agy's conversation store is chosen by --app_data_dir and its
  // session/list has no folder filter, so an antigravity session recorded in
  // another folder resumes there — in that folder — instead of being refused.
  it('resumes an Antigravity session recorded in another folder in that folder', async () => {
    const otherFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agy-'));
    try {
      const { conversation, handler, runtime, context } = makeSetup();
      recordSession(conversation, {
        agent: 'antigravity',
        sessionId: AGY_ID,
        cwd: otherFolder,
        title: 'Overnight watcher',
        origin: 'linked',
        createdAt: 1,
        lastUsedAt: 1,
      });
      const result = await handler(
        { agent: 'antigravity', message: 'status?', sessionId: AGY_ID },
        context,
      );
      expect(result.status).toBe('completed');
      expect(runtime.runHeadless).toHaveBeenCalledTimes(1);
      expect(vi.mocked(runtime.runHeadless).mock.calls[0]![0].link.cwd).toBe(otherFolder);
      expect(result.notice).toContain(otherFolder);
    } finally {
      fs.rmSync(otherFolder, { recursive: true, force: true });
    }
  });

  it('refuses an Antigravity session whose folder no longer exists', async () => {
    const { conversation, handler, runtime, context } = makeSetup();
    recordSession(conversation, {
      agent: 'antigravity',
      sessionId: AGY_ID,
      cwd: 'D:/gone-night',
      title: 'Overnight watcher',
      origin: 'linked',
      createdAt: 1,
      lastUsedAt: 1,
    });
    const result = await handler(
      { agent: 'antigravity', message: 'status?', sessionId: AGY_ID },
      context,
    );
    expect(result.status).toBe('failed');
    expect(result.error).toContain('D:/gone-night');
    expect(result.error).toContain('no longer exists');
    expect(runtime.runHeadless).not.toHaveBeenCalled();
  });

  it('resumes an Antigravity session found in another folder through the store', async () => {
    const otherFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agy-'));
    try {
      const findInStore = vi.fn<FindInStore>(async () => ({
        sessionId: AGY_ID,
        cwd: otherFolder,
        title: 'Agy task',
      }));
      const { handler, runtime, context } = makeSetup({}, findInStore);
      const result = await handler(
        { agent: 'antigravity', message: 'status?', sessionId: AGY_ID },
        context,
      );
      expect(result.status).toBe('completed');
      expect(runtime.runHeadless).toHaveBeenCalledTimes(1);
      expect(vi.mocked(runtime.runHeadless).mock.calls[0]![0].link.cwd).toBe(otherFolder);
    } finally {
      fs.rmSync(otherFolder, { recursive: true, force: true });
    }
  });

  it('delivers to folder_unknown Antigravity session from findInStore (AC7)', async () => {
    const findInStore = vi.fn<FindInStore>(async () => ({
      sessionId: AGY_ID,
      title: 'Agy task',
    }));
    const { conversation, handler, runtime, context } = makeSetup({}, findInStore);
    const result = await handler(
      { agent: 'antigravity', message: 'check status', subject: 'Agy subject', sessionId: AGY_ID },
      context,
    );
    expect(result.status).toBe('completed');
    expect(runtime.runHeadless).toHaveBeenCalledTimes(1);
    expect(findSession(conversation, 'antigravity', AGY_ID)?.title).toBe('Agy subject');
  });

  it('delivers session_id to IDE Antigravity session after link was removed/replaced without touching link (AC7)', async () => {
    const { conversation, handler, runtime, context } = makeSetup();
    link(conversation, {
      kind: 'antigravity',
      sessionId: IDE_ID,
      cwd: 'C:/repo',
      title: 'IDE chat',
      linkedAt: 1,
      lastUsedAt: 1,
      origin: 'first-inbound',
    });
    recordSession(conversation, {
      agent: 'antigravity',
      sessionId: IDE_ID,
      cwd: 'C:/repo',
      title: 'IDE chat',
      origin: 'inbound',
      ideStore: true,
      createdAt: 1,
      lastUsedAt: 1,
    });
    unlink(conversation, 'antigravity');

    const result = await handler(
      { agent: 'antigravity', message: 'hello IDE', sessionId: IDE_ID },
      context,
    );
    expect(result.status).toBe('completed');
    expect(conversation.agentLinks?.antigravity).toBeUndefined();
    expect(runtime.runHeadless).toHaveBeenCalledWith(
      expect.objectContaining({ appDataDir: 'antigravity' }),
    );
    expect(findSession(conversation, 'antigravity', IDE_ID)?.ideStore).toBe(true);
  });

  it('resumes non-live existing_session target_id headlessly instead of refusing (AC4)', async () => {
    const { conversation, handler, runtime, context } = makeSetup();
    const published = agentTargetCatalog.publish('chat-1', 'C:/repo', [
      {
        agent: 'codex',
        kind: 'existing_session',
        cwd: 'C:/repo',
        title: 'Old Codex thread',
        sessionId: CODEX_ID,
      },
    ]);
    const targetId = published[0]!.targetId;
    const result = await handler({ agent: 'codex', message: 'continue', targetId }, context);
    expect(result.status).toBe('completed');
    expect(runtime.runHeadless).toHaveBeenCalledTimes(1);
    expect(findSession(conversation, 'codex', CODEX_ID)?.origin).toBe('existing_session');
  });

  it('removes record and refuses without starting a new session when gone (AC5)', async () => {
    const { conversation, handler, runtime, context } = makeSetup({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
        status: 'failed',
        finalText: '',
        error: 'session not found',
        sessionGone: true,
      })),
    });
    recordSession(conversation, {
      agent: 'claude',
      sessionId: CLAUDE_ID,
      cwd: 'C:/repo',
      title: 'Gone session',
      origin: 'linked',
      createdAt: 1,
      lastUsedAt: 1,
    });
    const result = await handler(
      { agent: 'claude', message: 'ping', sessionId: CLAUDE_ID },
      context,
    );
    expect(result.status).toBe('failed');
    expect(result.error).toContain(CLAUDE_ID);
    expect(result.error).toContain('no longer exists');
    expect(runtime.runHeadless).toHaveBeenCalledTimes(1);
    expect(findSession(conversation, 'claude', CLAUDE_ID)).toBeUndefined();
  });

  it('flags Antigravity conversation "<id>" not found as sessionGone on resume (AC5)', async () => {
    const driver = {
      run: vi.fn(async () => ({
        status: 'failed' as const,
        finalText: '',
        error: `conversation "${AGY_ID}" not found`,
      })),
    } as unknown as CliAgentDriver;
    const runtime = makeAskAgentRuntime({
      getConfig: () =>
        ({
          // `runHeadless` resolves the CLI executable before the driver runs,
          // and a bare `agy` needs it on PATH — which the GitHub runners do not
          // have (run 50396229424: the resolve throws, the catch returns a bare
          // failure that bypasses `withFailureFlags`, and `sessionGone` stays
          // undefined). Point the config at an absolute path that exists on
          // every OS; the absolute branch only checks existence, and the driver
          // is faked, so nothing is ever spawned. This test drives the real
          // runtime — its siblings stub `runHeadless` away, and this is the one
          // place that must not be stubbed.
          agent_bus: AgentBusConfigSchema.parse({
            enabled: true,
            antigravity_cli: process.execPath,
          }),
          agent_links: {
            open_panel: 'never',
            panel_live_timeout_ms: 2,
            codex_liveness_timeout_ms: 2,
            headless_timeout_ms: 60_000,
          },
        }) as ForgeConfig,
      driver,
    });
    const result = await runtime.runHeadless({
      agent: 'antigravity',
      link: {
        kind: 'antigravity',
        sessionId: AGY_ID,
        cwd: 'C:/repo',
        title: 'Agy',
        linkedAt: 1,
        lastUsedAt: 1,
        origin: 'forge-created',
      },
      prompt: 'hi',
      sessionTitle: 'Agy',
      signal: new AbortController().signal,
      onSessionId: () => undefined,
    });
    // The driver's own error reached the flagger: a failed executable resolve
    // would answer "agy CLI not found" and carry no conversation id.
    expect(result.status).toBe('failed');
    expect(result.error).toContain(AGY_ID);
    expect(result.sessionGone).toBe(true);
  });

  it('keeps record and refuses when Codex is locked (AC6)', async () => {
    const { conversation, handler, context } = makeSetup({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
        status: 'failed',
        finalText: '',
        error: 'thread-store conflict',
        sessionLocked: true,
      })),
    });
    recordSession(conversation, {
      agent: 'codex',
      sessionId: CODEX_ID,
      cwd: 'C:/repo',
      title: 'Locked Codex',
      origin: 'linked',
      createdAt: 1,
      lastUsedAt: 1,
    });
    const result = await handler({ agent: 'codex', message: 'ping', sessionId: CODEX_ID }, context);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('another Codex window');
    expect(findSession(conversation, 'codex', CODEX_ID)).toBeDefined();
  });

  it('records new_task with subject title and skips unconfirmed failed Claude (AC1, D5)', async () => {
    const { conversation, handler, runtime, context } = makeSetup();
    const published = agentTargetCatalog.publish('chat-1', 'C:/repo', [
      {
        agent: 'claude',
        kind: 'new_task',
        cwd: 'C:/repo',
        title: 'New Claude task',
      },
    ]);
    const ok = await handler(
      {
        agent: 'claude',
        message: 'do work',
        subject: 'Build feature',
        targetId: published[0]!.targetId,
      },
      context,
    );
    expect(ok.status).toBe('completed');
    expect(runtime.runHeadless).toHaveBeenCalledWith(
      expect.objectContaining({ sessionTitle: 'Forge · Build feature' }),
    );
    expect(
      conversation.agentSessions?.some(
        (s) => s.origin === 'new_task' && s.title === 'Build feature',
      ),
    ).toBe(true);

    const failSetup = makeSetup({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
        status: 'failed',
        finalText: '',
        error: 'spawn failed',
      })),
    });
    const failedPub = agentTargetCatalog.publish('chat-1', 'C:/repo', [
      {
        agent: 'claude',
        kind: 'new_task',
        cwd: 'C:/repo',
        title: 'New Claude task',
      },
    ]);
    const failed = await failSetup.handler(
      { agent: 'claude', message: 'do work', targetId: failedPub[0]!.targetId },
      failSetup.context,
    );
    expect(failed.status).toBe('failed');
    expect(failSetup.conversation.agentSessions).toBeUndefined();
  });

  it('names the session id in reply notices on fresh, resumed, and live routes (AC12)', async () => {
    const fresh = makeSetup();
    const freshRes = await fresh.handler({ agent: 'claude', message: 'hello' }, fresh.context);
    expect(freshRes.notice).toContain(CLAUDE_ID);

    const resumed = makeSetup();
    link(resumed.conversation, {
      kind: 'claude',
      sessionId: CLAUDE_ID,
      cwd: 'C:/repo',
      title: 'Linked Claude',
      linkedAt: 1,
      lastUsedAt: 1,
      origin: 'forge-created',
    });
    const resumedRes = await resumed.handler(
      { agent: 'claude', message: 'hello' },
      resumed.context,
    );
    expect(resumedRes.notice).toContain(CLAUDE_ID);

    const live = makeSetup({ isLive: vi.fn(async () => true) });
    link(live.conversation, {
      kind: 'claude',
      sessionId: CLAUDE_ID,
      cwd: 'C:/repo',
      title: 'Live Claude',
      linkedAt: 1,
      lastUsedAt: 1,
      origin: 'forge-created',
    });
    const liveRes = await live.handler({ agent: 'claude', message: 'hello' }, live.context);
    expect(liveRes.notice).toContain(CLAUDE_ID);
  });

  it('records Codex and Antigravity new_task reported ids and 80-char fallback titles (D1, AC1)', async () => {
    const longMessage = `${'A'.repeat(90)} trailing`;
    const codexSetup = makeSetup({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (args) => {
        args.onSessionId?.(CODEX_ID);
        return { status: 'completed', finalText: 'codex ok' };
      }),
    });
    const [codexTarget] = agentTargetCatalog.publish('chat-1', 'C:/repo', [
      {
        agent: 'codex',
        kind: 'new_task',
        cwd: 'C:/repo',
        title: 'Codex task',
        model: 'gpt-6-luna',
        effort: 'high',
      },
    ]);
    await codexSetup.handler(
      { agent: 'codex', message: longMessage, targetId: codexTarget!.targetId },
      codexSetup.context,
    );
    expect(findSession(codexSetup.conversation, 'codex', CODEX_ID)).toMatchObject({
      origin: 'new_task',
      title: 'A'.repeat(80),
    });

    const agySetup = makeSetup({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (args) => {
        args.onSessionId?.(AGY_ID);
        return { status: 'completed', finalText: 'agy ok' };
      }),
    });
    const [agyTarget] = agentTargetCatalog.publish('chat-1', 'C:/repo', [
      { agent: 'antigravity', kind: 'new_task', cwd: 'C:/repo', title: 'Agy task' },
    ]);
    await agySetup.handler(
      {
        agent: 'antigravity',
        message: 'Inspect',
        subject: 'Agy sub',
        targetId: agyTarget!.targetId,
      },
      agySetup.context,
    );
    expect(findSession(agySetup.conversation, 'antigravity', AGY_ID)).toMatchObject({
      origin: 'new_task',
      title: 'Agy sub',
    });
  });

  it('records nothing for a failed, unconfirmed Copilot run (AC1)', async () => {
    const copilotSetup = makeSetup({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
        status: 'failed',
        finalText: '',
        error: 'copilot crashed',
      })),
    });
    const res = await copilotSetup.handler(
      { agent: 'copilot', message: 'Try copilot' },
      copilotSetup.context,
    );
    expect(res.status).toBe('failed');
    expect(copilotSetup.conversation.agentSessions).toBeUndefined();
    expect(copilotSetup.conversation.agentLinks?.copilot).toBeUndefined();
  });

  it('does NOT flag Antigravity conversation "<id>" not found as sessionGone when startNew is true', async () => {
    const driver = {
      run: vi.fn(async () => ({
        status: 'failed' as const,
        finalText: '',
        error: `conversation "${AGY_ID}" not found`,
      })),
    } as unknown as CliAgentDriver;
    const runtime = makeAskAgentRuntime({
      getConfig: () =>
        ({
          // The same absolute-path pin as the AC5 test above: without it a
          // runner with no `agy` on PATH fails the resolve before the driver,
          // and this test passes without ever exercising startNew.
          agent_bus: AgentBusConfigSchema.parse({
            enabled: true,
            antigravity_cli: process.execPath,
          }),
          agent_links: {
            open_panel: 'never',
            panel_live_timeout_ms: 2,
            codex_liveness_timeout_ms: 2,
            headless_timeout_ms: 60_000,
          },
        }) as ForgeConfig,
      driver,
    });
    const result = await runtime.runHeadless({
      agent: 'antigravity',
      link: {
        kind: 'antigravity',
        sessionId: AGY_ID,
        cwd: 'C:/repo',
        title: 'Agy',
        linkedAt: 1,
        lastUsedAt: 1,
        origin: 'forge-created',
      },
      prompt: 'hi',
      startNew: true,
      sessionTitle: 'Agy',
      signal: new AbortController().signal,
      onSessionId: () => undefined,
    });
    // The driver's error reached the flagger (a failed resolve would carry no
    // conversation id), and startNew kept the gone-conversation unflagged.
    expect(result.status).toBe('failed');
    expect(result.error).toContain(AGY_ID);
    expect(result.sessionGone).toBeUndefined();
  });

  it('delivers session_id to IDE Antigravity session after link replacement without touching replacement link (AC7)', async () => {
    const { conversation, handler, runtime, context } = makeSetup();
    link(conversation, {
      kind: 'antigravity',
      sessionId: IDE_ID,
      cwd: 'C:/repo',
      title: 'IDE chat',
      linkedAt: 1,
      lastUsedAt: 1,
      origin: 'first-inbound',
    });
    recordSession(conversation, {
      agent: 'antigravity',
      sessionId: IDE_ID,
      cwd: 'C:/repo',
      title: 'IDE chat',
      origin: 'inbound',
      ideStore: true,
      createdAt: 1,
      lastUsedAt: 1,
    });
    link(conversation, {
      kind: 'antigravity',
      sessionId: AGY_ID,
      cwd: 'C:/repo',
      title: 'Replacement link',
      linkedAt: 2,
      lastUsedAt: 2,
      origin: 'forge-created',
    });

    const result = await handler(
      { agent: 'antigravity', message: 'hello IDE', sessionId: IDE_ID },
      context,
    );
    expect(result.status).toBe('completed');
    expect(conversation.agentLinks?.antigravity?.sessionId).toBe(AGY_ID);
    expect(conversation.agentLinks?.antigravity?.lastUsedAt).toBe(2);
    expect(runtime.runHeadless).toHaveBeenCalledWith(
      expect.objectContaining({ appDataDir: 'antigravity' }),
    );
    expect(findSession(conversation, 'antigravity', IDE_ID)?.ideStore).toBe(true);
  });

  it('finds a store session through the real findInStore when no stub is injected (C1)', async () => {
    storeMocks.readClaudeSessions.mockReturnValueOnce([]);
    storeMocks.findClaudeTranscriptInStore.mockResolvedValueOnce({
      sessionId: CLAUDE_ID,
      cwd: 'C:/repo',
      title: 'Found via real findInStore',
    });
    const { handler, runtime, context } = makeSetup();
    const result = await handler(
      { agent: 'claude', message: 'ping', sessionId: CLAUDE_ID },
      context,
    );
    expect(result.status).toBe('completed');
    expect(storeMocks.findClaudeTranscriptInStore).toHaveBeenCalledWith(CLAUDE_ID);
    expect(runtime.runHeadless).toHaveBeenCalledWith(
      expect.objectContaining({
        link: expect.objectContaining({
          kind: 'claude',
          sessionId: CLAUDE_ID,
          title: 'Found via real findInStore',
        }),
      }),
    );
  });
});
