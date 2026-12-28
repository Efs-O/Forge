/** Build the action bundle consumed by `routeWebviewMessage`.
 * Entries are thunks so each message reads current provider subsystems.
 */
import type { AgentLoop } from './AgentLoop';
import type { ChatAttachmentStore } from './ChatAttachmentStore';
import type { ConversationTabs } from './conversation/ConversationTabs';
import type { IBackendPool } from '../backend/BackendPool';
import type { SlashCommandHandler } from './SlashCommandHandler';
import type { SidebarPromptRouter } from './backgroundExitNotice';
import type { UserQuestionService } from './UserQuestionService';
import type { HostActivity, HostConversations, HostSending } from './hostFacadeRoles';
import type { HostToWebview, LoadOlderRowsMsg } from './messageBridge';
import { storeHistoryPanelSize } from './historyPanelSizeStore';
import type { WebviewQueueState } from './evictionGate';
import type { JobsPanelBridge } from './jobPanelUpdates';
import type { SessionContentSearch } from './conversation/sessionContentSearch';
import type * as vscode from 'vscode';
import { createWebviewSendAction } from './turnMirrorWiring';
import { openAttachment } from './attachmentAccess';
import { logWebviewDiagnostic } from './webviewDiagnostics';
import { postActivityViewSetting } from './activityViewSetting';
import type { WebviewActions } from './webviewMessageRouter';
import type { SidebarVoiceService } from './voice/SidebarVoiceService';
import { runInWorkFolder } from '../util/workFolderScope';
import { logDetachedRejection } from '../util/detachedPromise';
import { getBrowserSessionManager } from '../tools/browser/BrowserSessionManager';

/** Everything the webview actions close over — the provider's internals, by reference. */
export interface ProviderWebviewCapabilities {
  post: (msg: HostToWebview) => void;
  postModels: () => void;
  postSessionSync: () => void;
  postTokenBudget: () => void;
  postWorkspaceInfo: () => void;
  /** The sidebar's current view: attachment URIs and previews need it. */
  getView: () => vscode.WebviewView | undefined;
  /** Read live, not captured: the sidebar session is reassigned as chats open and close. */
  activeConversationId: () => string;
  pool: IBackendPool;
  tabs: ConversationTabs;
  agentLoop: AgentLoop;
  questions: UserQuestionService;
  slashHandler: SlashCommandHandler;
  promptRouter: SidebarPromptRouter;
  /**
   * The dictation service, as a thunk: the provider builds it once and the
   * voice messages arrive long after. Absent in a test provider built without
   * one, which then simply does not record.
   */
  voice?: (() => SidebarVoiceService | undefined) | undefined;
  /** Cancels a chat's pending `ask_agent` before its close disposes the checkpoint stack it commits into. */
  cancelAgentAsk: (conversationId: string) => void;
  webviewQueue: WebviewQueueState;
  attachmentStore?: ChatAttachmentStore;
  hostFacade: () => HostConversations & HostSending & HostActivity;
  getRemoteStatus: () => { transports: string[]; paired: boolean };
  /** The Jobs panel bridge, or undefined when this window has no job store. */
  jobsBridge: () => JobsPanelBridge | undefined;
  /**
   * The sessions panel's content-search bridge. A thunk like everything else
   * here, because the provider builds it once and the webview messages arrive
   * long after: a window whose provider was built without one (a test) must not
   * make the search message throw.
   */
  sessionSearch?: () => SessionContentSearch | undefined;
  /**
   * The machine-wide store the history panel's saved size lives in. Read as a
   * thunk like everything else here: activation hands `context.globalState` over
   * once, but a window whose provider was built without one (a test, or a
   * headless activation) must not make the resize message throw.
   */
  globalState: () => vscode.Memento | undefined;
  /** Provider-level actions that are not a subsystem call. */
  undo: () => Promise<string[]>;
  keep: () => Promise<void>;
  reviewCheckpoint: () => Promise<void>;
  newConversation: () => void;
  /** The webview has an empty chat on screen (`forgeOpening.ts`). */
  openingReady: () => void;
  loadOlderRows: (msg: LoadOlderRowsMsg) => void;
}

/** The webview's whole action set, built from the provider's capabilities. */
// Without a store the section cannot fill itself; say so rather than leave the
// webview waiting for a snapshot that will never come.
const openJobsPanel = (caps: ProviderWebviewCapabilities, panelId: number): void => {
  const bridge = caps.jobsBridge();
  if (!bridge) {
    caps.post({ type: 'error', message: 'Forge: this window has no job store to list.' });
    return;
  }
  bridge.openPanel(panelId);
};

// Dictation hand-offs; a provider built without a service does not record.
const createVoiceActions = (caps: ProviderWebviewCapabilities) => ({
  voiceStart: (conversationId: string): void => {
    const service = caps.voice?.();
    if (service)
      logDetachedRejection(service.voiceStart(conversationId), 'sidebar: dictation start');
  },
  voiceStop: (conversationId: string): void => {
    const service = caps.voice?.();
    if (service) logDetachedRejection(service.voiceStop(conversationId), 'sidebar: dictation stop');
  },
});

export function createProviderWebviewActions(caps: ProviderWebviewCapabilities): WebviewActions {
  const activeId = (): string => caps.activeConversationId();
  return {
    post: caps.post,
    postModels: caps.postModels,
    postSessionSync: caps.postSessionSync,
    postActivityView: () => postActivityViewSetting(caps.post),
    postTokenBudget: caps.postTokenBudget,
    postWorkspaceInfo: caps.postWorkspaceInfo,
    isBackendReady: () => caps.pool.isAnyReady(),
    // Clanker state of every reachable chat; a reloaded webview has no flags and
    // a restored tab needs the flag its record carries, so both read the queue.
    getClankerStates: () =>
      caps
        .hostFacade()
        .status()
        .conversations.map((conversation) => ({
          conversationId: conversation.id,
          enabled: caps.agentLoop.getClankerMode(conversation.id),
        })),
    getRemoteStatus: caps.getRemoteStatus,
    pendingQuestions: () => caps.questions.pendingQuestions(),
    pendingApproval: () => caps.agentLoop.pendingApproval(),
    send: createWebviewSendAction(
      (event) => caps.hostFacade().emitHostActivity?.(event),
      activeId,
      caps.promptRouter.route.bind(caps.promptRouter),
    ),
    cancelTell: (conversationId, tellId) => caps.promptRouter.cancelTell(conversationId, tellId),
    sendQueuedNow: (conversationId, tellId) =>
      caps.promptRouter.sendQueuedNow(conversationId, tellId),
    // The facade's cancel: it also aborts this chat's pending ask_agent exchanges.
    cancel: () =>
      logDetachedRejection(caps.hostFacade().cancel(activeId()), 'sidebar: cancel the active turn'),
    // Dictation hand-offs live in createVoiceActions above.
    ...createVoiceActions(caps),
    answerQuestion: (id, answer) => caps.questions.answerStructured(id, answer),
    skipQuestion: (id) => caps.questions.skip(id),
    switchModel: (name) => caps.tabs.pinModel(name),
    undo: caps.undo,
    keep: caps.keep,
    reviewCheckpoint: caps.reviewCheckpoint,
    newConversation: caps.newConversation,
    switchConversation: (id) => caps.tabs.switch(id),
    closeConversation: (id) => {
      // Before the close disposes the checkpoint stack the ask commits into.
      caps.cancelAgentAsk(id);
      logDetachedRejection(caps.tabs.close(id), 'sidebar: close a chat tab');
    },
    restoreConversation: (id) => caps.tabs.restore(id),
    deleteConversation: (id) =>
      logDetachedRejection(caps.tabs.deleteConversation(id), 'sidebar: delete a conversation'),
    renameConversation: (id, title) => caps.tabs.rename(id, title),
    resetApprovals: (conversationId) =>
      logDetachedRejection(
        caps.slashHandler.resetApprovals(conversationId),
        'sidebar: reset approvals',
      ),
    runSlashCommand: (id, agent) =>
      logDetachedRejection(caps.slashHandler.handle(id, agent), 'sidebar: run a slash command'),
    openFile: (path, line, beside) =>
      runInWorkFolder(caps.hostFacade().getConversation(activeId())?.workFolder, () =>
        caps.agentLoop.openFile(path, { line, beside }),
      ),
    openAttachment: (relativePath) =>
      openAttachment({ store: caps.attachmentStore, view: caps.getView }, relativePath),
    resolveConfirmation: (id, decision, source) => {
      // Answer a card only while its chat is on screen; an off-screen decision is not the owner's response to that chat.
      const shown = caps.agentLoop.pendingApproval();
      if (shown?.id === id && shown.conversationId && activeId() !== shown.conversationId) return;
      caps.agentLoop.resolveConfirmation(id, decision, source);
    },
    recordWebviewDiagnostic: (message) => logWebviewDiagnostic(message),
    queuedConversationIds: (ids) => {
      caps.webviewQueue.report(ids);
      caps.tabs.refreshRetention();
    },
    draftBearingConversationIds: (ids) => {
      caps.webviewQueue.reportDrafts(ids);
      caps.tabs.refreshRetention();
    },
    setConversationKeepOpen: (id, keepOpen) => {
      logDetachedRejection(caps.tabs.setKeepOpen(id, keepOpen), 'sidebar: set keep-open on a tab');
    },
    jobsPanelOpened: (panelId) => openJobsPanel(caps, panelId),
    jobsPanelClosed: (panelId) => caps.jobsBridge()?.closePanel(panelId),
    openJob: (panelId, id) =>
      logDetachedRejection(
        caps.jobsBridge()?.clickJob(panelId, id),
        'sidebar: click a job in the panel',
      ),
    // The bridge validates the request itself: a bad generation, tab or needle
    // is refused there and answered to the panel that sent it, so this switch
    // stays the one-line hand-off its header promises.
    sessionSearchQuery: (query) => caps.sessionSearch?.()?.search(query),
    sessionSearchClosed: (panelId) => caps.sessionSearch?.()?.closePanel(panelId),
    // `null` is a reset: the key is deleted, so the default size returns. The
    // store itself is `HistoryPanelSize.ts`'s, including its Zod bounds check.
    historyPanelSize: (size) => storeHistoryPanelSize(caps.globalState(), size),
    openingReady: caps.openingReady,
    loadOlderRows: caps.loadOlderRows,
    // Singleton order is safe: the tool factory creates the browser manager
    // before this provider is registered, so it exists by the first webviewReady.
    setBrowserScreen: (screen) => {
      getBrowserSessionManager().setScreenSize(screen);
    },
  };
}
