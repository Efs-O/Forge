import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../src/llm/types';

const { prepareCliChatAgent, runCliChat, runWarmCliChat } = vi.hoisted(() => ({
  prepareCliChatAgent: vi.fn(),
  runCliChat: vi.fn(),
  runWarmCliChat: vi.fn(),
}));

/** The Forge channel, captured instead of created: `src/util/logger` builds a
 *  VS Code output channel the moment it is imported. `vscode` itself comes
 *  from the `test/support/vscode.ts` alias in `vitest.config.mts`. */
const logged = vi.hoisted(() => ({
  warn: [] as string[],
  info: [] as string[],
  error: [] as string[],
}));

vi.mock('../../src/cliAgents/CliChatRunner', () => ({
  prepareCliChatAgent,
  runCliChat,
  runWarmCliChat,
}));

vi.mock('../../src/util/logger', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/util/logger')>();
  return {
    ...real,
    getLogger: () => ({
      info: (message: string) => logged.info.push(message),
      warn: (message: string) => logged.warn.push(message),
      error: (message: string) => logged.error.push(message),
    }),
  };
});

import { runCliTurn, type CliTurnContext } from '../../src/sidebar/turn/CliTurn';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import { PLAN_UNCHANGED_NOTE, renderPlan } from '../../src/tools/planTools';

describe('CLI turn plan context', () => {
  beforeEach(() => {
    prepareCliChatAgent.mockReset().mockResolvedValue({ cliName: 'codex', executable: 'codex' });
    runCliChat.mockReset().mockResolvedValue({
      status: 'completed',
      finalText: 'Done.',
      assistantText: 'Done.',
    });
  });

  it('passes the full current plan to the CLI path, never the unchanged-plan marker', async () => {
    let cliMessages: ChatMessage[] = [];
    runCliChat.mockImplementation(async (options: { messages: ChatMessage[] }) => {
      cliMessages = options.messages;
      return { status: 'completed', finalText: 'Done.', assistantText: 'Done.' };
    });
    const items = [{ text: 'finish the active task', status: 'active' as const }];
    const conv = {
      id: 'cli-plan',
      title: 'CLI plan',
      createdAt: 0,
      updatedAt: 0,
      messages: [{ role: 'user', content: 'continue' }],
      plan: { items, updatedAt: 1 },
    } as ConversationRuntime;
    const lifecycle = {
      register: vi.fn(),
      markStreaming: vi.fn(),
      clearStreaming: vi.fn(),
      settle: vi.fn(),
      terminationKind: vi.fn(),
    };
    const checkpoints = {
      beginTurn: vi.fn(() => ({})),
      depth: vi.fn(() => 0),
      commitTurn: vi.fn(),
    };
    const context = {
      workspaceRoot: '/repo',
      lifecycle,
      checkpoints,
      events: {},
      cliSessions: {},
      cliDriver: {},
      commitUserPrompt: vi.fn(),
      onTranscriptChanged: vi.fn(),
      emitAgentProgress: vi.fn(),
    } as unknown as CliTurnContext;

    await runCliTurn(
      context,
      conv,
      { name: 'codex', provider: 'cli', cli: 'codex' } as never,
      'continue',
      undefined,
      vi.fn(),
    );

    const modelText = cliMessages.map((message) => String(message.content)).join('\n');
    expect(modelText).toContain(renderPlan(items));
    expect(modelText).not.toContain(PLAN_UNCHANGED_NOTE);
  });

  it.each([
    { name: 'a memory index', memory: ['- note: a saved fact'], plan: undefined },
    {
      name: 'an open plan',
      memory: [],
      plan: { items: [{ text: 'finish it', status: 'active' as const }], updatedAt: 1 },
    },
  ])('sends the CLI the message just typed on every turn, with $name', async ({ memory, plan }) => {
    const sent: string[] = [];
    runCliChat.mockImplementation(async (options: { messages: ChatMessage[] }) => {
      const users = options.messages.filter((message) => message.role === 'user');
      sent.push(String(users.at(-1)?.content));
      return { status: 'completed', finalText: 'Done.', assistantText: 'Done.' };
    });
    const conv = {
      id: 'cli-latest',
      title: 'CLI latest',
      createdAt: 0,
      updatedAt: 0,
      messages: [],
      ...(plan ? { plan } : {}),
    } as unknown as ConversationRuntime;
    const context = {
      workspaceRoot: '/repo',
      lifecycle: {
        register: vi.fn(),
        markStreaming: vi.fn(),
        clearStreaming: vi.fn(),
        settle: vi.fn(),
        terminationKind: vi.fn(),
      },
      events: {},
      cliSessions: {},
      cliDriver: {},
      listMemoryLines: () => memory,
      commitUserPrompt: (target: ConversationRuntime, content: string) => {
        target.messages.push({ role: 'user', content });
      },
      onTranscriptChanged: vi.fn(),
      emitAgentProgress: vi.fn(),
    } as unknown as CliTurnContext;

    for (const text of ['first', 'second', 'third']) {
      await runCliTurn(
        context,
        conv,
        { name: 'codex', provider: 'cli', cli: 'codex' } as never,
        text,
        undefined,
        vi.fn(),
      );
    }

    expect(sent.map((content) => content.split('\n').at(-1))).toEqual(['first', 'second', 'third']);
  });

  it('uses the conversation work folder for CLI preparation and execution', async () => {
    let executionRoot = '';
    runCliChat.mockImplementationOnce(async (options: { workspaceRoot: string }) => {
      executionRoot = options.workspaceRoot;
      return { status: 'completed', finalText: 'Done.', assistantText: 'Done.' };
    });
    const conv = {
      id: 'cli-folder',
      title: 'CLI folder',
      createdAt: 0,
      updatedAt: 0,
      messages: [{ role: 'user', content: 'continue' }],
      workFolder: '/repo-worktree',
    } as ConversationRuntime;
    const context = {
      workspaceRoot: '/repo-window',
      lifecycle: {
        register: vi.fn(),
        markStreaming: vi.fn(),
        clearStreaming: vi.fn(),
        settle: vi.fn(),
        terminationKind: vi.fn(),
      },
      events: {},
      cliSessions: {},
      cliDriver: {},
      commitUserPrompt: vi.fn(),
      onTranscriptChanged: vi.fn(),
      emitAgentProgress: vi.fn(),
    } as unknown as CliTurnContext;

    await runCliTurn(
      context,
      conv,
      { name: 'codex', provider: 'cli', cli: 'codex' } as never,
      'continue',
      undefined,
      vi.fn(),
    );

    expect(prepareCliChatAgent).toHaveBeenCalledWith(expect.anything(), '/repo-worktree');
    expect(executionRoot).toBe('/repo-worktree');
  });

  it('omits a finished plan from CLI messages and the warm resume task', async () => {
    let cliMessages: ChatMessage[] = [];
    let planPrompt: string | undefined;
    runWarmCliChat
      .mockReset()
      .mockImplementation(async (options: { messages: ChatMessage[]; planPrompt?: string }) => {
        cliMessages = options.messages;
        planPrompt = options.planPrompt;
        return { status: 'completed', finalText: 'Done.', assistantText: 'Done.' };
      });
    const items = [{ text: 'finish the archived work', status: 'done' as const }];
    const conv = {
      id: 'cli-finished-plan',
      title: 'CLI finished plan',
      createdAt: 0,
      updatedAt: 0,
      messages: [{ role: 'user', content: 'continue with new work' }],
      plan: { items, updatedAt: 1 },
      cli_sessions: { codex: 'warm-session' },
    } as ConversationRuntime;
    const lifecycle = {
      register: vi.fn(),
      markStreaming: vi.fn(),
      clearStreaming: vi.fn(),
      settle: vi.fn(),
      terminationKind: vi.fn(),
    };
    const checkpoints = {
      beginTurn: vi.fn(() => ({})),
      depth: vi.fn(() => 0),
      commitTurn: vi.fn(),
    };
    const context = {
      workspaceRoot: '/repo',
      lifecycle,
      checkpoints,
      events: {},
      cliSessions: {},
      cliDriver: undefined,
      commitUserPrompt: vi.fn(),
      onTranscriptChanged: vi.fn(),
      emitAgentProgress: vi.fn(),
    } as unknown as CliTurnContext;

    await runCliTurn(
      context,
      conv,
      { name: 'codex', provider: 'cli', cli: 'codex' } as never,
      'continue with new work',
      undefined,
      vi.fn(),
    );

    const modelText = cliMessages.map((message) => String(message.content)).join('\n');
    const cliRunner = await vi.importActual<typeof import('../../src/cliAgents/CliChatRunner')>(
      '../../src/cliAgents/CliChatRunner',
    );
    const resumeTask = cliRunner.buildCliResumeTask(cliMessages, planPrompt);
    expect(modelText).not.toContain(renderPlan(items));
    expect(planPrompt).toBeUndefined();
    expect(resumeTask).not.toContain(renderPlan(items));
  });

  it('logs a CLI that could not be prepared, and commits no user message', async () => {
    // The report's empty transcript, both halves at once: the failure landed
    // in `prepareCliChatAgent`, before the turn could commit the user's
    // message, and this catch had no log line while the cloud turn's had one
    // (`ProviderTurn.ts:109`), so the Forge channel said nothing at all.
    prepareCliChatAgent.mockRejectedValueOnce(
      new Error('claude CLI not found on PATH — install it and log in.'),
    );
    // `runWarmCliChat` keeps its implementation from the test above (only
    // `runCliChat` is reset in `beforeEach`), so clear the call lists here.
    runCliChat.mockClear();
    runWarmCliChat.mockClear();
    logged.error.length = 0;
    const conv = {
      id: 'cli-setup-failed',
      title: 'CLI setup',
      createdAt: 0,
      updatedAt: 0,
      messages: [],
    } as ConversationRuntime;
    const lifecycle = {
      register: vi.fn(),
      markStreaming: vi.fn(),
      clearStreaming: vi.fn(),
      settle: vi.fn(),
      terminationKind: vi.fn(),
    };
    const commitUserPrompt = vi.fn();
    const context = {
      workspaceRoot: '/repo',
      lifecycle,
      events: {},
      cliSessions: {},
      cliDriver: {},
      commitUserPrompt,
      onTranscriptChanged: vi.fn(),
      emitAgentProgress: vi.fn(),
    } as unknown as CliTurnContext;

    const outcome = await runCliTurn(
      context,
      conv,
      { name: 'codex', provider: 'cli', cli: 'codex' } as never,
      'continue',
      undefined,
      vi.fn(),
    );

    expect(outcome.kind).toBe('failed');
    expect(logged.error).toHaveLength(1);
    expect(logged.error[0]).toContain('cli setup failed model=codex');
    expect(logged.error[0]).toContain('claude CLI not found on PATH');
    // The user's prompt is committed after the prepare stage, which this
    // failure never gets past: that is what left the transcript `messages: []`.
    expect(commitUserPrompt).not.toHaveBeenCalled();
    expect(conv.messages).toHaveLength(0);
    expect(runCliChat).not.toHaveBeenCalled();
    expect(runWarmCliChat).not.toHaveBeenCalled();
  });

  it('settles as failed when a CLI catch hook throws', async () => {
    runCliChat.mockImplementationOnce(async () => {
      throw new Error('CLI request failed');
    });
    const conv = {
      id: 'cli-hook-failed',
      title: 'CLI hook failure',
      createdAt: 0,
      updatedAt: 0,
      messages: [],
    } as ConversationRuntime;
    const lifecycle = {
      register: vi.fn(),
      markStreaming: vi.fn(),
      clearStreaming: vi.fn(),
      settle: vi.fn(),
      terminationKind: vi.fn(),
    };
    const finished = vi.fn();
    const context = {
      workspaceRoot: '/repo',
      lifecycle,
      events: {
        onBackendError: () => {
          throw new Error('backend error hook failed');
        },
        onGenerationFinished: finished,
      },
      cliSessions: {},
      cliDriver: {},
      commitUserPrompt: vi.fn(),
      onTranscriptChanged: vi.fn(),
      emitAgentProgress: vi.fn(),
    } as unknown as CliTurnContext;

    await expect(
      runCliTurn(
        context,
        conv,
        { name: 'codex', provider: 'cli', cli: 'codex' } as never,
        'continue',
        undefined,
        vi.fn(),
      ),
    ).rejects.toThrow('backend error hook failed');

    expect(lifecycle.settle).toHaveBeenCalledWith('cli-hook-failed');
    expect(finished).toHaveBeenCalledWith('codex', 'cli-hook-failed', '', 'failed');
  });

  it('puts a CLI tool status line in the transcript and the activity feed', async () => {
    // The Antigravity protocol emits `[antigravity: run_command]`; this is the
    // half that carries it into the chat transcript, the activity row and the
    // mirrored progress milestone.
    prepareCliChatAgent.mockResolvedValue({ cliName: 'antigravity', executable: 'agy' });
    runWarmCliChat
      .mockReset()
      .mockImplementation(async (options: { onStatus: (detail: string) => void }) => {
        options.onStatus('[antigravity: run_command]');
        return { status: 'completed', finalText: 'Done.', assistantText: 'Done.' };
      });
    const conv = {
      id: 'cli-status',
      title: 'CLI status',
      createdAt: 0,
      updatedAt: 0,
      messages: [{ role: 'user', content: 'list the files' }],
      cli_sessions: { antigravity: 'warm-session' },
    } as ConversationRuntime;
    const lifecycle = {
      register: vi.fn(),
      markStreaming: vi.fn(),
      clearStreaming: vi.fn(),
      settle: vi.fn(),
      terminationKind: vi.fn(),
    };
    const emitAgentProgress = vi.fn();
    const posted: unknown[] = [];
    const context = {
      workspaceRoot: '/repo',
      lifecycle,
      events: {},
      cliSessions: {},
      cliDriver: undefined,
      commitUserPrompt: vi.fn(),
      onTranscriptChanged: vi.fn(),
      emitAgentProgress,
    } as unknown as CliTurnContext;

    await runCliTurn(
      context,
      conv,
      { name: 'antigravity', provider: 'cli', cli: 'agy' } as never,
      'list the files',
      undefined,
      (message) => posted.push(message),
    );

    expect(conv.messages).toContainEqual({
      role: 'tool',
      content: '[antigravity: run_command]',
      name: 'antigravity',
    });
    expect(posted).toContainEqual({
      type: 'toolActivity',
      toolName: 'antigravity',
      detail: '[antigravity: run_command]',
    });
    expect(emitAgentProgress).toHaveBeenCalledWith({
      conversationId: 'cli-status',
      kind: 'status',
      text: 'antigravity: running a command…',
    });
  });

  it('deletes the stored CLI conversation and shows the gone text when it is gone', async () => {
    runWarmCliChat.mockReset().mockResolvedValue({
      status: 'failed',
      finalText: '',
      assistantText: '',
      error: 'conversation "11111111-2222-4333-8444-555555555555" not found',
      sessionGone: true,
    });
    const conv = {
      id: 'cli-gone-conversation',
      title: 'CLI gone',
      createdAt: 0,
      updatedAt: 0,
      messages: [{ role: 'user', content: 'continue' }],
      cli_sessions: { antigravity: '11111111-2222-4333-8444-555555555555' },
    } as ConversationRuntime;
    const lifecycle = {
      register: vi.fn(),
      markStreaming: vi.fn(),
      clearStreaming: vi.fn(),
      settle: vi.fn(),
      terminationKind: vi.fn(),
    };
    const posted: unknown[] = [];
    const context = {
      workspaceRoot: '/repo',
      lifecycle,
      events: {},
      cliSessions: {},
      cliDriver: undefined,
      commitUserPrompt: vi.fn(),
      onTranscriptChanged: vi.fn(),
      emitAgentProgress: vi.fn(),
    } as unknown as CliTurnContext;

    const outcome = await runCliTurn(
      context,
      conv,
      { name: 'antigravity', provider: 'cli', cli: 'agy' } as never,
      'continue',
      undefined,
      (message) => posted.push(message),
    );

    // The dead id goes with the turn: leaving it would fail the next message
    // the same way instead of starting a fresh conversation.
    expect(conv.cli_sessions).toEqual({});
    expect(posted).toContainEqual({
      type: 'error',
      message:
        'The Antigravity conversation this chat was using no longer exists; your next message starts a new one.',
    });
    expect(outcome).toMatchObject({
      kind: 'failed',
      error:
        'The Antigravity conversation this chat was using no longer exists; your next message starts a new one.',
    });
  });
});
