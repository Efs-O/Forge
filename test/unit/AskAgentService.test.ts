import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deliverAgentReply,
  isAskAgentRunning,
  makeAskAgentHandler,
  renderAskAgentResult,
  type AskAgentRuntime,
  type AskAgentServiceOptions,
} from '../../src/agentMesh/links/askAgentService';
import {
  findBySession,
  rebuildIndex,
  type AgentKind,
  type AgentLink,
} from '../../src/agentMesh/links/chatAgentLinks';
import type { ForgeConfig } from '../../src/config/types';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import type { CheckpointSession } from '../../src/checkpoint/CheckpointStack';
import { unattendedConversations } from '../../src/chat/unattendedConversations';

// Hermetic Claude stores: every test answers liveness from these fakes, never
// from this machine's ~/.claude. The defaults (no process, no transcript) are
// what a session this machine never ran looks like.
const storeMocks = vi.hoisted(() => ({
  readClaudeSessions: vi.fn(),
  findClaudeTranscriptInStore: vi.fn(),
}));
vi.mock('../../src/agentMesh/bus/claudePeer', () => ({
  readClaudeSessions: storeMocks.readClaudeSessions,
  claudeSessionsDir: () => '.claude/sessions',
}));
vi.mock('../../src/agentMesh/bus/claudeSessionStore', () => ({
  findClaudeTranscriptInStore: storeMocks.findClaudeTranscriptInStore,
  listClaudeTranscriptsForCwd: vi.fn(async () => []),
  readClaudeTranscriptMeta: vi.fn(async (_filePath: string, sessionId: string) => ({
    title: sessionId,
  })),
}));

const id = '12d37c90-6da6-4c1c-853c-13487b137fca';
const otherId = '0b1b2163-0d08-4982-aa6a-2123888404f4';
const config = { agent_bus: { enabled: true } } as ForgeConfig;

function conversation(title = 'Design chat'): ConversationRuntime {
  return { id, title, createdAt: 1, updatedAt: 1, messages: [] };
}

function linked(
  agent: AgentKind,
  sessionId = otherId,
  origin: AgentLink['origin'] = 'forge-created',
): AgentLink {
  return {
    kind: agent,
    sessionId,
    cwd: 'C:/repo',
    title: 'Forge · Design chat',
    linkedAt: 1,
    lastUsedAt: 1,
    origin,
  };
}

function setup(
  overrides: Partial<AskAgentRuntime> = {},
  openPanel: 'every_ask' | 'never' = 'every_ask',
  serviceOptions: Partial<AskAgentServiceOptions> = {},
) {
  const events: string[] = [];
  const conv = conversation();
  const runtime: AskAgentRuntime = {
    openPanel: vi.fn<AskAgentRuntime['openPanel']>(async () => 'opened'),
    isLive: vi.fn(async () => false),
    sendLive: vi.fn<AskAgentRuntime['sendLive']>(async () => ({
      status: 'completed',
      finalText: 'reply',
    })),
    runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
      status: 'completed',
      finalText: 'reply',
    })),
    ...overrides,
  };
  const checkpoint = {
    prepareWorkspace: vi.fn(async () => {
      events.push('checkpoint');
      return { finish: async () => events.push('finish'), discard: async () => undefined };
    }),
  } as unknown as CheckpointSession;
  const persistConversation = vi.fn(() => events.push('persist'));
  const handler = makeAskAgentHandler({
    getConfig: () => config,
    runtime,
    getLinkConfig: () => ({
      open_panel: openPanel,
      panel_live_timeout_ms: 2,
      codex_liveness_timeout_ms: 2,
      headless_timeout_ms: 2_700_000,
    }),
    ...serviceOptions,
    createSessionId: () => otherId,
  });
  return { handler, runtime, conv, checkpoint, persistConversation, events };
}

describe('ask_agent session resolution', () => {
  beforeEach(() => {
    rebuildIndex([]);
    storeMocks.readClaudeSessions.mockReset().mockReturnValue([]);
    storeMocks.findClaudeTranscriptInStore.mockReset().mockResolvedValue(undefined);
  });

  it.each(['claude', 'copilot'] as const)('uses an exact live %s link', async (agent) => {
    const state = setup({ isLive: vi.fn(async () => true) });
    state.conv.agentLinks = { [agent]: linked(agent) };
    rebuildIndex([state.conv]);
    const result = await state.handler(
      { agent, message: 'Review this' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    expect(result).toMatchObject({
      agent,
      status: 'completed',
      finalText: 'reply',
      sessionTitle: 'Forge · Design chat',
      live: true,
    });
    expect(renderAskAgentResult(result)).toContain('reply');
    expect(state.runtime.sendLive).toHaveBeenCalledOnce();
    expect(state.runtime.runHeadless).not.toHaveBeenCalled();
    if (agent === 'copilot') expect(state.events[0]).toBe('checkpoint');
    else expect(state.checkpoint.prepareWorkspace).not.toHaveBeenCalled();
    expect(state.events).toContain('persist');
  });

  // 2026-11-09: the header used to be a bare "[Forge ask]", and `forge.sh who`
  // prints titles but no ids, so an agent that wanted to write back to the
  // asking chat later spent turns finding it. The title stays; the id is added.
  it('keeps the full Forge ask text without an owner origin', async () => {
    const state = setup({ isLive: vi.fn(async () => true) });
    state.conv.title = 'Design\n  chat';
    state.conv.agentLinks = { claude: linked('claude') };
    rebuildIndex([state.conv]);
    await state.handler(
      { agent: 'claude', message: 'Review this' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    const prompt = vi.mocked(state.runtime.sendLive).mock.calls[0]?.[2];
    expect(prompt).toBe(
      `[Forge ask from chat "Design chat" · ${id}]\n` +
        `To message this chat again later: forge.sh say claude --to ${id}\n\n` +
        'Review this\n\nReturn a concise answer for the Forge chat.',
    );
  });

  it('identifies an owner Telegram ask in the whole prompt', async () => {
    const state = setup({ isLive: vi.fn(async () => true) });
    state.conv.title = 'Design\n  chat';
    state.conv.agentLinks = { claude: linked('claude') };
    rebuildIndex([state.conv]);
    await state.handler(
      {
        agent: 'claude',
        message: 'Review this',
        origin: { kind: 'owner', channel: 'telegram' },
      },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    const prompt = vi.mocked(state.runtime.sendLive).mock.calls[0]?.[2];
    expect(prompt).toBe(
      `[Owner message via Telegram, relayed by Forge chat "Design chat" · ${id}]\n` +
        `The owner wrote this, not Forge's model. Your answer goes back to the owner's Telegram chat.\n` +
        `To message this chat again later: forge.sh say claude --to ${id}\n\n` +
        'Review this\n\nReturn your answer to the owner; Forge sends it to their Telegram chat.',
    );
  });

  // 2026-11-06: a Codex thread Forge started is an `exec` thread, which the VS
  // Code Codex panel never lists, so opening the panel on it could only ever
  // time out — and while it was open the panel's app-server held that thread's
  // writer lock, which the headless resume then failed to take with a
  // thread-store conflict. Forge was causing the lock itself, on its own thread.
  // So a link Forge created is resumed headlessly and never gets a panel.
  it('never opens a panel on a Codex thread Forge started, and resumes it headlessly', async () => {
    const state = setup({
      isLive: vi.fn(async () => true),
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (options) => {
        expect(options.createSessionId).toBeUndefined(); // a resume, not a new session
        expect(options.startNew).toBeUndefined();
        expect(options.link.sessionId).toBe(otherId);
        return { status: 'completed', finalText: 'resumed answer' };
      }),
    });
    state.conv.agentLinks = { codex: linked('codex') }; // the helper's default origin
    rebuildIndex([state.conv]);
    const result = await state.handler(
      { agent: 'codex', message: 'Continue' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    const rendered = renderAskAgentResult(result);
    expect(rendered).toContain('resumed answer');
    expect(rendered).not.toContain('did not come up');
    expect(rendered).not.toContain('panel could not be opened');
    expect(state.runtime.openPanel).not.toHaveBeenCalled();
    expect(state.runtime.isLive).not.toHaveBeenCalled();
    expect(state.runtime.sendLive).not.toHaveBeenCalled();
    expect(state.runtime.runHeadless).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: 'completed', live: false });
    // The link is what the resume ran on, so it stays exactly where it was.
    expect(state.conv.agentLinks?.codex?.sessionId).toBe(otherId);
  });

  it('keeps a live user-set Codex link on the live delivery path', async () => {
    const state = setup({ isLive: vi.fn(async () => true) });
    state.conv.agentLinks = { codex: linked('codex', otherId, 'user-set') };
    rebuildIndex([state.conv]);
    const result = await state.handler(
      { agent: 'codex', message: 'Continue' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    expect(result).toMatchObject({ status: 'completed', finalText: 'reply', live: true });
    expect(renderAskAgentResult(result)).not.toContain('started a new background thread');
    expect(state.runtime.isLive).toHaveBeenCalledOnce();
    expect(state.runtime.sendLive).toHaveBeenCalledOnce();
    expect(state.runtime.runHeadless).not.toHaveBeenCalled();
  });

  // 2026-12-02: an Antigravity conversation the owner linked from the IDE with
  // `forge.sh say antigravity` keeps its trajectory in the IDE's own store, so
  // handing that session id to `agy --resume <id>` can only answer
  // `not_found: trajectory not found`. The ask used to walk the whole
  // resolution ladder anyway — liveness check, headless resume, and the
  // unlink-and-start-a-new-session path that would have replaced the very link
  // the owner is still using from the IDE — so it refused at the top.
  // 2026-12-11: `--app_data_dir antigravity` (P5, agy 1.5.28) points the CLI at
  // that same store, so the turn now lands in the IDE chat. What the refusal
  // was protecting survives: the route still never enters the ladder, and an
  // IDE link is never unlinked.
  it.each(['first-inbound', 'user-set'] as const)(
    'writes an ask into an Antigravity IDE link (origin %s) through the IDE store',
    async (origin) => {
      const ideSession = 'aa579f7d-5118-4e03-be95-4e53b37f3fb5';
      const state = setup({
        isLive: vi.fn(async () => true),
        runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (options) => {
          expect(options.createSessionId).toBeUndefined(); // a resume, not a new session
          expect(options.startNew).toBeUndefined();
          expect(options.link.sessionId).toBe(ideSession);
          expect(options.appDataDir).toBe('antigravity');
          options.onAccepted?.();
          options.onSessionId(ideSession);
          return { status: 'completed', finalText: 'resumed' };
        }),
      });
      state.conv.agentLinks = { antigravity: linked('antigravity', ideSession, origin) };
      rebuildIndex([state.conv]);
      const onAccepted = vi.fn();
      const onSessionLinked = vi.fn();
      const result = await state.handler(
        { agent: 'antigravity', message: 'Continue' },
        {
          conversation: state.conv,
          checkpoint: state.checkpoint,
          signal: new AbortController().signal,
          workspaceRoot: 'C:/repo',
          persistConversation: state.persistConversation,
          onAccepted,
          onSessionLinked,
        },
      );
      // Not a live transport and not a new background session: the turn went into
      // the chat the owner has open, by a one-shot run that has already exited.
      expect(result).toMatchObject({
        status: 'completed',
        finalText: 'resumed',
        live: false,
        ownerChat: true,
      });
      expect(result.notice).toBe(
        `Written to Antigravity IDE chat "Forge · Design chat" <${ideSession}>. Reload the Antigravity window to see it, and do not type in that chat until you have: a turn typed there now can overwrite this one.\n\n`,
      );
      expect(renderAskAgentResult(result)).toContain('resumed');
      // Never the ladder: no liveness probe, no panel, no live send.
      expect(state.runtime.isLive).not.toHaveBeenCalled();
      expect(state.runtime.openPanel).not.toHaveBeenCalled();
      expect(state.runtime.sendLive).not.toHaveBeenCalled();
      expect(state.runtime.runHeadless).toHaveBeenCalledOnce();
      expect(onAccepted).toHaveBeenCalledOnce();
      expect(onSessionLinked).toHaveBeenCalledOnce();
      // The owner's IDE link survives — same id, same origin — and the success
      // touched it, so `forge.sh say antigravity` still follows this chat.
      expect(state.conv.agentLinks?.antigravity).toMatchObject({
        sessionId: ideSession,
        origin,
      });
      expect(state.conv.agentLinks?.antigravity?.lastUsedAt).toBeGreaterThan(1);
      expect(state.persistConversation).toHaveBeenCalledOnce();
      expect(findBySession(ideSession)).toBe(id);
    },
  );

  // A link Forge created with its own `agy` run IS a CLI session, so it still
  // resumes. The refusal above must not swallow it.
  it('still resumes a forge-created Antigravity session with --resume', async () => {
    const state = setup({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (options) => {
        expect(options.createSessionId).toBeUndefined(); // a resume, not a new session
        expect(options.startNew).toBeUndefined();
        expect(options.link.sessionId).toBe(otherId);
        return { status: 'completed', finalText: 'resumed answer' };
      }),
    });
    state.conv.agentLinks = { antigravity: linked('antigravity') }; // the helper's default origin
    rebuildIndex([state.conv]);
    const result = await state.handler(
      { agent: 'antigravity', message: 'Continue' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    expect(renderAskAgentResult(result)).toContain('resumed answer');
    expect(result).toMatchObject({ status: 'completed', live: false });
    expect(state.runtime.runHeadless).toHaveBeenCalledOnce();
    expect(state.runtime.openPanel).not.toHaveBeenCalled();
    // The link the resume ran on is left exactly where it was.
    expect(state.conv.agentLinks?.antigravity?.sessionId).toBe(otherId);
  });

  // Laptop audit F10 (2026-10-26): a linked Codex thread answered once, then
  // every later send failed with "the Codex panel did not come up …; the ask
  // was not sent", while `who` and the chat header still showed the link as
  // healthy. `openExternal` on a `vscode://` link reports 'opened' whatever the
  // panel then does, so a thread that never appears in the thread list is the
  // only thing actually observed — and this branch used to make that a dead
  // end instead of the headless resume its `'unavailable'` sibling already was.
  // It used to be pinned the other way: "never falls back after timeout".
  // 2026-11-06: a panel-owned (`user-set`) link only — a Forge-created one now
  // skips the panel entirely, as the test above pins.
  it('resumes the same session headlessly when the opened panel never comes up', async () => {
    const state = setup({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (options) => {
        expect(options.createSessionId).toBeUndefined(); // a resume, not a new session
        expect(options.sessionTitle).toBe('Forge · Design chat');
        return { status: 'completed', finalText: 'resumed answer' };
      }),
    });
    state.conv.agentLinks = { codex: linked('codex', otherId, 'user-set') };
    rebuildIndex([state.conv]);
    const result = await state.handler(
      { agent: 'codex', message: 'Continue' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    const rendered = renderAskAgentResult(result);
    expect(rendered).toContain(
      'Codex panel did not come up for session "Forge · Design chat"; resumed headlessly.',
    );
    expect(rendered).toContain('resumed answer');
    expect(result).toMatchObject({ status: 'completed', live: false });
    expect(state.runtime.openPanel).toHaveBeenCalledWith('codex', otherId);
    expect(state.runtime.runHeadless).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'codex',
        link: expect.objectContaining({ sessionId: otherId }),
      }),
    );
    expect(state.runtime.sendLive).not.toHaveBeenCalled();
    // The link is what the resume ran on, so it stays exactly where it was.
    expect(state.conv.agentLinks?.codex?.sessionId).toBe(otherId);
  });

  it('a gone thread found by that resume unlinks the row and starts a fresh session', async () => {
    const freshThread = 'c5a7c3a1-8cb0-427d-b3b7-8ca13d739c59';
    const state = setup({
      isLive: vi.fn(async () => true),
      runHeadless: vi
        .fn()
        .mockResolvedValueOnce({
          status: 'failed',
          finalText: '',
          error: 'no such thread',
          sessionGone: true,
        })
        .mockImplementationOnce(async (options) => {
          options.onSessionId(freshThread);
          return { status: 'completed', finalText: 'new reply' };
        }),
    });
    state.conv.agentLinks = { codex: linked('codex') };
    rebuildIndex([state.conv]);
    const result = await state.handler(
      { agent: 'codex', message: 'Continue' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    const rendered = renderAskAgentResult(result);
    expect(rendered).toContain(
      'Codex session "Forge · Design chat" no longer exists; started a new one.',
    );
    expect(rendered).toContain('new reply');
    expect(state.runtime.isLive).not.toHaveBeenCalled();
    expect(state.runtime.runHeadless).toHaveBeenCalledTimes(2);
    // The header strip's row is the new thread, not the dead one, and the dead
    // id no longer resolves to this chat.
    expect(state.conv.agentLinks?.codex?.sessionId).toBe(freshThread);
    expect(findBySession(otherId)).toBeUndefined();
    expect(findBySession(freshThread)).toBe(id);
  });

  // 2026-11-06: a thread an earlier ask started still had an active writer, so
  // every resume failed with Codex's thread-store conflict and the link stayed.
  // The writer is a Codex panel or another Codex window holding the thread open,
  // not a run still working, so the notice says where it is.
  it('a Codex thread open in another window unlinks the row, starts a fresh session and says where it is', async () => {
    const freshThread = 'c5a7c3a1-8cb0-427d-b3b7-8ca13d739c59';
    const state = setup({
      runHeadless: vi
        .fn()
        .mockResolvedValueOnce({
          status: 'failed',
          finalText: '',
          error: 'thread-store conflict: thread x already has an active writer',
          sessionLocked: true,
        })
        .mockImplementationOnce(async (options) => {
          expect(options.createSessionId).toBeUndefined(); // a new Codex thread
          expect(options.startNew).toBe(true);
          options.onSessionId(freshThread);
          return { status: 'completed', finalText: 'new reply' };
        }),
    });
    state.conv.agentLinks = { codex: linked('codex') };
    rebuildIndex([state.conv]);
    const result = await state.handler(
      { agent: 'codex', message: 'Continue' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    const rendered = renderAskAgentResult(result);
    expect(rendered).toContain(
      'Codex session "Forge · Design chat" is open in another Codex window (for example the VS Code Codex panel) and could not be resumed; unlinked it and started a new one.',
    );
    expect(rendered).not.toContain('no longer exists');
    expect(rendered).not.toContain('unlink this session in the chat header');
    expect(rendered).toContain('new reply');
    expect(result).toMatchObject({ status: 'completed' });
    expect(state.runtime.runHeadless).toHaveBeenCalledTimes(2);
    expect(state.conv.agentLinks?.codex?.sessionId).toBe(freshThread);
    expect(findBySession(otherId)).toBeUndefined();
    expect(findBySession(freshThread)).toBe(id);
  });

  // Suspect B of the same audit: the Codex thread list is read by spawning a
  // throwaway app-server, and `CodexDiscovery` REJECTS when that process does
  // not answer in time. Nothing caught it, so a slow app-server failed the ask
  // with a discovery message — read as "the thread is gone" when all it proves
  // is "I could not look".
  // A panel-owned link only: a Forge-created Codex thread skips the panel, and
  // the test above pins that. What stays here is that a liveness check that
  // cannot answer is "unknown", not "gone".
  it('opens the panel once for a panel-owned link when liveness cannot be checked, then resumes headlessly if still unknown', async () => {
    const state = setup({
      isLive: vi.fn(async () => {
        throw new Error('Codex discovery timed out after 2000ms.');
      }),
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
        status: 'completed',
        finalText: 'resumed',
      })),
    });
    state.conv.agentLinks = { codex: linked('codex', otherId, 'user-set') };
    rebuildIndex([state.conv]);
    const result = await state.handler(
      { agent: 'codex', message: 'Continue' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    const rendered = renderAskAgentResult(result);
    expect(result.status).toBe('completed');
    expect(rendered).toContain('resumed');
    expect(rendered).toContain('Codex session could not be checked; resumed headlessly.');
    expect(rendered).not.toContain('did not come up');
    expect(state.runtime.openPanel).toHaveBeenCalledOnce();
    expect(state.runtime.runHeadless).toHaveBeenCalledOnce();
    expect(state.conv.agentLinks?.codex?.sessionId).toBe(otherId);
  });

  it('does not open a panel when liveness cannot be checked and panel opening is disabled', async () => {
    const state = setup(
      {
        isLive: vi.fn(async () => {
          throw new Error('Codex discovery timed out after 2000ms.');
        }),
        runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
          status: 'completed',
          finalText: 'resumed',
        })),
      },
      'never',
    );
    state.conv.agentLinks = { codex: linked('codex', otherId, 'user-set') };
    rebuildIndex([state.conv]);
    const result = await state.handler(
      { agent: 'codex', message: 'Continue' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    expect(renderAskAgentResult(result)).toContain(
      'could not be checked (Codex discovery timed out after 2000ms.); resumed headlessly.',
    );
    expect(state.runtime.openPanel).not.toHaveBeenCalled();
    expect(state.runtime.runHeadless).toHaveBeenCalledOnce();
  });

  it('a check that fails while waiting for a panel-owned panel goes to the headless resume at once', async () => {
    const isLive = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(async () => {
        throw new Error('Codex app-server exited with code 1 before thread/list completed.');
      });
    const state = setup({
      isLive,
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
        status: 'completed',
        finalText: 'resumed',
      })),
    });
    state.conv.agentLinks = { codex: linked('codex', otherId, 'user-set') };
    rebuildIndex([state.conv]);
    const result = await state.handler(
      { agent: 'codex', message: 'Continue' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    const rendered = renderAskAgentResult(result);
    expect(rendered).toContain('Codex session could not be checked; resumed headlessly.');
    expect(rendered).toContain('resumed');
    expect(state.runtime.openPanel).toHaveBeenCalledOnce();
    expect(state.runtime.runHeadless).toHaveBeenCalledOnce();
  });

  // Panel-owned, because the lead it asserts comes from the panel path.
  it('a headless resume that also fails says what the owner can do, and keeps the link', async () => {
    const state = setup({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
        status: 'failed',
        finalText: '',
        error: 'auth expired',
      })),
    });
    state.conv.agentLinks = { codex: linked('codex', otherId, 'user-set') };
    rebuildIndex([state.conv]);
    const result = await state.handler(
      { agent: 'codex', message: 'Continue' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    const rendered = renderAskAgentResult(result);
    expect(rendered).toContain('auth expired');
    expect(rendered).toContain('panel did not come up');
    expect(rendered).toContain('unlink this session in the chat header');
    expect(state.conv.agentLinks?.codex?.sessionId).toBe(otherId);
  });

  it('a live-check failure keeps the answer as a verdict instead of claiming a failed delivery', async () => {
    const runtime = {
      isLive: vi.fn(async () => {
        throw new Error('Codex discovery timed out after 2000ms.');
      }),
      sendLive: vi.fn<AskAgentRuntime['sendLive']>(),
    } as unknown as AskAgentRuntime;
    await expect(
      deliverAgentReply(
        runtime,
        'codex',
        linked('codex'),
        'the answer',
        new AbortController().signal,
      ),
    ).resolves.toBe(false);
    expect(runtime.sendLive).not.toHaveBeenCalled();
  });

  it('sends through the live adapter after the opened panel becomes live', async () => {
    const isLive = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const state = setup({ isLive });
    state.conv.agentLinks = { claude: linked('claude') };
    rebuildIndex([state.conv]);
    const result = await state.handler(
      { agent: 'claude', message: 'Review' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    expect(renderAskAgentResult(result)).toContain('reply');
    expect(state.runtime.openPanel).toHaveBeenCalledOnce();
    expect(state.runtime.sendLive).toHaveBeenCalledOnce();
    expect(state.runtime.runHeadless).not.toHaveBeenCalled();
  });

  it('resumes headlessly when panels are disabled and falls back when the opener is unavailable', async () => {
    const state = setup(
      {
        runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
          status: 'completed',
          finalText: 'resumed',
        })),
      },
      'never',
    );
    state.conv.agentLinks = { codex: linked('codex') };
    rebuildIndex([state.conv]);
    const result = await state.handler(
      { agent: 'codex', message: 'Continue' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    expect(renderAskAgentResult(result)).toContain('resumed');
    expect(state.runtime.runHeadless).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'codex',
        link: expect.objectContaining({ sessionId: otherId }),
      }),
    );
    expect(state.runtime.openPanel).not.toHaveBeenCalled();

    const unavailable = setup({
      openPanel: vi.fn<AskAgentRuntime['openPanel']>(async () => 'unavailable'),
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
        status: 'completed',
        finalText: 'resumed',
      })),
    });
    unavailable.conv.agentLinks = { claude: linked('claude') };
    rebuildIndex([unavailable.conv]);
    const fallback = await unavailable.handler(
      { agent: 'claude', message: 'Continue' },
      {
        conversation: unavailable.conv,
        checkpoint: unavailable.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: unavailable.persistConversation,
      },
    );
    expect(renderAskAgentResult(fallback)).toContain('panel could not be opened');
    expect(unavailable.runtime.runHeadless).toHaveBeenCalledOnce();
  });

  it.each(['claude', 'copilot'] as const)(
    'persists a new %s session before spawning',
    async (agent) => {
      const state = setup({
        runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (options) => {
          expect(state.conv.agentLinks?.[agent]?.sessionId).toBe(otherId);
          expect(state.events).toContain('persist');
          expect(options.createSessionId).toBe(otherId);
          expect(options.sessionTitle).toBe('Forge · Design chat');
          return { status: 'completed', finalText: 'done' };
        }),
      });
      const result = await state.handler(
        { agent, message: 'Review' },
        {
          conversation: state.conv,
          checkpoint: state.checkpoint,
          signal: new AbortController().signal,
          workspaceRoot: 'C:/repo',
          persistConversation: state.persistConversation,
        },
      );
      expect(renderAskAgentResult(result)).toContain('done');
      if (agent === 'copilot')
        expect(state.events.indexOf('checkpoint')).toBeLessThan(state.events.indexOf('persist'));
      else expect(state.checkpoint.prepareWorkspace).not.toHaveBeenCalled();
    },
  );

  it('reports accepted only after the new headless process has started', async () => {
    const state = setup({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (options) => {
        options.onAccepted?.();
        options.onSessionId(otherId);
        return { status: 'completed', finalText: 'done' };
      }),
    });
    const onAccepted = vi.fn();
    await state.handler(
      { agent: 'claude', message: 'Review' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
        onAccepted,
      },
    );
    expect(onAccepted).toHaveBeenCalledWith(expect.objectContaining({ sessionId: otherId }));
  });

  it('removes a pre-created Claude link when the first run fails before reporting a session', async () => {
    const state = setup({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
        status: 'failed',
        finalText: '',
        error: 'CLI unavailable',
      })),
    });
    const result = await state.handler(
      { agent: 'claude', message: 'Review' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    expect(renderAskAgentResult(result)).toContain('CLI unavailable');
    expect(state.conv.agentLinks?.claude).toBeUndefined();
    expect(state.persistConversation).toHaveBeenCalledTimes(2);
  });

  it('removes a pre-created Copilot link when the first run fails without output', async () => {
    const state = setup({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
        status: 'failed',
        finalText: '',
        error: 'auth failed',
      })),
    });
    const result = await state.handler(
      { agent: 'copilot', message: 'Review' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    expect(renderAskAgentResult(result)).toContain('auth failed');
    expect(state.conv.agentLinks?.copilot).toBeUndefined();
    expect(state.persistConversation).toHaveBeenCalledTimes(2);
  });

  it('keeps a failed Claude link once the CLI has confirmed its session exists', async () => {
    const state = setup({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (options) => {
        options.onSessionId(otherId);
        return { status: 'failed', finalText: '', error: 'turn failed' };
      }),
    });
    await state.handler(
      { agent: 'claude', message: 'Review' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    expect(state.conv.agentLinks?.claude?.sessionId).toBe(otherId);
    expect(state.persistConversation).toHaveBeenCalledTimes(2);
  });

  it('saves a new Codex thread at the first session id event and carries the title in the first line', async () => {
    const thread = 'c5a7c3a1-8cb0-427d-b3b7-8ca13d739c58';
    const state = setup({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (options) => {
        expect(state.conv.agentLinks?.codex).toBeUndefined();
        expect(options.startNew).toBe(true); // a new thread, never a resume of the placeholder
        expect(options.createSessionId).toBeUndefined();
        expect(options.prompt.startsWith('Forge · Design chat\n')).toBe(true);
        options.onSessionId(thread);
        expect(state.conv.agentLinks?.codex?.sessionId).toBe(thread);
        return { status: 'completed', finalText: 'done' };
      }),
    });
    const result = await state.handler(
      { agent: 'codex', message: 'Review' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    const rendered = renderAskAgentResult(result);
    expect(
      rendered.startsWith(
        `Codex: started a new background thread <${thread}> (not your open Codex panel chat); use /link in this chat to link a panel chat instead.\n`,
      ),
    ).toBe(true);
    expect(state.persistConversation).toHaveBeenCalledOnce();
  });

  it('replaces a gone session and tells the user', async () => {
    const state = setup(
      {
        runHeadless: vi
          .fn()
          .mockResolvedValueOnce({ status: 'failed', finalText: '', sessionGone: true })
          .mockResolvedValueOnce({ status: 'completed', finalText: 'new reply' }),
      },
      'never',
    );
    state.conv.agentLinks = { claude: linked('claude') };
    rebuildIndex([state.conv]);
    const result = await state.handler(
      { agent: 'claude', message: 'Review' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    expect(renderAskAgentResult(result)).toContain('no longer exists; started a new one');
    expect(state.runtime.runHeadless).toHaveBeenCalledTimes(2);
  });

  // 2026-11-17 laptop fresh-install test (findings 11 and 12): a chat opened by
  // `forge.sh say --new` from a desktop Claude session over WinRM carries the
  // desktop's session id, so the laptop has neither the live session nor any
  // transcript of it. The ask used to open an empty Claude panel in the owner's
  // editor and then fail a headless resume of a session never on this machine.
  it('a Claude session this machine never had: no panel, no resume, a fresh session', async () => {
    const foreign = '4f6d2a1c-9b3e-4b57-9e1f-6b8c0d2a4e5f';
    const state = setup({
      hasLocalTranscript: vi.fn(() => false),
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (options) => {
        options.onSessionId(otherId);
        return { status: 'completed', finalText: 'new reply' };
      }),
    });
    state.conv.agentLinks = { claude: linked('claude', foreign) };
    rebuildIndex([state.conv]);
    const result = await state.handler(
      { agent: 'claude', message: 'Review' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    expect(state.runtime.hasLocalTranscript).toHaveBeenCalledWith(
      'claude',
      expect.objectContaining({ sessionId: foreign }),
    );
    expect(state.runtime.openPanel).not.toHaveBeenCalled();
    expect(state.runtime.sendLive).not.toHaveBeenCalled();
    // The one headless run starts a session of this machine's own; nothing
    // tries to resume the id the other machine owns.
    expect(state.runtime.runHeadless).toHaveBeenCalledOnce();
    const run = vi.mocked(state.runtime.runHeadless).mock.calls[0]?.[0];
    expect(run).toMatchObject({ agent: 'claude', createSessionId: otherId });
    expect(run).not.toHaveProperty('sessionId');
    // The refusal also carries the liveness line, so the chat never goes
    // looking for the foreign id on disk after the ask has already replaced it.
    expect(result.notice).toBe(
      `Claude session "Forge · Design chat" is not on this machine; started a new one. ` +
        'No transcript found under ~/.claude/projects — this machine never ran it; ' +
        'ask the owner to re-link; do not search the filesystem. ' +
        `Session <${otherId}>.\n`,
    );
    expect(renderAskAgentResult(result)).toContain('is not on this machine; started a new one.');
    expect(result).toMatchObject({ status: 'completed', finalText: 'new reply', live: false });
    // The other machine's link is gone from the index; the new session owns the
    // chat, so a later ask does not fail the same way.
    expect(state.conv.agentLinks?.claude?.sessionId).toBe(otherId);
    expect(findBySession(foreign)).toBeUndefined();
    expect(findBySession(otherId)).toBe(id);
  });

  // A stale linked session still resumes headlessly, and the notice names why:
  // the last write is stated, so no chat goes looking for it on disk. The
  // transcript is two hours old against the one-hour threshold
  // (LINKED_SESSION_STALE_MS), injected through the store fake — no sleep, and
  // the age only drifts by the test's own run time, far from any boundary.
  it('leads the headless resume of a stale linked session with the liveness line', async () => {
    const state = setup({}, 'never');
    state.conv.agentLinks = { claude: linked('claude', id) };
    rebuildIndex([state.conv]);
    storeMocks.findClaudeTranscriptInStore.mockResolvedValue({
      sessionId: id,
      title: 'Forge · Design chat',
      updatedAtMs: Date.now() - 2 * 60 * 60_000,
    });
    const result = await state.handler(
      { agent: 'claude', message: 'Review' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    // The ask consulted the store it was pointed at, and the resume it got
    // leads with the stale line instead of a bare "resumed headlessly".
    expect(storeMocks.findClaudeTranscriptInStore).toHaveBeenCalledWith(id, expect.any(String));
    expect(result.notice).toBe(
      'Claude session "Forge · Design chat" is stale: last written 2 h ago; ' +
        'no process is registered for it; asking resumes it headlessly; ' +
        'do not search the filesystem. ' +
        `Session <${id}>.\n`,
    );
    expect(result).toMatchObject({ status: 'completed', finalText: 'reply', live: false });
  });

  it('a Claude transcript this machine does have keeps the panel and the resume', async () => {
    const state = setup({
      hasLocalTranscript: vi.fn(() => true),
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
        status: 'completed',
        finalText: 'resumed',
      })),
    });
    state.conv.agentLinks = { claude: linked('claude') };
    rebuildIndex([state.conv]);
    const result = await state.handler(
      { agent: 'claude', message: 'Review' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    expect(state.runtime.openPanel).toHaveBeenCalledWith('claude', otherId);
    expect(state.runtime.runHeadless).toHaveBeenCalledOnce();
    expect(renderAskAgentResult(result)).toContain(
      'Claude panel did not come up for session "Forge · Design chat"; resumed headlessly.',
    );
    expect(renderAskAgentResult(result)).not.toContain('is not on this machine');
    // The link is what the resume ran on, so it stays exactly where it was.
    expect(state.conv.agentLinks?.claude?.sessionId).toBe(otherId);
  });

  it('passes stop through to the live session and reports that Claude may still work', async () => {
    const state = setup({
      isLive: vi.fn(async () => true),
      sendLive: vi.fn<AskAgentRuntime['sendLive']>(async () => ({
        status: 'cancelled',
        finalText: '',
        mayStillBeWorking: true,
      })),
    });
    state.conv.agentLinks = { claude: linked('claude') };
    rebuildIndex([state.conv]);
    const controller = new AbortController();
    const result = await state.handler(
      { agent: 'claude', message: 'Review' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: controller.signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    expect(renderAskAgentResult(result)).toContain('session may still be working');
    expect(state.runtime.sendLive).toHaveBeenCalledWith(
      'claude',
      expect.objectContaining({ sessionId: otherId }),
      expect.any(String),
      controller.signal,
      'ask',
      expect.any(Function),
    );
  });

  it('enforces the jobs CLI gate', async () => {
    const state = setup();
    const marker = unattendedConversations.mark(id, { jobId: 'j', jobName: 'nightly' });
    try {
      const result = await state.handler(
        { agent: 'claude', message: 'Review' },
        {
          conversation: state.conv,
          checkpoint: state.checkpoint,
          signal: new AbortController().signal,
          workspaceRoot: 'C:/repo',
          persistConversation: state.persistConversation,
        },
      );
      expect(renderAskAgentResult(result)).toContain('jobs.allow_cli_agents');
      expect(state.runtime.runHeadless).not.toHaveBeenCalled();
    } finally {
      marker.dispose();
    }
  });

  // BL-076 (2026-12-11 hunt): `capture.finish()` sat inside a `finally`, so a
  // finalize rejection replaced the answer the CLI agent had already returned.
  // Real triggers: the workspace changing while Forge finalizes, and an
  // exclusive lock on a changed path (antivirus, an Office or SQLite lock). The
  // answer must survive and say the Undo record is missing.
  it('keeps the finished answer when the checkpoint finalize throws', async () => {
    const state = setup();
    const runningDuringFinish: boolean[] = [];
    const checkpoint = {
      prepareWorkspace: vi.fn(async () => ({
        finish: async () => {
          runningDuringFinish.push(isAskAgentRunning(id));
          throw new Error(
            'Workspace changed while Forge was finalizing. Recovery data is retained at C:/recovery',
          );
        },
        discard: async () => undefined,
      })),
    } as unknown as CheckpointSession;
    const result = await state.handler(
      { agent: 'copilot', message: 'Review this' },
      {
        conversation: state.conv,
        checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    expect(result).toMatchObject({ agent: 'copilot', status: 'completed', finalText: 'reply' });
    expect(result.error).toBeUndefined();
    const rendered = renderAskAgentResult(result);
    expect(rendered).toContain('reply');
    expect(rendered).toContain('Rollback coverage for this ask is incomplete');
    expect(rendered).toContain('no Undo entry');
    // The slot stays held while the finalize runs, so the ask still counts
    // toward the cap and reads as busy until it is done.
    expect(runningDuringFinish).toEqual([true]);
    expect(isAskAgentRunning(id)).toBe(false);
  });

  // A stopped copilot ask can already have changed files, and its rendering is
  // a fixed line, so the finalize notice has to reach that line too.
  it('keeps a cancelled ask and still names the missing Undo record', async () => {
    const state = setup({
      runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
        status: 'cancelled',
        finalText: '',
      })),
    });
    const checkpoint = {
      prepareWorkspace: vi.fn(async () => ({
        finish: async () => {
          throw new Error('Forge could not finalize rollback coverage.');
        },
        discard: async () => undefined,
      })),
    } as unknown as CheckpointSession;
    const result = await state.handler(
      { agent: 'copilot', message: 'Review this' },
      {
        conversation: state.conv,
        checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    expect(result.status).toBe('cancelled');
    const rendered = renderAskAgentResult(result);
    expect(rendered).toContain('Rollback coverage for this ask is incomplete');
    expect(rendered).toContain('Stopped the');
  });

  // 2026-12-15 (header refresh lane): an ask-side link change saved only, so
  // the sidebar header kept the old tab data until some later inbound `say`
  // re-posted it. The ask service now re-posts the projection after every
  // wrapped persist. These drive the handler directly with no live turn
  // around it, which is what the bug needed: a loop's per-round posts would
  // have masked it.
  it('posts the tab projection after an ask creates a link', async () => {
    const snapshots: (string | undefined)[] = [];
    const holder: { conv?: ConversationRuntime } = {};
    const state = setup(
      {
        runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
          status: 'completed',
          finalText: 'reply',
        })),
      },
      'never',
      { postSessionSync: () => snapshots.push(holder.conv?.agentLinks?.claude?.sessionId) },
    );
    holder.conv = state.conv;
    await state.handler(
      { agent: 'claude', message: 'Review' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    // A post happened, and by the time it did the new link was already saved.
    expect(snapshots).toContain(otherId);
    expect(state.conv.agentLinks?.claude?.sessionId).toBe(otherId);
  });

  it('posts the tab projection after an ask unlinks a dead session', async () => {
    const snapshots: (string | undefined)[] = [];
    const holder: { conv?: ConversationRuntime } = {};
    const state = setup(
      {
        runHeadless: vi
          .fn()
          .mockResolvedValueOnce({ status: 'failed', finalText: '', sessionGone: true })
          .mockResolvedValueOnce({ status: 'completed', finalText: 'new reply' }),
      },
      'never',
      { postSessionSync: () => snapshots.push(holder.conv?.agentLinks?.claude?.sessionId) },
    );
    holder.conv = state.conv;
    state.conv.agentLinks = { claude: linked('claude') };
    rebuildIndex([state.conv]);
    const result = await state.handler(
      { agent: 'claude', message: 'Review' },
      {
        conversation: state.conv,
        checkpoint: state.checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation: state.persistConversation,
      },
    );
    expect(renderAskAgentResult(result)).toContain('no longer exists; started a new one');
    // One post saw the unlink: no Claude link at that moment, then the fresh
    // session's link again.
    expect(snapshots).toContain(undefined);
    expect(state.conv.agentLinks?.claude?.sessionId).toBe(otherId);
  });
});
