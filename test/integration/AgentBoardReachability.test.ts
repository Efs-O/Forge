import * as fs from 'fs';
import { EventEmitter } from 'events';
import type * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { AgentBoardPanel } from '../../src/agentMesh/board/AgentBoardPanel';
import type { AgentBoardHostToPanel } from '../../src/agentMesh/board/AgentBoardPanelMessages';
import {
  createBoardCliWaker,
  findRecordedSessionInFacade,
  resetBoardCliWakeForTests,
} from '../../src/agentMesh/board/agentBoardCliWake';
import { authorColourKey, authorLabel } from '../../src/agentMesh/board/agentBoardLabels';
import { postToAgentBoard } from '../../src/agentMesh/board/agentBoardPost';
import { AgentBoardStore } from '../../src/agentMesh/board/agentBoardStore';
import type {
  ChatAgentSession,
  ConversationSessionHost,
} from '../../src/agentMesh/links/chatAgentSessions';
import type {
  AskAgentRunResult,
  AskAgentRuntime,
} from '../../src/agentMesh/links/liveSessionDelivery';
import { handleAgentBoardRoute } from '../../src/backend/agentBoardRoute';
import { DEFAULT_ANTIGRAVITY_IDE_STORE } from '../../src/config/agentBusSchema';
import type { ForgeConfig } from '../../src/config/types';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';
import type { SidebarProvider } from '../../src/sidebar/SidebarProvider';
import { deliverBoardCliNotice, makeAgentBoardTools } from '../../src/tools/agentBoardTools';

const panelMocks = vi.hoisted(() => {
  const webview = {
    html: '',
    cspSource: 'vscode-webview:',
    asWebviewUri: vi.fn((uri: { toString(): string }) => uri),
    postMessage: vi.fn(),
    onDidReceiveMessage: vi.fn(),
  };
  const panel = {
    webview,
    reveal: vi.fn(),
    dispose: vi.fn(),
    onDidDispose: vi.fn(),
    viewColumn: 1 as number | undefined,
  };
  return { webview, panel, createWebviewPanel: vi.fn(() => panel) };
});

vi.mock('vscode', () => ({
  window: {
    createWebviewPanel: panelMocks.createWebviewPanel,
    createOutputChannel: vi.fn(() => ({ appendLine: vi.fn() })),
    tabGroups: { activeTabGroup: { viewColumn: 1 } },
  },
  ViewColumn: { Active: 1 },
  Uri: {
    joinPath: vi.fn((...parts: unknown[]) => ({
      fsPath: parts.map(String).join('/'),
      toString: () => parts.map(String).join('/'),
    })),
  },
}));

vi.mock('../../src/monitor/MonitorPanel', () => ({
  MonitorPanel: { placement: () => undefined },
}));

vi.mock('../../src/agentMesh/links/agentTargetStores', () => ({
  findInStore: vi.fn(async () => undefined),
}));

const getConfig = (): ForgeConfig =>
  ({
    agent_bus: { enabled: true, antigravity_ide_store: 'custom-ide-store' },
  }) as ForgeConfig;

function makeRuntime(
  headlessImpl?: (
    opts: Parameters<AskAgentRuntime['runHeadless']>[0],
  ) => Promise<AskAgentRunResult>,
): AskAgentRuntime & {
  runHeadless: ReturnType<typeof vi.fn<AskAgentRuntime['runHeadless']>>;
} {
  const runHeadless = vi.fn<AskAgentRuntime['runHeadless']>(
    headlessImpl ?? (async () => ({ status: 'completed', finalText: 'cli answer' })),
  );
  return {
    openPanel: async () => 'unavailable',
    isLive: async () => false,
    hasLocalTranscript: () => true,
    sendLive: async () => ({ status: 'completed', finalText: '' }),
    runHeadless,
  };
}

function fakeReq(method: 'GET' | 'POST'): http.IncomingMessage {
  return Object.assign(new EventEmitter(), {
    method,
    headers: {},
  }) as unknown as http.IncomingMessage;
}

function fakeRes(): {
  res: http.ServerResponse;
  status: () => number;
  body: () => Record<string, unknown>;
} {
  let code = 0;
  let text = '';
  const res = {
    writeHead: (c: number) => {
      code = c;
    },
    end: (chunk?: string) => {
      text = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    status: () => code,
    body: () => JSON.parse(text) as Record<string, unknown>,
  };
}

let tempRoot: string;
let store: AgentBoardStore;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-reach-'));
  store = new AgentBoardStore({ root: tempRoot, board: '/repo' });
  AgentBoardPanel.current = undefined;
  panelMocks.webview.postMessage.mockReset();
  panelMocks.webview.onDidReceiveMessage.mockReset();
  panelMocks.panel.onDidDispose.mockReset();
});

afterEach(() => {
  resetBoardCliWakeForTests();
  vi.restoreAllMocks();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('AgentBoardReachability (D8)', () => {
  it('AC17: resumes claude, codex, agy-CLI, and agy-IDE headlessly in the right store', async () => {
    const start = await postToAgentBoard(store, {
      title: 'Store matrix',
      body: 'init',
      from: { kind: 'owner', id: 'owner', name: 'owner' },
    });
    expect(start.ok).toBe(true);
    if (!start.ok) return;

    const recordedSessions: ChatAgentSession[] = [
      {
        agent: 'antigravity',
        sessionId: 'agy-cli-rec',
        cwd: '/repo',
        title: 'CLI task',
        origin: 'new_task',
        createdAt: 1,
        lastUsedAt: 1,
      },
      {
        agent: 'antigravity',
        sessionId: 'agy-ide-rec',
        cwd: '/repo',
        title: 'IDE task',
        origin: 'linked',
        ideStore: true,
        createdAt: 2,
        lastUsedAt: 2,
      },
    ];
    const facade = {
      status: () => ({ conversations: [{ id: 'chat-1', title: 'Main', archived: false }] }),
      getConversation: (): ConversationSessionHost => ({ agentSessions: recordedSessions }),
    };

    const runtime = makeRuntime();
    const findInStore = vi.fn(async (_agent, sessionId: string) => {
      if (sessionId === 'agy-cli-unrec') return { sessionId, title: 'CLI unrec' };
      if (sessionId === 'agy-ide-unrec') {
        return { sessionId, title: 'IDE unrec', ideStore: true as const };
      }
      return undefined;
    });
    const waker = createBoardCliWaker({
      runtime,
      getConfig,
      getWorkspaceRoot: () => '/repo',
      findRecordedSession: (agent, id) => findRecordedSessionInFacade(facade, agent, id),
      findInStore,
    });

    const cases: Array<{ target: string; expectAppDataDir: string | undefined }> = [
      { target: 'claude:c-1', expectAppDataDir: undefined },
      { target: 'codex:x-1', expectAppDataDir: undefined },
      { target: 'antigravity:agy-cli-rec', expectAppDataDir: undefined },
      { target: 'antigravity:agy-ide-rec', expectAppDataDir: 'custom-ide-store' },
      { target: 'antigravity:agy-cli-unrec', expectAppDataDir: undefined },
      {
        target: 'antigravity:agy-ide-unrec',
        expectAppDataDir:
          getConfig().agent_bus?.antigravity_ide_store ?? DEFAULT_ANTIGRAVITY_IDE_STORE,
      },
    ];

    for (const [index, entry] of cases.entries()) {
      const result = await postToAgentBoard(
        store,
        {
          thread: start.threadId,
          body: `ping ${entry.target}`,
          from: { kind: 'owner', id: 'owner', name: 'owner' },
          to: entry.target,
        },
        { wakeCli: waker({ store, onNotice: vi.fn() }) },
      );
      expect(result.ok).toBe(true);
      await vi.waitFor(() => expect(runtime.runHeadless).toHaveBeenCalledTimes(index + 1));
      const callOpts = runtime.runHeadless.mock.calls[index]?.[0];
      expect(callOpts?.appDataDir).toBe(entry.expectAppDataDir);
    }
    // Recorded sessions never triggered findInStore; only the two unrecorded agy sessions did.
    expect(findInStore).toHaveBeenCalledTimes(2);
  });

  it('AC18: reports sync and detached gone/failed notices to panel, posting Forge chat, and forge.sh system post', async () => {
    // 1. Synchronous gone notice (missing local transcript) returns in wake text and onNotice.
    const noTranscriptRuntime = makeRuntime();
    noTranscriptRuntime.hasLocalTranscript = () => false;
    const syncNotices: string[] = [];
    const syncWaker = createBoardCliWaker({
      runtime: noTranscriptRuntime,
      getConfig,
      getWorkspaceRoot: () => '/repo',
      findInStore: async () => undefined,
    });
    const syncPost = await postToAgentBoard(
      store,
      {
        title: 'Sync gone',
        body: 'hello',
        from: { kind: 'owner', id: 'owner', name: 'owner' },
        to: 'claude:c-gone',
      },
      { wakeCli: syncWaker({ store, onNotice: (m) => syncNotices.push(m) }) },
    );
    expect(syncPost.ok).toBe(true);
    if (!syncPost.ok) return;
    const expectedSyncGone =
      "board: claude session c-gone no longer exists in claude's store; the post is on the board but nothing was delivered.";
    expect(syncPost.wake.trim()).toBe(expectedSyncGone);
    expect(syncNotices).toEqual([expectedSyncGone]);
    expect(noTranscriptRuntime.runHeadless).not.toHaveBeenCalled();

    // 2. Detached gone notice from Forge chat board_post delivers directly via deliverBoardCliNotice.
    const goneAgyRuntime = makeRuntime(async () => ({
      status: 'failed',
      finalText: '',
      error: 'conversation "agy-404" not found',
      sessionGone: true,
    }));
    const deliverChatMessage = vi.fn(async () => ({ kind: 'turn' }));
    const chatWaker = createBoardCliWaker({
      runtime: goneAgyRuntime,
      getConfig,
      getWorkspaceRoot: () => '/repo',
      findInStore: async (_agent, sessionId) => ({ sessionId, title: sessionId }),
    });
    const [boardPostTool] = makeAgentBoardTools({
      getStore: async () => store,
      getConfig,
      wakeCli: (s, senderChatId) =>
        chatWaker({
          store: s,
          onNotice: (notice) =>
            deliverBoardCliNotice(() => ({ deliverChatMessage }), senderChatId, notice),
        }),
    });
    const toolReply = await boardPostTool!.handler(
      { title: 'Chat post gone', body: 'check this', to: 'antigravity:agy-404' },
      { conversationId: 'chat-sender-1' } as never,
    );
    expect(toolReply).toContain('waking antigravity in background…');
    await vi.waitFor(() => expect(deliverChatMessage).toHaveBeenCalledTimes(1));
    expect(deliverChatMessage).toHaveBeenCalledWith(
      "board: antigravity session agy-404 no longer exists in antigravity's store; the post is on the board but nothing was delivered.",
      'chat-sender-1',
    );

    // 2b. Detached failure through a mounted AgentBoardPanel posts { type: 'notice' } to the panel.
    const panelStart = await postToAgentBoard(store, {
      title: 'Panel detached fail',
      body: 'init',
      from: { kind: 'owner', id: 'owner', name: 'owner' },
    });
    if (!panelStart.ok) throw new Error('seed failed');
    let panelReceive!: (msg: unknown) => Promise<void>;
    panelMocks.webview.onDidReceiveMessage.mockImplementation((handler) => {
      panelReceive = handler;
      return { dispose: vi.fn() };
    });
    const panelFailRuntime = makeRuntime(async () => ({
      status: 'failed',
      finalText: '',
      error: 'codex crashed',
    }));
    const panelFacade = {
      status: () => ({ conversations: [] }),
      getConversation: () => undefined,
    } as unknown as ForgeHostFacade;
    AgentBoardPanel.createOrShow(
      {
        extensionUri: { fsPath: '/ext' } as vscode.Uri,
        workspaceRoot: '/repo',
        getConfig,
        getFacade: () => panelFacade,
        sidebar: { deliverChatMessage: vi.fn() } as unknown as SidebarProvider,
        getStore: async () => store,
        askRuntime: panelFailRuntime,
      },
      { subscriptions: [] } as unknown as vscode.ExtensionContext,
    );
    await panelReceive({
      type: 'post',
      threadId: panelStart.threadId,
      body: 'wake codex',
      to: 'codex:x-panel-fail',
    });
    await vi.waitFor(() => {
      const notices = panelMocks.webview.postMessage.mock.calls
        .map((call) => call[0] as AgentBoardHostToPanel)
        .filter((msg) => msg.type === 'notice');
      expect(notices).toContainEqual({
        type: 'notice',
        message:
          'board: waking codex session x-panel-fail failed: codex crashed; the post is on the board.',
      });
    });
    AgentBoardPanel.current = undefined;
    panelMocks.webview.postMessage.mockReset();
    panelMocks.webview.onDidReceiveMessage.mockReset();

    // 3. Detached failure from forge.sh route appends a system post addressed to the poster, with no hooks.
    const failedRuntime = makeRuntime(async () => ({
      status: 'failed',
      finalText: '',
      error: 'boom',
    }));
    const routeWaker = createBoardCliWaker({
      runtime: failedRuntime,
      getConfig,
      getWorkspaceRoot: () => '/repo',
      findInStore: async () => undefined,
    });
    const postResponse = fakeRes();
    const posterUuid = '11111111-1111-4111-8111-111111111111';
    await handleAgentBoardRoute(
      fakeReq('POST'),
      postResponse.res,
      '/agent/board/post',
      {
        cwd: '/repo',
        kind: 'claude',
        sessionId: posterUuid,
        title: 'CLI-to-CLI fail',
        body: 'please check',
        to: 'codex:x-fail',
      },
      {
        board: { forRoot: async () => store, wakeCli: routeWaker },
      },
    );
    expect(postResponse.status()).toBe(200);
    const postedThreadId = String(postResponse.body().threadId);
    await vi.waitFor(() => {
      const events = store.readThread(postedThreadId)?.events ?? [];
      expect(events).toHaveLength(2);
    });
    expect(failedRuntime.runHeadless).toHaveBeenCalledTimes(1);
    const sysEvent = store.readThread(postedThreadId)?.events[1];
    expect(sysEvent?.from).toEqual({ kind: 'system', id: 'board', name: 'board' });
    expect(sysEvent?.to).toBe(`claude:${posterUuid}`);
    expect(sysEvent?.body).toBe(
      'board: waking codex session x-fail failed: boom; the post is on the board.',
    );
    expect(authorLabel(sysEvent!.from)).toBe('System');
    expect(authorColourKey(sysEvent!.from)).toBe('');

    // forge.sh board wait returns that system notice to the poster.
    const waitResponse = fakeRes();
    await handleAgentBoardRoute(
      fakeReq('GET'),
      waitResponse.res,
      '/agent/board/wait-poll',
      {
        cwd: '/repo',
        kind: 'claude',
        sessionId: posterUuid,
        thread: postedThreadId,
      },
      { board: { forRoot: async () => store } },
    );
    expect(waitResponse.status()).toBe(200);
    expect(waitResponse.body().hasEvents).toBe(true);
    expect(String(waitResponse.body().text)).toContain('waking codex session x-fail failed: boom');
  });

  it('AC19: wakes CLI targets from chat and forge.sh, blocks self-wake, and stops CLI loops at 20 wakes/hour', async () => {
    const runtime = makeRuntime();
    const waker = createBoardCliWaker({
      runtime,
      getConfig,
      getWorkspaceRoot: () => '/repo',
      findInStore: async () => undefined,
    });
    const [boardPostTool] = makeAgentBoardTools({
      getStore: async () => store,
      getConfig,
      wakeCli: (s) => waker({ store: s, onNotice: vi.fn() }),
    });

    const claudeUuid = '22222222-2222-4222-8222-222222222222';
    const codexUuid = '33333333-3333-4333-8333-333333333333';

    // Forge chat wakes CLI session.
    const chatStart = await boardPostTool!.handler(
      { title: 'Loop test', body: 'msg 1', to: `claude:${claudeUuid}` },
      { conversationId: 'chat-1' } as never,
    );
    const threadId = /\(([^)]+)\)/u.exec(String(chatStart))?.[1];
    expect(threadId).toBeDefined();
    if (!threadId) return;
    await vi.waitFor(() => expect(runtime.runHeadless).toHaveBeenCalledTimes(1));

    // Self-wake from claude:c-1 to claude:c-1 is refused and wakes nothing.
    const selfRes = fakeRes();
    await handleAgentBoardRoute(
      fakeReq('POST'),
      selfRes.res,
      '/agent/board/post',
      {
        cwd: '/repo',
        kind: 'claude',
        sessionId: claudeUuid,
        thread: threadId,
        body: 'to self',
        to: `claude:${claudeUuid}`,
      },
      { board: { forRoot: async () => store, wakeCli: waker } },
    );
    expect(selfRes.status()).toBe(400);
    expect(String(selfRes.body().error)).toContain('to names yourself');
    expect(runtime.runHeadless).toHaveBeenCalledTimes(1);

    // Two CLI sessions ping-ponging reach the 20-wake/hour limit; the 21st wake is not run.
    for (let i = 2; i <= 20; i++) {
      const sender =
        i % 2 === 0 ? { agent: 'claude', id: claudeUuid } : { agent: 'codex', id: codexUuid };
      const target = i % 2 === 0 ? `codex:${codexUuid}` : `claude:${claudeUuid}`;
      const r = fakeRes();
      await handleAgentBoardRoute(
        fakeReq('POST'),
        r.res,
        '/agent/board/post',
        {
          cwd: '/repo',
          kind: sender.agent,
          sessionId: sender.id,
          thread: threadId,
          body: `hop ${i}`,
          to: target,
        },
        { board: { forRoot: async () => store, wakeCli: waker } },
      );
      expect(r.status()).toBe(200);
      await vi.waitFor(() => expect(runtime.runHeadless).toHaveBeenCalledTimes(i));
    }

    const r21 = fakeRes();
    await handleAgentBoardRoute(
      fakeReq('POST'),
      r21.res,
      '/agent/board/post',
      {
        cwd: '/repo',
        kind: 'codex',
        sessionId: codexUuid,
        thread: threadId,
        body: 'hop 21',
        to: `claude:${claudeUuid}`,
      },
      { board: { forRoot: async () => store, wakeCli: waker } },
    );
    expect(r21.status()).toBe(200);
    expect(r21.body().wake).toBe('posted; not woken (wake limit for this thread)');
    expect(runtime.runHeadless).toHaveBeenCalledTimes(20);
  });

  it('AC20: picker lists CLI sessions recorded by open chats once, even if they posted in the thread, and excludes system', async () => {
    const start = await postToAgentBoard(store, {
      title: 'Picker thread',
      body: 'start',
      from: { kind: 'owner', id: 'owner', name: 'owner' },
    });
    if (!start.ok) throw new Error('seed failed');
    // claude:c-both posted in the thread AND is recorded in chat-1; system also posted.
    await postToAgentBoard(store, {
      thread: start.threadId,
      body: 'from claude',
      from: { kind: 'cli_agent', id: 'claude:c-both', name: 'claude' },
    });
    await postToAgentBoard(store, {
      thread: start.threadId,
      body: 'sys notice',
      from: { kind: 'system', id: 'board', name: 'board' },
      to: 'claude:c-both',
    });

    const sessions: ChatAgentSession[] = [
      {
        agent: 'claude',
        sessionId: 'c-both',
        cwd: '/repo',
        title: 'Both task',
        origin: 'new_task',
        createdAt: 1,
        lastUsedAt: 1,
      },
      {
        agent: 'antigravity',
        sessionId: 'agy-silent',
        cwd: '/repo',
        title: 'Silent agy task',
        origin: 'new_task',
        createdAt: 2,
        lastUsedAt: 2,
      },
    ];
    let receive!: (msg: unknown) => Promise<void>;
    panelMocks.webview.onDidReceiveMessage.mockImplementation((handler) => {
      receive = handler;
      return { dispose: vi.fn() };
    });
    const facade = {
      status: () => ({ conversations: [{ id: 'chat-1', title: 'Open Chat', archived: false }] }),
      getConversation: (): ConversationSessionHost => ({ agentSessions: sessions }),
    } as unknown as ForgeHostFacade;
    const context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
    AgentBoardPanel.createOrShow(
      {
        extensionUri: { fsPath: '/ext' } as vscode.Uri,
        workspaceRoot: '/repo',
        getConfig,
        getFacade: () => facade,
        sidebar: { deliverChatMessage: vi.fn() } as unknown as SidebarProvider,
        getStore: async () => store,
        askRuntime: makeRuntime(),
      },
      context,
    );

    await receive({ type: 'ready' });
    const stateMsg = panelMocks.webview.postMessage.mock.calls
      .map((call) => call[0] as AgentBoardHostToPanel)
      .find((msg) => msg.type === 'state');
    expect(stateMsg?.type).toBe('state');
    if (!stateMsg || stateMsg.type !== 'state') return;
    const options = stateMsg.toOptions[start.threadId] ?? [];
    const cliOptions = options.filter((o) => o.group === 'cli');
    expect(cliOptions.map((o) => o.id)).toEqual(['claude:c-both', 'antigravity:agy-silent']);
    expect(cliOptions.find((o) => o.id === 'antigravity:agy-silent')?.label).toBe(
      'antigravity · Silent agy task',
    );
    expect(options.some((o) => o.id === 'board')).toBe(false);
  });

  it('refuses wakes with no open workspace folder and uses route-validated cwd when present', async () => {
    const runtime = makeRuntime();
    const findInStore = vi.fn(async () => ({ sessionId: 'agy-route', title: 'Route task' }));
    const notices: string[] = [];
    const waker = createBoardCliWaker({
      runtime,
      getConfig,
      getWorkspaceRoot: () => undefined,
      findInStore,
    });

    // Missing workspace folder refuses synchronously before lookup or spawn.
    const emptyResult = await postToAgentBoard(
      store,
      {
        title: 'No folder',
        body: 'hello',
        from: { kind: 'owner', id: 'owner', name: 'owner' },
        to: 'antigravity:agy-empty',
      },
      { wakeCli: waker({ store, onNotice: (msg) => notices.push(msg) }) },
    );
    expect(emptyResult.ok).toBe(true);
    if (!emptyResult.ok) return;
    const expectedRefusal =
      'board: cannot wake antigravity session agy-empty: no workspace folder is open; the post is on the board.';
    expect(emptyResult.wake.trim()).toBe(expectedRefusal);
    expect(notices).toEqual([expectedRefusal]);
    expect(findInStore).not.toHaveBeenCalled();
    expect(runtime.runHeadless).not.toHaveBeenCalled();

    // forge.sh route passes its validated cwd even when window workspaceRoot is undefined.
    const routeRes = fakeRes();
    await handleAgentBoardRoute(
      fakeReq('POST'),
      routeRes.res,
      '/agent/board/post',
      {
        cwd: '/validated/repo',
        kind: 'claude',
        sessionId: '44444444-4444-4444-8444-444444444444',
        title: 'Route cwd',
        body: 'wake agy',
        to: 'antigravity:agy-route',
      },
      { board: { forRoot: async () => store, wakeCli: waker } },
    );
    expect(routeRes.status()).toBe(200);
    await vi.waitFor(() => expect(runtime.runHeadless).toHaveBeenCalledTimes(1));
    expect(findInStore).toHaveBeenCalledWith(
      'antigravity',
      'agy-route',
      '/validated/repo',
      expect.any(AbortSignal),
    );
    expect(runtime.runHeadless.mock.calls[0]?.[0]?.link.cwd).toBe('/validated/repo');
  });

  it('surfaces findInStore errors via failedBoardNotice instead of falling back to a false gone notice', async () => {
    const runtime = makeRuntime();
    const notices: string[] = [];
    const waker = createBoardCliWaker({
      runtime,
      getConfig,
      getWorkspaceRoot: () => '/repo',
      findInStore: async () => {
        throw new Error('agy acp timed out');
      },
    });
    const res = await postToAgentBoard(
      store,
      {
        title: 'Lookup error',
        body: 'ping',
        from: { kind: 'owner', id: 'owner', name: 'owner' },
        to: 'antigravity:agy-err',
      },
      { wakeCli: waker({ store, onNotice: (msg) => notices.push(msg) }) },
    );
    expect(res.ok).toBe(true);
    await vi.waitFor(() => expect(notices).toHaveLength(1));
    expect(notices[0]).toBe(
      'board: waking antigravity session agy-err failed: agy acp timed out; the post is on the board.',
    );
    expect(runtime.runHeadless).not.toHaveBeenCalled();
  });
});
