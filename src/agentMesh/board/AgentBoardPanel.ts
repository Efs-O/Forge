import * as vscode from 'vscode';
import { busPaths } from '../bus/agentBus';
import { closeAgentBoardThread, deliverGuardedBoardWake, postToAgentBoard } from './agentBoardPost';
import { AgentBoardStore, agentBoardKey, type AgentBoardEvent } from './agentBoardStore';
import { buildAgentBoardHtml } from './agentBoardPanelHtml';
import type { AgentBoardHostToPanel, AgentBoardPanelToHost } from './AgentBoardPanelMessages';
import type { ForgeConfig } from '../../config/types';
import type { ForgeHostFacade } from '../../sidebar/ForgeHostFacade';
import type { SidebarProvider } from '../../sidebar/SidebarProvider';

export const AGENT_BOARD_READ_ONLY_MESSAGE =
  'The agent bus is off (agent_bus.enabled), so the board is read-only.';

export interface AgentBoardPanelOptions {
  extensionUri: vscode.Uri;
  workspaceRoot: string | undefined;
  getConfig: () => ForgeConfig;
  getFacade: () => ForgeHostFacade;
  sidebar: SidebarProvider;
  getStore?: () => Promise<AgentBoardStore>;
}

/** The board of the repository holding `workspaceRoot` (worktrees share one). */
export function agentBoardStoreFor(
  workspaceRoot: string | undefined,
): Promise<AgentBoardStore> | undefined {
  if (!workspaceRoot) return undefined;
  return agentBoardKey(workspaceRoot).then(
    (board) => new AgentBoardStore({ root: busPaths().root, board }),
  );
}

const owner: AgentBoardEvent['from'] = { kind: 'owner', id: 'owner', name: 'owner' };

export class AgentBoardPanel {
  static current: AgentBoardPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private readonly store: Promise<AgentBoardStore> | undefined;
  private readonly timer: ReturnType<typeof setInterval>;
  private stopped = false;
  private previousStateKey: string | undefined;

  private constructor(
    private readonly options: AgentBoardPanelOptions,
    context: vscode.ExtensionContext,
    background: boolean,
  ) {
    this.store = options.getStore?.() ?? agentBoardStoreFor(options.workspaceRoot);
    this.panel = vscode.window.createWebviewPanel(
      'forge.agentBoard',
      'Forge: Agent Board',
      // Opened because an agent started a thread: beside the editor, keyboard
      // left where the owner was typing. Opened by hand: the active column.
      background
        ? { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }
        : vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(options.extensionUri, 'dist', 'webview')],
      },
    );
    this.panel.webview.html = buildAgentBoardHtml(options.extensionUri, this.panel.webview);
    this.panel.webview.onDidReceiveMessage((raw: unknown) =>
      this.handleMessage(raw as AgentBoardPanelToHost),
    );
    this.panel.onDidDispose(() => {
      this.stopPolling();
      if (AgentBoardPanel.current === this) AgentBoardPanel.current = undefined;
    });
    this.timer = setInterval(() => void this.pushState(), 1_000);
    context.subscriptions.push({ dispose: () => this.stopPolling() });
  }

  static createOrShow(
    options: AgentBoardPanelOptions,
    context: vscode.ExtensionContext,
    show?: { background?: boolean },
  ): AgentBoardPanel {
    const background = show?.background === true;
    if (AgentBoardPanel.current) {
      // A new thread brings the panel to the front of its own column, without focus.
      AgentBoardPanel.current.panel.reveal(undefined, background);
      return AgentBoardPanel.current;
    }
    const panel = new AgentBoardPanel(options, context, background);
    AgentBoardPanel.current = panel;
    return panel;
  }

  refresh(): void {
    void this.pushState();
  }

  private stopPolling(): void {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
  }

  private post(message: AgentBoardHostToPanel): void {
    void this.panel.webview.postMessage(message);
  }

  private async pushState(): Promise<void> {
    try {
      const busEnabled = this.options.getConfig().agent_bus?.enabled === true;
      if (this.stopped) return;
      if (!this.options.workspaceRoot || !this.store) {
        this.post({
          type: 'state',
          threads: [],
          chats: [],
          toOptions: {},
          workspaceAvailable: false,
          busEnabled,
        });
        return;
      }
      const store = await this.store;
      if (this.stopped) return;
      const events = store.readEvents();
      const chats = this.options
        .getFacade()
        .status()
        .conversations.filter((chat) => !chat.archived)
        .map(({ id, title }) => ({ id, title }));
      if (this.stopped) return;
      const stateKey = `${busEnabled}|${events.length}:${events.at(-1)?.seq ?? 0}:${events.at(-1)?.eventId ?? ''}|${chats.map(({ id, title }) => `${id}:${title}`).join('|')}`;
      if (stateKey === this.previousStateKey) return;
      this.previousStateKey = stateKey;
      const threads = store.readThreads();
      const toOptions = Object.fromEntries(
        threads.map((thread) => {
          const participants = new Map<string, { id: string; label: string }>();
          for (const event of thread.events) {
            if (event.from.kind === 'cli_agent')
              participants.set(event.from.id, {
                id: event.from.id,
                label: `${event.from.name} (${event.from.id})`,
              });
          }
          for (const chat of chats)
            participants.set(chat.id, { id: chat.id, label: `${chat.title} (${chat.id})` });
          return [thread.id, [...participants.values()]];
        }),
      );
      this.post({
        type: 'state',
        threads,
        chats,
        toOptions,
        workspaceAvailable: true,
        busEnabled,
        ...(busEnabled ? {} : { readOnlyMessage: AGENT_BOARD_READ_ONLY_MESSAGE }),
      });
    } catch (error) {
      if (this.stopped) return;
      this.post({ type: 'error', message: (error as Error).message });
    }
  }

  private async handleMessage(message: AgentBoardPanelToHost): Promise<void> {
    if (message.type === 'ready') {
      this.previousStateKey = undefined;
      await this.pushState();
      return;
    }
    if (this.options.getConfig().agent_bus?.enabled !== true) {
      this.post({ type: 'error', message: AGENT_BOARD_READ_ONLY_MESSAGE });
      return;
    }
    if (!this.store) {
      this.post({ type: 'error', message: 'Open a workspace folder to use the agent board.' });
      return;
    }
    try {
      const store = await this.store;
      if (message.type === 'start') {
        const result = await postToAgentBoard(store, {
          title: message.title,
          body: message.body,
          from: owner,
        });
        if (!result.ok) this.post({ type: 'error', message: result.error });
      } else if (message.type === 'post') {
        const result = await postToAgentBoard(
          store,
          {
            thread: message.threadId,
            body: message.body,
            from: owner,
            ...(message.to ? { to: message.to } : {}),
          },
          {
            wake: async (target, text) =>
              deliverGuardedBoardWake(target, text, {
                isClosed: (id) =>
                  this.options
                    .getFacade()
                    .status()
                    .conversations.some((chat) => chat.id === id && chat.archived),
                isHeld: (id) =>
                  this.options
                    .getFacade()
                    .status()
                    .conversations.some((chat) => chat.id === id && !chat.archived),
                deliver: async (id, wakeText) => {
                  const delivery = await this.options.sidebar.deliverChatMessage(wakeText, id);
                  if (delivery.kind === 'refused') throw new Error(delivery.error);
                },
              }),
          },
        );
        if (!result.ok) this.post({ type: 'error', message: result.error });
        else if (result.wake.trim()) this.post({ type: 'notice', message: result.wake.trim() });
      } else if (message.type === 'close') {
        const result = await closeAgentBoardThread(store, message.threadId, owner);
        if (!result.ok) this.post({ type: 'error', message: result.error });
      }
      await this.pushState();
    } catch (error) {
      this.post({ type: 'error', message: (error as Error).message });
    }
  }
}
