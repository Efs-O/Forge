import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { setWorkspaceFolders } from '../support/workspaceFolders';
import * as fs from 'fs';
const { registryDir } = vi.hoisted(() => ({
  registryDir: `${process.cwd()}/.test-tmp/background-notify`,
}));
vi.mock('../../src/tools/backgroundRegistry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/tools/backgroundRegistry')>();
  return {
    ...actual,
    backgroundRegistry: new actual.BackgroundRegistry(registryDir, {
      isAlive: () => true,
      processStartMsAsync: async () => 1234,
      killTree: async () => {},
      owner: { pid: process.pid, startedAt: 1234 },
      error: () => {},
      warn: () => {},
      info: () => {},
    }),
  };
});
import {
  BackgroundExecutionManager,
  backgroundExecutionManager,
} from '../../src/tools/BackgroundExecutionManager';
import { makeShellTool } from '../../src/tools/shellTool';
import {
  makeExecutionTool,
  NOTIFY_ON_EXIT_DESCRIPTION,
} from '../../src/tools/backgroundExecutionTools';
import {
  runningBackgroundExecutionsNotice,
  deliverBackgroundExitNotice,
  routeSidebarPrompt,
} from '../../src/sidebar/backgroundExitNotice';
import type { MidTurnTellOrigin } from '../../src/agent/MidTurnInbox';
import { unattendedConversations } from '../../src/chat/unattendedConversations';
// SendPipeline logs every turn through SessionLogger; mock it so this file's
// cancelled-turn test does not write session files.
vi.mock('../../src/sidebar/conversation/SessionLogger', () => ({
  SessionLogger: vi.fn().mockImplementation(function SessionLoggerMock() {
    return {
      flush: vi.fn(),
      updateTitle: vi.fn(),
      logTurnError: vi.fn(),
      logTurnStopped: vi.fn(),
      logTurnEnd: vi.fn(),
    };
  }),
}));
import { SendPipeline, type SendPipelineDeps } from '../../src/sidebar/SendPipeline';
import { RequestChainLifecycle } from '../../src/sidebar/RequestChainLifecycle';
import { MidTurnInbox } from '../../src/agent/MidTurnInbox';
import type {
  ConversationRuntime,
  SidebarRuntime,
} from '../../src/sidebar/conversation/sessionTypes';
import type { ForgeConfig } from '../../src/config/types';
import type { ForgeTurnOutcome } from '../../src/sidebar/turn/turnOutcome';

describe('background shell exit notification', () => {
  const manager = new BackgroundExecutionManager();
  afterEach(async () => {
    await manager.dispose();
    await backgroundExecutionManager.dispose();
    fs.rmSync(registryDir, { recursive: true, force: true });
  });

  it('notifies once on natural exit with bounded tails', async () => {
    const listener = vi.fn();
    manager.onNotifiedExit(listener);
    const execution = await manager.start({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("x".repeat(3000))'],
      cwd: process.cwd(),
      notifyConversationId: 'chat',
    });
    await vi.waitFor(
      () => {
        expect(manager.list().find((item) => item.id === execution.id)?.status).toBe('completed');
      },
      { timeout: 10_000 },
    );
    expect(listener.mock.calls[0]?.[0]).toMatchObject({
      conversationId: 'chat',
      status: 'completed',
    });
    expect(listener.mock.calls[0]?.[0].stdoutTail).toHaveLength(2_000);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('validates notify_on_exit and passes the conversation id to the manager', async () => {
    const startSpy = vi.spyOn(backgroundExecutionManager, 'start').mockResolvedValue({
      id: 'exec-shell',
      status: 'running',
      pid: 22,
      startedAt: Date.now(),
    });
    const restorePreviousFolders = setWorkspaceFolders({ uri: vscode.Uri.file(process.cwd()) });
    try {
      const tool = makeShellTool();
      await expect(
        tool.handler({ command: 'echo hi', notify_on_exit: true }, { beforeMutate: () => {} }),
      ).rejects.toThrow('requires run_in_background=true');
      await expect(
        tool.handler(
          { command: 'echo hi', run_in_background: true, notify_on_exit: true },
          { beforeMutate: () => {} },
        ),
      ).rejects.toThrow('requires a conversation');
      await tool.handler(
        { command: 'echo hi', run_in_background: true, notify_on_exit: true },
        {
          beforeMutate: () => {},
          conversationId: 'the-chat',
        },
      );
      expect(startSpy).toHaveBeenCalledWith(
        expect.objectContaining({ notifyConversationId: 'the-chat' }),
      );
    } finally {
      startSpy.mockRestore();
      restorePreviousFolders();
    }
  });

  it('routes notices to the inbox when reserved and sends them when idle', () => {
    const notice = {
      id: 'exec-test',
      conversationId: 'chat',
      command: 'pwsh',
      args: ['-Command', 'Get-Date'],
      status: 'completed' as const,
      exitCode: 0,
      error: undefined,
      durationMs: 1000,
      stdoutTail: 'changed',
      stderrTail: '',
    };
    const addTell = vi.fn();
    const send = vi.fn();
    const log = vi.fn();
    routeSidebarPrompt('notice', {
      target: { conversationId: 'chat', tellId: 'chip-1' },
      activeConversationId: 'active',
      isReserved: () => true,
      addTell,
      send,
    });
    expect(addTell).toHaveBeenCalledWith({
      conversationId: 'chat',
      text: 'notice',
      internal: false,
      tellId: 'chip-1',
      createdAt: undefined,
      origin: undefined,
    });
    deliverBackgroundExitNotice(
      notice,
      () => true,
      (text, id, echo, internal) => {
        routeSidebarPrompt(text, {
          target: { conversationId: id },
          activeConversationId: 'active',
          isReserved: () => false,
          addTell,
          send,
          echoPrompt: echo,
          internal,
        });
      },
      log,
    );
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('not a message from the user'),
        attachments: undefined,
        conversationId: 'chat',
        echoPrompt: false,
        internal: true,
      }),
    );
    deliverBackgroundExitNotice(notice, () => false, send, log);
    expect(send).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledOnce();
  });

  // Decision 4 of `BUS_REPLY_AFTER_BACKGROUND_WAKE_PLAN.md`: the wake is marked
  // where it is created, so nothing downstream has to recognise the notice by
  // its wording. It reaches the prompt either way the chat is found — as the
  // turn it starts, or as the tell that becomes one.
  it('marks the notice it routes as this chat’s background job exiting', () => {
    const notice = {
      id: 'exec-marked',
      conversationId: 'chat',
      command: 'pwsh',
      args: ['-Command', 'Get-Date'],
      status: 'completed' as const,
      exitCode: 0,
      error: undefined,
      durationMs: 1000,
      stdoutTail: '',
      stderrTail: '',
    };
    const marker = { kind: 'background-exit' as const, jobId: 'exec-marked' };
    const addTell = vi.fn();
    const send = vi.fn();
    let routed: MidTurnTellOrigin | undefined;
    // Idle chat: the notice becomes a turn of its own.
    deliverBackgroundExitNotice(
      notice,
      () => true,
      (text, id, echo, internal, origin) => {
        routed = origin;
        routeSidebarPrompt(text, {
          target: { conversationId: id },
          activeConversationId: 'active',
          isReserved: () => false,
          addTell,
          send,
          echoPrompt: echo,
          internal,
          origin,
        });
      },
      vi.fn(),
    );
    expect(routed).toEqual(marker);
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('not a message from the user'),
        attachments: undefined,
        conversationId: 'chat',
        echoPrompt: false,
        internal: true,
        createdAt: undefined,
        origin: marker,
      }),
    );
    // Busy chat: it waits as a tell, which carries the same marker onward.
    send.mockClear();
    deliverBackgroundExitNotice(
      notice,
      () => true,
      (text, id, echo, internal, origin) => {
        routeSidebarPrompt(text, {
          target: { conversationId: id },
          activeConversationId: 'active',
          isReserved: () => true,
          addTell,
          send,
          echoPrompt: echo,
          internal,
          origin,
        });
      },
      vi.fn(),
    );
    expect(send).not.toHaveBeenCalled();
    expect(addTell).toHaveBeenLastCalledWith(
      expect.objectContaining({
        conversationId: 'chat',
        text: expect.stringContaining('not a message from the user'),
        internal: true,
        origin: marker,
      }),
    );
  });

  it('lists only this chat’s running execution ids, commands, and elapsed times', () => {
    const listRunningForConversation = vi.fn((id: string) =>
      id === 'chat-a'
        ? [
            {
              id: 'exec-abc',
              command: 'python',
              args: ['-m', 'http.server'],
              cwd: '.',
              status: 'running' as const,
              pid: 40,
              startedAt: 10_000,
              finishedAt: undefined,
              exitCode: null,
            },
          ]
        : [],
    );
    const fakeManager = { listRunningForConversation };

    expect(runningBackgroundExecutionsNotice('chat-a', 135_000, fakeManager)).toContain(
      'exec-abc: python -m http.server (running 2m 05s)',
    );
    expect(runningBackgroundExecutionsNotice('chat-b', 135_000, fakeManager)).toBeUndefined();
  });

  it('lists and stops background executions through their native tools', async () => {
    const start = await backgroundExecutionManager.start({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: process.cwd(),
    });
    const listed = JSON.parse(String(await makeExecutionTool().handler({ action: 'list' }))) as {
      executions: Array<{ execution_id: string }>;
    };
    expect(listed.executions.some((execution) => execution.execution_id === start.id)).toBe(true);
    const stopped = JSON.parse(
      String(await makeExecutionTool().handler({ action: 'stop', execution_id: start.id })),
    ) as {
      status: string;
    };
    expect(stopped.status).toBe('terminated');
  });

  it('states list scope and marks executions started by this chat', async () => {
    const current = await backgroundExecutionManager.start({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: process.cwd(),
      env: { FORGE_CONVERSATION_ID: 'chat-a' },
    });
    const other = await backgroundExecutionManager.start({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: process.cwd(),
      env: { FORGE_CONVERSATION_ID: 'chat-b' },
    });
    const tool = makeExecutionTool();
    // The scope claim carried over from `list_executions` (2026-12-01, plan G): a
    // chat that cannot see another chat's job concludes its own job vanished.
    expect(tool.definition.function.description).toContain(
      'list shows every run in this window, from every chat (this_chat marks yours)',
    );
    const listed = JSON.parse(
      String(
        await tool.handler(
          { action: 'list' },
          { beforeMutate: () => {}, conversationId: 'chat-a' },
        ),
      ),
    ) as { executions: Array<{ execution_id: string; this_chat: boolean }> };
    expect(
      listed.executions.find((execution) => execution.execution_id === current.id)?.this_chat,
    ).toBe(true);
    expect(
      listed.executions.find((execution) => execution.execution_id === other.id)?.this_chat,
    ).toBe(false);
  });

  // Everything below is the 2026-10-30 change: the wake is on by default, and a
  // stopped turn silences it. The exit listener IS the wake — backgroundExitNotice
  // routes its text, and a route to an idle chat starts a turn — so "the listener
  // was not called" is the same thing as "the chat did not restart by itself".
  const executionIdOf = (result: unknown): string =>
    String(result).split('\n')[0]!.replace('execution_id: ', '');

  const inWorkspace = async <T>(run: () => Promise<T>): Promise<T> => {
    const restorePreviousFolders = setWorkspaceFolders({ uri: vscode.Uri.file(process.cwd()) });
    try {
      return await run();
    } finally {
      restorePreviousFolders();
    }
  };

  const waitUntilFinishedOn = async (
    target: BackgroundExecutionManager,
    id: string,
  ): Promise<void> =>
    vi.waitFor(
      () =>
        expect(target.list().find((item) => item.id === id)?.status ?? 'running').not.toBe(
          'running',
        ),
      { timeout: 10_000 },
    );

  it('wakes the chat for a background command started with no flag (the new default)', async () => {
    const listener = vi.fn();
    const subscription = backgroundExecutionManager.onNotifiedExit(listener);
    try {
      await inWorkspace(async () => {
        await makeShellTool().handler(
          { command: 'echo armed', run_in_background: true },
          { beforeMutate: () => {}, conversationId: 'wake-chat' },
        );
        await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      });
    } finally {
      subscription.dispose();
    }
    expect(listener.mock.calls[0]?.[0]).toMatchObject({
      conversationId: 'wake-chat',
      status: 'completed',
    });
  });

  it('does not wake a chat that passed notify_on_exit: false', async () => {
    const listener = vi.fn();
    const subscription = backgroundExecutionManager.onNotifiedExit(listener);
    try {
      await inWorkspace(async () => {
        const started = await makeShellTool().handler(
          { command: 'echo quiet', run_in_background: true, notify_on_exit: false },
          { beforeMutate: () => {}, conversationId: 'silent-chat' },
        );
        const id = executionIdOf(started);
        expect(backgroundExecutionManager.list().some((item) => item.id === id)).toBe(true);
        await waitUntilFinishedOn(backgroundExecutionManager, id);
      });
    } finally {
      subscription.dispose();
    }
    expect(listener).not.toHaveBeenCalled();
  });

  it('errors nothing and arms nothing when there is no chat to wake', async () => {
    const startSpy = vi.spyOn(backgroundExecutionManager, 'start').mockResolvedValue({
      id: 'exec-no-chat',
      status: 'running',
      pid: 22,
      startedAt: Date.now(),
    });
    try {
      await inWorkspace(async () => {
        await expect(
          makeShellTool().handler(
            { command: 'echo hi', run_in_background: true },
            { beforeMutate: () => {} },
          ),
        ).resolves.toContain('exec-no-chat');
        expect(startSpy.mock.calls[0]?.[0]).not.toHaveProperty('notifyConversationId');
      });
    } finally {
      startSpy.mockRestore();
    }
  });

  it('a scheduled job run keeps the opt-in default, and an explicit flag still arms it', async () => {
    const startSpy = vi.spyOn(backgroundExecutionManager, 'start').mockResolvedValue({
      id: 'exec-job',
      status: 'running',
      pid: 22,
      startedAt: Date.now(),
    });
    const marker = unattendedConversations.mark('job-chat', {
      jobId: 'job-7',
      jobName: 'morning check',
    });
    try {
      await inWorkspace(async () => {
        const tool = makeShellTool();
        await tool.handler(
          { command: 'echo hi', run_in_background: true },
          { beforeMutate: () => {}, conversationId: 'job-chat' },
        );
        expect(startSpy.mock.calls[0]?.[0]).not.toHaveProperty('notifyConversationId');
        startSpy.mockClear();
        await tool.handler(
          { command: 'echo hi', run_in_background: true, notify_on_exit: true },
          { beforeMutate: () => {}, conversationId: 'job-chat' },
        );
        expect(startSpy.mock.calls[0]?.[0]).toMatchObject({ notifyConversationId: 'job-chat' });
      });
    } finally {
      marker.dispose();
      startSpy.mockRestore();
    }
  });

  it('a stopped turn silences only its own chat, and leaves the job running', async () => {
    const listener = vi.fn();
    const subscription = manager.onNotifiedExit(listener);
    const stopped = await manager.start({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => process.exit(0), 200)'],
      cwd: process.cwd(),
      notifyConversationId: 'stopped-chat',
    });
    try {
      // Disarm, then check the listing before the second start. start() awaits
      // a PATH refresh before spawning, and that await can outlast the first
      // job's 200 ms under load. Nothing between `await start()` resolving and
      // this check yields to the event loop, so the child cannot have exited yet.
      manager.disarmNotify('stopped-chat');
      // Still running and still listed: Stop silences the wake, it does not
      // kill the job or hide it from the next turn's running-jobs notice.
      expect(manager.listRunningForConversation('stopped-chat')).toHaveLength(1);
      const other = await manager.start({
        command: process.execPath,
        args: ['-e', 'setTimeout(() => process.exit(0), 300)'],
        cwd: process.cwd(),
        notifyConversationId: 'other-chat',
      });
      await waitUntilFinishedOn(manager, stopped.id);
      await waitUntilFinishedOn(manager, other.id);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener.mock.calls[0]?.[0]).toMatchObject({
        id: other.id,
        conversationId: 'other-chat',
      });
    } finally {
      subscription.dispose();
    }
  });

  it('stays silent when an execution watch already saw the end', async () => {
    const listener = vi.fn();
    const subscription = backgroundExecutionManager.onNotifiedExit(listener);
    const started = await backgroundExecutionManager.start({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => process.exit(0), 200)'],
      cwd: process.cwd(),
      notifyConversationId: 'watched-chat',
    });
    try {
      const observed = JSON.parse(
        String(
          await makeExecutionTool().handler({
            action: 'watch',
            execution_id: started.id,
            wait_ms: 3_000,
          }),
        ),
      ) as { status: string };
      expect(observed.status).not.toBe('running');
      // real process: the assertion is that nothing arrives after the watch
      // already saw the end, and an absence has no event to await — this window
      // is the bound.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(listener).not.toHaveBeenCalled();
    } finally {
      subscription.dispose();
    }
  });

  const sendAsKind = async (kind: 'cancelled' | 'interrupted' | 'completed'): Promise<void> => {
    const conv = {
      id: 'conv-1',
      title: 'Tab',
      messages: [],
      createdAt: 0,
      updatedAt: 0,
      archived: false,
      active_model: null,
    } as unknown as ConversationRuntime;
    const turns: Record<string, unknown> = {
      cancelled: { kind: 'cancelled', finalText: '' },
      interrupted: { kind: 'interrupted', finalText: 'partial' },
      completed: { kind: 'completed', finalText: 'ok', finishReason: 'stop' },
    };
    const deps: SendPipelineDeps = {
      getConfig: () =>
        ({ active_model: 'qwen', models: [{ name: 'qwen' }] }) as unknown as ForgeConfig,
      getSidebar: () =>
        ({ activeConversationId: conv.id, conversations: [conv] }) as unknown as SidebarRuntime,
      getActive: () => conv,
      agentLoop: {
        coverTranscriptSave: () => undefined,
        isStreamingConv: () => false,
        isCancellationPending: () => false,
        waitForCancelledTurns: async () => undefined,
        runTurn: async () => turns[kind] as ForgeTurnOutcome,
      } as unknown as SendPipelineDeps['agentLoop'],
      requestChains: new RequestChainLifecycle(),
      events: { onBackendError: vi.fn() },
      post: vi.fn(),
      persistSession: vi.fn(),
      postSessionSync: vi.fn(),
      evaluateAfterTurn: async () => undefined,
      resetContextWarning: vi.fn(),
      midTurnInbox: new MidTurnInbox(),
    };
    await new SendPipeline(deps).send('a prompt');
  };

  it('a cancelled turn disarms the wake; an interrupted or completed one keeps it', async () => {
    const disarm = vi
      .spyOn(backgroundExecutionManager, 'disarmNotify')
      .mockImplementation(() => undefined);
    try {
      await sendAsKind('cancelled');
      expect(disarm).toHaveBeenCalledWith('conv-1');
      disarm.mockClear();
      await sendAsKind('interrupted');
      expect(disarm).not.toHaveBeenCalled();
      disarm.mockClear();
      await sendAsKind('completed');
      expect(disarm).not.toHaveBeenCalled();
    } finally {
      disarm.mockRestore();
    }
  });

  it('names both refused notify_on_exit calls outright', () => {
    // The old wording ("Only a background command can notify: true without
    // run_in_background: true, or with no chat, is an error") read as one error
    // or as two. shellTool.ts throws once for each, so the text now states both.
    expect(NOTIFY_ON_EXIT_DESCRIPTION).toBe(
      'On by default with run_in_background: true; pass false to opt out (a server you do not want to hear about, for example). Setting it true is an error in two cases: without run_in_background: true, and in a call that has no chat to notify; omitting it in either case is fine and arms nothing. On exit, Forge posts status and last output into this chat, starting a new turn if idle. For a job you do not need now, or a watcher script that exits when what it watches changes: start it, tell the user, end your turn instead of polling — but stop it before you finish unless keeping it running is what the user asked for. No notice if the window reloads, you stop the job, an `execution` call with action "watch" already saw it end, or the owner stopped the turn — a stopped chat is never restarted by a job finishing, though its jobs keep running and action "list" still shows them.',
    );
  });

  it('the descriptions say the wake is on by default, how to opt out, and when it will not come', () => {
    expect(NOTIFY_ON_EXIT_DESCRIPTION).toMatch(/^On by default with run_in_background: true/u);
    expect(NOTIFY_ON_EXIT_DESCRIPTION).toMatch(/pass false to opt out/u);
    expect(NOTIFY_ON_EXIT_DESCRIPTION).toMatch(/owner stopped the turn/u);
    // The U15-10 negative cases: a model that expects a notice that never comes
    // waits forever, so every case that sends none has to stay named.
    expect(NOTIFY_ON_EXIT_DESCRIPTION).toMatch(/window reloads/u);
    expect(NOTIFY_ON_EXIT_DESCRIPTION).toMatch(/you stop the job/u);
    expect(NOTIFY_ON_EXIT_DESCRIPTION).toMatch(
      /an `execution` call with action "watch" already saw it end/u,
    );
    expect(NOTIFY_ON_EXIT_DESCRIPTION).toMatch(/action "list" still shows them/u);
    expect(NOTIFY_ON_EXIT_DESCRIPTION).not.toMatch(/^Only with run_in_background: true\./u);
    expect(makeExecutionTool().definition.function.description).toMatch(
      /wakes the chat on its own/u,
    );
  });
});
