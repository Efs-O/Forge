import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import {
  AgentBoardPanel,
  AGENT_BOARD_READ_ONLY_MESSAGE,
} from '../../src/agentMesh/board/AgentBoardPanel';
import { AgentBoardStore } from '../../src/agentMesh/board/agentBoardStore';
import type { AgentBoardPanelToHost } from '../../src/agentMesh/board/AgentBoardPanelMessages';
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
  };
  return { webview, panel, createWebviewPanel: vi.fn(() => panel) };
});

vi.mock('vscode', () => ({
  window: { createWebviewPanel: mocks.createWebviewPanel },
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

let tempRoot: string;
let store: AgentBoardStore;
let receive!: (message: AgentBoardPanelToHost) => Promise<void>;
let disposePanel!: () => void;
let context: vscode.ExtensionContext;
let subscriptions: Array<{ dispose(): void }>;
let busEnabled: boolean;
let chats: Array<{ id: string; title: string; archived: boolean }>;

function createPanel(): AgentBoardPanel {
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
    },
    context,
  );
}

const send = async (message: AgentBoardPanelToHost): Promise<void> => await receive(message);

describe('AgentBoardPanel', () => {
  beforeEach(() => {
    mocks.createWebviewPanel.mockClear();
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

  it('offers thread participants and this window’s open chats in the to picker', async () => {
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
      toOptions: Record<string, Array<{ id: string; label: string }>>;
    };
    const options = state.toOptions['picker-thread'];
    expect(options).toEqual([
      { id: 'codex:session', label: 'codex (codex:session)' },
      { id: 'open-chat', label: 'Open chat (open-chat)' },
    ]);
    expect(options.some(({ id }) => id === 'closed-chat' || id === 'agent-id')).toBe(false);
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
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.webview.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'state', busEnabled: false }),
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
});
