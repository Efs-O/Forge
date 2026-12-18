import * as vscode from 'vscode';
import { errorMessage } from '../../util/describeError';
import { busPaths } from '../bus/agentBus';
import { MonitorPanel } from '../../monitor/MonitorPanel';
import { closeAgentBoardThread, deliverGuardedBoardWake, postToAgentBoard } from './agentBoardPost';
import {
  AgentBoardStore,
  agentBoardKey,
  type AgentBoardEvent,
  type AgentBoardThread,
} from './agentBoardStore';
import { buildAgentBoardHtml } from './agentBoardPanelHtml';
import type {
  AgentBoardChatOption,
  AgentBoardHostToPanel,
  AgentBoardPanelToHost,
  AgentBoardToOption,
} from './AgentBoardPanelMessages';
import { agentBoardPanelToHostSchema } from './agentBoardPanelMessagesSchema';
import { buildThreadParticipants, cleanDisplayTitle } from './agentBoardLabels';
import { createBoardCliWaker, findRecordedSessionInFacade } from './agentBoardCliWake';
import { listSessions, type ConversationSessionHost } from '../links/chatAgentSessions';
import type { AskAgentRuntime } from '../links/liveSessionDelivery';
import { parseWebviewMessage } from '../../util/webviewMessageBoundary';
import type { ForgeConfig } from '../../config/types';
import type { HostActivity } from '../../sidebar/hostFacadeRoles';
import type { SidebarProvider } from '../../sidebar/SidebarProvider';
import { logDetachedRejection } from '../../util/detachedPromise';

export const AGENT_BOARD_READ_ONLY_MESSAGE =
  'The agent bus is off (agent_bus.enabled), so the board is read-only.';

export interface AgentBoardPanelOptions {
  extensionUri: vscode.Uri;
  workspaceRoot: string | undefined;
  getConfig: () => ForgeConfig;
  getFacade: () => HostActivity & {
    getConversation?: (conversationId: string) => ConversationSessionHost | undefined;
  };
  sidebar: SidebarProvider;
  getStore?: () => Promise<AgentBoardStore>;
  /** Lets a post addressed to a CLI agent session wake it (`ask_agent` transport);
   *  absent keeps the CLI `not pushed` notice and marks CLI options wait-only. */
  askRuntime?: AskAgentRuntime;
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

/** The column for the board: `intended`, or the next one when a visible Monitor sits there. */
export function boardColumn(
  intended: number,
  monitor: { viewColumn?: number | undefined; visible: boolean } | undefined,
): number {
  return monitor?.visible && monitor.viewColumn === intended ? intended + 1 : intended;
}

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
    // An explicit column, not `ViewColumn.Beside`: `Beside` is relative to the
    // active editor group, so it can name the Monitor's group and cover it —
    // and a covered Monitor stops polling and drops its context. Opened because
    // an agent started a thread: the group beside the active one, keyboard left
    // where the owner was typing. Opened by hand: the active column. Either
    // way, one step right when a visible Monitor sits in that column.
    const active = vscode.window.tabGroups.activeTabGroup.viewColumn ?? 1;
    const intended = background ? active + 1 : active;
    this.panel = vscode.window.createWebviewPanel(
      'forge.agentBoard',
      'Forge: Agent Board',
      { viewColumn: boardColumn(intended, MonitorPanel.placement()), preserveFocus: background },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(options.extensionUri, 'dist', 'webview')],
      },
    );
    this.panel.webview.html = buildAgentBoardHtml(options.extensionUri, this.panel.webview);
    this.panel.webview.onDidReceiveMessage((raw: unknown) => {
      const message = parseWebviewMessage('board', raw, agentBoardPanelToHostSchema);
      if (message === undefined) return;
      return this.handleMessage(message);
    });
    this.panel.onDidDispose(() => {
      this.stopPolling();
      if (AgentBoardPanel.current === this) AgentBoardPanel.current = undefined;
    });
    this.timer = setInterval(
      () => logDetachedRejection(this.pushState(), 'agentMesh: refresh the board panel'),
      1_000,
    );
    context.subscriptions.push({ dispose: () => this.stopPolling() });
  }

  static createOrShow(
    options: AgentBoardPanelOptions,
    context: vscode.ExtensionContext,
    show?: { background?: boolean },
  ): AgentBoardPanel {
    const background = show?.background === true;
    if (AgentBoardPanel.current) {
      // A new thread brings the panel to the front of its own column, without
      // focus — unless a visible Monitor sits in it, in which case the board
      // moves one column right rather than covering the Monitor. A board the
      // owner dragged onto the Monitor's group is only moved by a new thread.
      const monitor = MonitorPanel.placement();
      const col = AgentBoardPanel.current.panel.viewColumn;
      if (monitor?.visible && col !== undefined && col === monitor.viewColumn) {
        AgentBoardPanel.current.panel.reveal(boardColumn(col, monitor), background);
      } else {
        AgentBoardPanel.current.panel.reveal(undefined, background);
      }
      return AgentBoardPanel.current;
    }
    const panel = new AgentBoardPanel(options, context, background);
    AgentBoardPanel.current = panel;
    return panel;
  }

  refresh(): void {
    logDetachedRejection(this.pushState(), 'agentMesh: refresh the board panel');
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
          chatTitles: {},
          workspaceAvailable: false,
          busEnabled,
        });
        return;
      }
      const store = await this.store;
      if (this.stopped) return;
      const events = store.readEvents();
      // Every known chat, open and archived: `chats` feeds the picker, `chatTitles`
      // lets the webview name a recipient that no longer has an open tab.
      const facade = this.options.getFacade();
      const conversations = facade.status().conversations;
      const chats = conversations
        .filter((chat) => !chat.archived)
        .map(({ id, title }) => ({ id, title }));
      const chatTitles = Object.fromEntries(conversations.map((chat) => [chat.id, chat.title]));
      const chatCliSessions = this.collectChatCliSessions(facade, chats);
      if (this.stopped) return;
      const cliKey = chatCliSessions.map((entry) => `${entry.id}:${entry.label}`).join('|');
      const stateKey = `${busEnabled}|${events.length}:${events.at(-1)?.seq ?? 0}:${events.at(-1)?.eventId ?? ''}|${conversations.map(({ id, title }) => `${id}:${title}`).join('|')}|${cliKey}`;
      if (stateKey === this.previousStateKey) return;
      this.previousStateKey = stateKey;
      const threads = store.readThreads();
      const toOptions = Object.fromEntries(
        threads.map((thread) => [thread.id, this.toOptionsFor(thread, chats, chatCliSessions)]),
      );
      this.post({
        type: 'state',
        threads,
        chats,
        toOptions,
        chatTitles,
        workspaceAvailable: true,
        busEnabled,
        ...(busEnabled ? {} : { readOnlyMessage: AGENT_BOARD_READ_ONLY_MESSAGE }),
      });
    } catch (error) {
      if (this.stopped) return;
      this.post({ type: 'error', message: errorMessage(error) });
    }
  }

  /** CLI sessions linked or recorded by this window's open chats, deduplicated by `agent:sessionId`. */
  private collectChatCliSessions(
    facade: ReturnType<AgentBoardPanelOptions['getFacade']>,
    chats: readonly AgentBoardChatOption[],
  ): AgentBoardToOption[] {
    if (!facade.getConversation) return [];
    const seen = new Set<string>();
    const options: AgentBoardToOption[] = [];
    const pushSession = (agent: string, sessionId: string, title: string): void => {
      const id = `${agent}:${sessionId}`;
      if (seen.has(id)) return;
      seen.add(id);
      options.push({
        id,
        label: `${agent} · ${cleanDisplayTitle(title)}`,
        colour: agent,
        group: 'cli',
        wakeable: Boolean(this.options.askRuntime),
        detail: id,
      });
    };
    for (const chat of chats) {
      const conversation = facade.getConversation(chat.id);
      if (!conversation) continue;
      for (const session of listSessions(conversation)) {
        pushSession(session.agent, session.sessionId, session.title);
      }
      for (const link of Object.values(conversation.agentLinks ?? {})) {
        if (!link) continue;
        const linkTitle =
          'title' in link && typeof link.title === 'string' ? link.title : link.sessionId;
        pushSession(link.kind, link.sessionId, linkTitle);
      }
    }
    return options;
  }

  /** One thread's `To` picker options: this window's open Forge chats first,
   *  then the CLI sessions that posted in the thread, then open chats' linked/recorded CLI sessions. */
  private toOptionsFor(
    thread: AgentBoardThread,
    chats: AgentBoardChatOption[],
    chatCliSessions: readonly AgentBoardToOption[],
  ): AgentBoardToOption[] {
    const options: AgentBoardToOption[] = [];
    for (const chat of chats)
      options.push({
        id: chat.id,
        label: cleanDisplayTitle(chat.title),
        colour: 'forge',
        group: 'chat',
        wakeable: true,
        detail: chat.id,
      });
    const cliSenders = new Set(
      thread.events
        .filter((event) => event.from.kind === 'cli_agent')
        .map((event) => event.from.id),
    );
    const seenCli = new Set<string>();
    for (const person of buildThreadParticipants(thread.events)) {
      if (!cliSenders.has(person.key)) continue;
      seenCli.add(person.key);
      options.push({
        id: person.key,
        label: person.label,
        colour: person.colour,
        group: 'cli',
        wakeable: Boolean(this.options.askRuntime),
        detail: person.key,
      });
    }
    for (const session of chatCliSessions) {
      if (seenCli.has(session.id)) continue;
      seenCli.add(session.id);
      options.push(session);
    }
    return options;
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
        const askRuntime = this.options.askRuntime;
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
            ...(askRuntime
              ? {
                  wakeCli: createBoardCliWaker({
                    runtime: askRuntime,
                    getConfig: this.options.getConfig,
                    getWorkspaceRoot: () => this.options.workspaceRoot,
                    findRecordedSession: (agent, sessionId) =>
                      findRecordedSessionInFacade(this.options.getFacade(), agent, sessionId),
                  })({
                    store,
                    onNotice: (notice) => this.post({ type: 'notice', message: notice }),
                  }),
                }
              : {}),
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
      this.post({ type: 'error', message: errorMessage(error) });
    }
  }
}
