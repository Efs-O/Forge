import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import {
  AgentBoardPanel,
  AGENT_BOARD_READ_ONLY_MESSAGE,
  boardColumn,
} from '../../src/agentMesh/board/AgentBoardPanel';
import { postToAgentBoard } from '../../src/agentMesh/board/agentBoardPost';
import { AgentBoardStore } from '../../src/agentMesh/board/agentBoardStore';
import type {
  AgentBoardPanelToHost,
  AgentBoardToOption,
} from '../../src/agentMesh/board/AgentBoardPanelMessages';
import type { AskAgentRuntime } from '../../src/agentMesh/links/liveSessionDelivery';
import { getLogger } from '../../src/util/logger';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';
import type { SidebarProvider } from '../../src/sidebar/SidebarProvider';

const mocks = vi.hoisted(() => {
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
    /** The column the panel sits in, set per test; `undefined` before layout. */
    viewColumn: 1 as number | undefined,
  };
  return {
    webview,
    panel,
    createWebviewPanel: vi.fn(() => panel),
    /** `window.tabGroups.activeTabGroup.viewColumn`, set per test. */
    activeViewColumn: 1 as number | undefined,
    /** What `MonitorPanel.placement()` answers, set per test. */
    monitorPlacement: undefined as
      | { viewColumn?: number | undefined; visible: boolean }
      | undefined,
  };
});

vi.mock('vscode', () => ({
  window: {
    createWebviewPanel: mocks.createWebviewPanel,
    createOutputChannel: vi.fn(() => ({ appendLine: vi.fn() })),
    tabGroups: {
      activeTabGroup: {
        get viewColumn() {
          return mocks.activeViewColumn;
        },
      },
    },
  },
  ViewColumn: { Active: 1 },
  Uri: {
    joinPath: vi.fn((...parts: unknown[]) => ({
      fsPath: parts
        .map((part) =>
          typeof part === 'object' && part !== null && 'fsPath' in part
            ? (part as { fsPath: string }).fsPath
            : String(part),
        )
        .join('/'),
      toString: () => parts.map(String).join('/'),
    })),
  },
}));

vi.mock('../../src/monitor/MonitorPanel', () => ({
  MonitorPanel: {
    placement: () => mocks.monitorPlacement,
  },
}));

vi.mock('../../src/agentMesh/links/agentTargetStores', () => ({
  findInStore: vi.fn(async (_config, _agent, sessionId: string) => ({
    sessionId,
    title: sessionId,
  })),
}));

let tempRoot: string;
let store: AgentBoardStore;
let receive!: (message: AgentBoardPanelToHost) => Promise<void>;
let disposePanel!: () => void;
let context: vscode.ExtensionContext;
let subscriptions: Array<{ dispose(): void }>;
let busEnabled: boolean;
let chats: Array<{ id: string; title: string; archived: boolean }>;

function createPanel(
  show?: { background?: boolean },
  askRuntime?: AskAgentRuntime,
): AgentBoardPanel {
  return AgentBoardPanel.createOrShow(
    {
      extensionUri: { fsPath: '/extension', toString: () => '/extension' } as vscode.Uri,
      workspaceRoot: '/repo',
      getConfig: () => ({ agent_bus: { enabled: busEnabled } }) as never,
      getStore: async () => store,
      getFacade: () =>
        ({
          status: () => ({ conversations: chats }),
        }) as unknown as ForgeHostFacade,
      sidebar: {
        deliverChatMessage: vi.fn(async () => ({ kind: 'turn' })),
      } as unknown as SidebarProvider,
      ...(askRuntime ? { askRuntime } : {}),
    },
    context,
    show,
  );
}

/** A runtime with no live session and a headless turn that answers immediately. */
function makeAskRuntime(finalText = 'cli reply from the session'): AskAgentRuntime {
  return {
    openPanel: async () => 'unavailable',
    isLive: async () => false,
    sendLive: async () => ({ status: 'completed' as const, finalText: '' }),
    runHeadless: async () => ({ status: 'completed' as const, finalText }),
    hasLocalTranscript: () => true,
  };
}

const send = async (message: AgentBoardPanelToHost): Promise<void> => await receive(message);

describe('AgentBoardPanel', () => {
  beforeEach(() => {
    mocks.createWebviewPanel.mockClear();
    mocks.panel.reveal.mockClear();
    mocks.panel.viewColumn = 1;
    mocks.activeViewColumn = 1;
    mocks.monitorPlacement = undefined;
    mocks.webview.postMessage.mockClear();
    mocks.webview.onDidReceiveMessage.mockImplementation(
      async (handler: (message: AgentBoardPanelToHost) => Promise<void>) => {
        receive = handler;
      },
    );
    mocks.panel.onDidDispose.mockImplementation((handler: () => void) => {
      disposePanel = handler;
    });
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-panel-'));
    store = new AgentBoardStore({ root: tempRoot, board: '/repo' });
    subscriptions = [];
    context = {
      extensionUri: { fsPath: '/extension' },
      subscriptions,
    } as unknown as vscode.ExtensionContext;
    busEnabled = true;
    chats = [
      { id: 'open-chat', title: 'Open chat', archived: false },
      { id: 'closed-chat', title: 'Closed chat', archived: true },
    ];
  });

  afterEach(() => {
    disposePanel?.();
    for (const subscription of subscriptions) subscription.dispose();
    AgentBoardPanel.current = undefined;
    vi.useRealTimers();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('keeps one panel across createOrShow calls', () => {
    const first = createPanel();
    const second = createPanel();
    expect(second).toBe(first);
    expect(mocks.createWebviewPanel).toHaveBeenCalledTimes(1);
    expect(mocks.panel.reveal).toHaveBeenCalledTimes(1);
  });

  it('creates the board in column 1 when there is no editor group', () => {
    mocks.activeViewColumn = undefined;
    createPanel();
    expect(mocks.createWebviewPanel).toHaveBeenCalledWith(
      'forge.agentBoard',
      'Forge: Agent Board',
      { viewColumn: 1, preserveFocus: false },
      expect.anything(),
    );
  });

  it('opens an agent-started board in the group beside the active one', () => {
    mocks.activeViewColumn = 1;
    mocks.monitorPlacement = undefined;
    createPanel({ background: true });
    expect(mocks.createWebviewPanel).toHaveBeenCalledWith(
      'forge.agentBoard',
      'Forge: Agent Board',
      { viewColumn: 2, preserveFocus: true },
      expect.anything(),
    );
  });

  it('pushes an agent-started board past a Monitor visible in that beside column', () => {
    mocks.activeViewColumn = 1;
    mocks.monitorPlacement = { viewColumn: 2, visible: true };
    createPanel({ background: true });
    expect(mocks.createWebviewPanel).toHaveBeenCalledWith(
      'forge.agentBoard',
      'Forge: Agent Board',
      { viewColumn: 3, preserveFocus: true },
      expect.anything(),
    );
  });

  it('opens an agent-started board in column 3 when the active group is 2', () => {
    mocks.activeViewColumn = 2;
    mocks.monitorPlacement = { viewColumn: 1, visible: true };
    createPanel({ background: true });
    expect(mocks.createWebviewPanel).toHaveBeenCalledWith(
      'forge.agentBoard',
      'Forge: Agent Board',
      { viewColumn: 3, preserveFocus: true },
      expect.anything(),
    );
  });

  it('opens a board by hand past a Monitor visible in the active column', () => {
    mocks.activeViewColumn = 1;
    mocks.monitorPlacement = { viewColumn: 1, visible: true };
    createPanel();
    expect(mocks.createWebviewPanel).toHaveBeenCalledWith(
      'forge.agentBoard',
      'Forge: Agent Board',
      { viewColumn: 2, preserveFocus: false },
      expect.anything(),
    );
  });

  it('opens a board by hand in the active column when the visible Monitor sits elsewhere', () => {
    mocks.activeViewColumn = 2;
    mocks.monitorPlacement = { viewColumn: 1, visible: true };
    createPanel();
    expect(mocks.createWebviewPanel).toHaveBeenCalledWith(
      'forge.agentBoard',
      'Forge: Agent Board',
      { viewColumn: 2, preserveFocus: false },
      expect.anything(),
    );
  });

  it('reveals a new thread past the Monitor when the board sits on it', () => {
    createPanel();
    mocks.panel.viewColumn = 1;
    mocks.monitorPlacement = { viewColumn: 1, visible: true };
    createPanel({ background: true });
    expect(mocks.panel.reveal).toHaveBeenCalledWith(2, true);
  });

  it('reveals a new thread in place when the visible Monitor is in another column', () => {
    createPanel();
    mocks.panel.viewColumn = 2;
    mocks.monitorPlacement = { viewColumn: 1, visible: true };
    createPanel({ background: true });
    expect(mocks.panel.reveal).toHaveBeenCalledWith(undefined, true);
  });

  it('records a new thread and owner post with owner sender kind', async () => {
    createPanel();
    await send({ type: 'start', title: 'Panel task', body: 'Starting note' });
    const threadId = store.readThreads()[0]!.id;
    await send({ type: 'post', threadId, body: 'Follow-up' });
    expect(store.readThread(threadId)?.events.map((event) => event.from.kind)).toEqual([
      'owner',
      'owner',
    ]);
  });

  it('closes a thread, refuses a later post literally, and retains the thread', async () => {
    createPanel();
    await send({ type: 'start', title: 'Closing task', body: 'Open' });
    const threadId = store.readThreads()[0]!.id;
    await send({ type: 'close', threadId });
    expect(store.readThread(threadId)?.events.at(-1)?.kind).toBe('close');
    expect(store.readThread(threadId)?.state).toBe('closed');
    await send({ type: 'post', threadId, body: 'This is refused' });
    expect(mocks.webview.postMessage).toHaveBeenLastCalledWith({
      type: 'error',
      message: `thread ${threadId} is closed; start a new one`,
    });
    expect(store.readThreads().some((thread) => thread.id === threadId)).toBe(true);
  });

  it('drops a malformed message with one warning line and nothing posted back', async () => {
    createPanel();
    mocks.webview.postMessage.mockClear();
    const warning = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);

    await receive({ type: 'post', threadId: 'th-1', body: 7 } as unknown as AgentBoardPanelToHost);

    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0]?.[0]).toBe(
      '[webview] board dropped a malformed message (type post): body Invalid input: expected string, received number',
    );
    expect(mocks.webview.postMessage).not.toHaveBeenCalled();
    warning.mockRestore();
  });

  it('clears polling on panel close and extension deactivation', () => {
    vi.useFakeTimers();
    createPanel();
    expect(vi.getTimerCount()).toBe(1);
    disposePanel();
    expect(vi.getTimerCount()).toBe(0);

    AgentBoardPanel.current = undefined;
    createPanel();
    expect(vi.getTimerCount()).toBe(1);
    subscriptions.forEach((subscription) => subscription.dispose());
    expect(vi.getTimerCount()).toBe(0);
  });

  it('offers clean to options: open chats first, then the thread CLI sessions', async () => {
    await store.append({
      threadId: 'picker-thread',
      kind: 'start',
      title: 'Picker',
      body: 'Start',
      from: { kind: 'owner', id: 'owner', name: 'owner' },
    });
    await store.append({
      threadId: 'picker-thread',
      kind: 'post',
      body: 'Agent reply',
      from: { kind: 'cli_agent', id: 'codex:session', name: 'codex' },
    });
    createPanel();
    await send({ type: 'ready' });
    const state = mocks.webview.postMessage.mock.lastCall?.[0] as {
      type: string;
      toOptions: Record<string, AgentBoardToOption[]>;
      chatTitles?: Record<string, string>;
    };
    const options = state.toOptions['picker-thread'];
    expect(options).toEqual([
      {
        id: 'open-chat',
        label: 'Open chat',
        colour: 'forge',
        group: 'chat',
        wakeable: true,
        detail: 'open-chat',
      },
      {
        id: 'codex:session',
        label: 'Codex',
        colour: 'codex',
        group: 'cli',
        wakeable: false,
        detail: 'codex:session',
      },
    ]);
    expect(state.chatTitles).toEqual({ 'open-chat': 'Open chat', 'closed-chat': 'Closed chat' });
    expect(options.some(({ id }) => id === 'closed-chat' || id === 'owner')).toBe(false);
    expect(options.every(({ label }) => !label.includes('('))).toBe(true);
  });

  it('marks thread CLI options wakeable only when an askRuntime is wired', async () => {
    await store.append({
      threadId: 'wake-thread',
      kind: 'start',
      title: 'Wake',
      body: 'Start',
      from: { kind: 'owner', id: 'owner', name: 'owner' },
    });
    await store.append({
      threadId: 'wake-thread',
      kind: 'post',
      body: 'Agent reply',
      from: { kind: 'cli_agent', id: 'claude:session', name: 'claude' },
    });
    createPanel(undefined, makeAskRuntime());
    await send({ type: 'ready' });
    const state = mocks.webview.postMessage.mock.lastCall?.[0] as {
      toOptions: Record<string, AgentBoardToOption[]>;
    };
    expect(state.toOptions['wake-thread'].find(({ id }) => id === 'claude:session')?.wakeable).toBe(
      true,
    );
  });

  it('numbers two sessions of one CLI agent apart in the to options', async () => {
    await store.append({
      threadId: 'twins',
      kind: 'start',
      title: 'Twins',
      body: 'Start',
      from: { kind: 'owner', id: 'owner', name: 'owner' },
    });
    await store.append({
      threadId: 'twins',
      kind: 'post',
      body: 'one',
      from: { kind: 'cli_agent', id: 'antigravity:aaa', name: 'antigravity' },
    });
    await store.append({
      threadId: 'twins',
      kind: 'post',
      body: 'two',
      from: { kind: 'cli_agent', id: 'antigravity:bbb', name: 'Antigravity' },
    });
    createPanel();
    await send({ type: 'ready' });
    const state = mocks.webview.postMessage.mock.lastCall?.[0] as {
      toOptions: Record<string, AgentBoardToOption[]>;
    };
    expect(state.toOptions['twins'].map((option) => option.label)).toEqual([
      'Open chat',
      'Antigravity #1',
      'Antigravity #2',
    ]);
  });

  it('wakes a CLI target through askRuntime and appends its background reply', async () => {
    createPanel(undefined, makeAskRuntime());
    await send({ type: 'start', title: 'CLI thread', body: 'Start' });
    const threadId = store.readThreads()[0]!.id;
    mocks.webview.postMessage.mockClear();
    await send({ type: 'post', threadId, body: 'Please look', to: 'antigravity:sess-9' });
    expect(mocks.webview.postMessage).toHaveBeenCalledWith({
      type: 'notice',
      message: 'waking antigravity in background…',
    });
    await vi.waitFor(() => {
      const events = store.readThread(threadId)?.events ?? [];
      expect(events.at(-1)).toMatchObject({
        kind: 'post',
        from: { kind: 'cli_agent', id: 'antigravity:sess-9', name: 'antigravity' },
        to: 'owner',
        body: 'cli reply from the session',
      });
    });
  });

  it('keeps the not-pushed notice for a CLI target when no askRuntime is wired', async () => {
    createPanel();
    await send({ type: 'start', title: 'No runtime', body: 'Start' });
    const threadId = store.readThreads()[0]!.id;
    mocks.webview.postMessage.mockClear();
    await send({ type: 'post', threadId, body: 'x', to: 'codex:sess' });
    expect(mocks.webview.postMessage).toHaveBeenCalledWith({
      type: 'notice',
      message: 'codex is not pushed; it sees this with forge.sh board wait',
    });
  });

  it('pushes changed bus and local chat state and reports the wake result', async () => {
    createPanel();
    await send({ type: 'start', title: 'Wake thread', body: 'Start' });
    const threadId = store.readThreads()[0]!.id;
    await send({ type: 'ready' });
    mocks.webview.postMessage.mockClear();
    chats = [...chats, { id: 'new-chat', title: 'New chat', archived: false }];
    busEnabled = false;
    AgentBoardPanel.current!.refresh();
    // The refresh posts its state asynchronously: wait for that post, not for
    // a tick of the clock.
    await vi.waitFor(() =>
      expect(mocks.webview.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: 'state', busEnabled: false }),
      ),
    );
    busEnabled = true;
    await send({ type: 'post', threadId, body: 'Wake', to: 'closed-chat' });
    expect(mocks.webview.postMessage).toHaveBeenCalledWith({
      type: 'notice',
      message: 'chat closed-chat is closed; not woken',
    });
  });

  it('shows a successful wake as a notice', async () => {
    createPanel();
    await send({ type: 'start', title: 'Notice thread', body: 'Start' });
    const threadId = store.readThreads()[0]!.id;
    mocks.webview.postMessage.mockClear();
    await send({ type: 'post', threadId, body: 'Wake', to: 'open-chat' });
    expect(mocks.webview.postMessage).toHaveBeenCalledWith({ type: 'notice', message: 'woken' });
    expect(mocks.webview.postMessage).not.toHaveBeenCalledWith({ type: 'error', message: 'woken' });
  });

  it('refuses writes with the exact read-only text while the bus is off', async () => {
    busEnabled = false;
    createPanel();
    await send({ type: 'start', title: 'No write', body: 'Read only' });
    expect(mocks.webview.postMessage).toHaveBeenLastCalledWith({
      type: 'error',
      message: AGENT_BOARD_READ_ONLY_MESSAGE,
    });
  });

  it('keeps the post and reports a rejecting wakeCli as not woken', async () => {
    const result = await postToAgentBoard(
      store,
      {
        title: 'Wake failure',
        body: 'Hello',
        to: 'claude:sess-1',
        from: { kind: 'owner', id: 'owner', name: 'owner' },
      },
      {
        wakeCli: async () => {
          throw new Error('cli unavailable');
        },
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.wake).toContain('not woken (cli unavailable)');
    expect(store.readThread(result.threadId)?.events).toHaveLength(1);
  });

  it('keeps the post and reports a synchronously throwing wakeCli as not woken', async () => {
    const result = await postToAgentBoard(
      store,
      {
        title: 'Sync wake failure',
        body: 'Hello again',
        to: 'codex:sess-2',
        from: { kind: 'owner', id: 'owner', name: 'owner' },
      },
      {
        wakeCli: () => {
          throw new Error('sync cli failure');
        },
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.wake).toContain('not woken (sync cli failure)');
  });
});

describe('boardColumn', () => {
  it('moves the board one column right when a visible Monitor sits in the intended column', () => {
    expect(boardColumn(1, { viewColumn: 1, visible: true })).toBe(2);
  });

  it('keeps the intended column when the Monitor there is hidden', () => {
    expect(boardColumn(1, { viewColumn: 1, visible: false })).toBe(1);
  });

  it('keeps the intended column when the visible Monitor sits in another column', () => {
    expect(boardColumn(2, { viewColumn: 1, visible: true })).toBe(2);
  });

  it('keeps the intended column when no Monitor is open', () => {
    expect(boardColumn(1, undefined)).toBe(1);
  });

  it('keeps the intended column when the Monitor panel has no column yet', () => {
    expect(boardColumn(1, { viewColumn: undefined, visible: true })).toBe(1);
  });
});
