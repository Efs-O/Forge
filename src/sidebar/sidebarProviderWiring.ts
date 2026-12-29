import * as vscode from 'vscode';
import type { ForgeConfig } from '../config/types';
import type { HostToWebview, LoadOlderRowsMsg } from './messageBridge';
import type { ConversationRuntime, SidebarRuntime } from './conversation/sessionTypes';
import { saveSidebarSession } from './conversation/sessionTypes';
import { logDetachedRejection } from '../util/detachedPromise';
import type { CheckpointReview } from './CheckpointReview';
import type { ToolFailureTracker } from '../tools/StripTools';
import { wireSidebar, type SidebarRuntimeParts } from './sidebarWiring';
import { createProviderWebviewActions } from './providerWebviewActions';
import { JobsPanelBridge } from './jobPanelUpdates';
import { SessionContentSearch } from './conversation/sessionContentSearch';
import type { ForgeHostFacade } from './ForgeHostFacade';
import { createSidebarHostFacade } from './sidebarFacadeWiring';
import { agentLinkFacadeDeps } from './agentLinkFacadeDeps';
import { HiddenChatAlerts } from './hiddenChatAlerts';
import { createSidebarAgentAsk } from './sidebarAgentAsk';
import type { WebviewQueueState } from './evictionGate';
import { createCheckpointActions, type CheckpointActions } from './checkpointActions';
import type { SidebarProviderOptions } from './sidebarProviderOptions';
import type { SidebarVoiceService } from './voice/SidebarVoiceService';

/** Callbacks into `SidebarProvider` state and methods used during constructor wiring. */
export interface SidebarProviderAccess {
  getConfig: () => ForgeConfig;
  setActiveModel: (name: string | null) => void;
  getSidebar: () => SidebarRuntime;
  setSidebar: (next: SidebarRuntime) => void;
  getActive: () => ConversationRuntime;
  getView: () => vscode.WebviewView | undefined;
  post: (msg: HostToWebview) => void;
  postModels: () => void;
  postSessionSync: () => void;
  /** A mid-turn tell went into the turn: the panel must get that chat's rows next sync. */
  markTellConsumed: (conversationId: string) => void;
  postTokenBudget: () => void;
  postWorkspaceInfo: () => void;
  openingReady: () => void;
  loadOlderRows: (msg: LoadOlderRowsMsg) => void;
  persistSession: (changedId?: string) => Promise<boolean>;
  persistActiveId: () => void;
  baseOf: (id: string | null | undefined) => string | null;
  reindexCodebase: () => Promise<void>;
  newConversation: () => Promise<void>;
  submitPrompt: (text: string) => Promise<void>;
  undo: () => Promise<string[]>;
  keep: () => Promise<void>;
  reviewCheckpoint: () => Promise<void>;
  unloadModels: () => Promise<void>;
  unloadActiveModel: () => Promise<{ model: string; wasLoaded: boolean; serverStopped?: boolean }>;
  restartModel: (modelName: string) => Promise<void>;
  webviewQueue: WebviewQueueState;
  getRemoteStatus: () => { transports: string[]; paired: boolean };
  remoteEvictionBlocks: (id: string) => boolean | undefined;
  originChannelOf: (id: string) => string | undefined;
  getHostFacade: () => ForgeHostFacade;
  getJobsBridge: () => JobsPanelBridge | undefined;
  getSessionSearch: () => SessionContentSearch;
}

export function wireCheckpointAndAsk(
  options: SidebarProviderOptions,
  review: CheckpointReview,
  access: SidebarProviderAccess,
  getRuntime: () => SidebarRuntimeParts,
): { checkpointActions: CheckpointActions; agentAsker: ReturnType<typeof createSidebarAgentAsk> } {
  const checkpointActions = createCheckpointActions({
    checkpoints: options.checkpoints,
    codeLens: options.codeLens,
    review,
    post: access.post,
    activeConversationId: () => access.getSidebar().activeConversationId,
    findConversation: (id) => access.getSidebar().conversations.find((conv) => conv.id === id),
    persist: (id) =>
      logDetachedRejection(access.persistSession(id), 'sidebar: save the chat state'),
    ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
  });
  const agentAsker = createSidebarAgentAsk({
    getConfig: access.getConfig,
    getSidebar: access.getSidebar,
    checkpoints: options.checkpoints,
    ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
    persist: () => access.persistSession(),
    postSessionSync: access.postSessionSync,
    onPendingChanged: () => getRuntime().tabs.refreshRetention(),
    deliver: (text, id) => getRuntime().promptRouter.deliverChatMessage(text, id),
  });
  return { checkpointActions, agentAsker };
}

export function wireProviderRuntime(
  options: SidebarProviderOptions,
  failureTracker: ToolFailureTracker,
  access: SidebarProviderAccess,
  getRuntime: () => SidebarRuntimeParts,
): SidebarRuntimeParts {
  return wireSidebar(
    {
      getConfig: access.getConfig,
      setActiveModel: access.setActiveModel,
      getSidebar: access.getSidebar,
      setSidebar: access.setSidebar,
      getActive: access.getActive,
      getView: access.getView,
      post: access.post,
      postModels: access.postModels,
      postSessionSync: access.postSessionSync,
      markTellConsumed: access.markTellConsumed,
      postTokenBudget: access.postTokenBudget,
      persistSession: access.persistSession,
      persistSidebar: (next) =>
        saveSidebarSession(options.workspaceState, next, options.historyArchive),
      persistActiveId: access.persistActiveId,
      baseOf: access.baseOf,
      reindexCodebase: access.reindexCodebase,
      newConversation: access.newConversation,
      clearMessages: () => getRuntime().tabs.clearActive(),
      submitPrompt: access.submitPrompt,
      undo: access.undo,
      keep: access.keep,
      unloadModels: access.unloadModels,
      unloadActiveModel: access.unloadActiveModel,
      isConversationQueued: (id) => access.webviewQueue.isQueued(id),
      isConversationDrafted: (id) => access.webviewQueue.isDraftBearing(id),
      remoteEvictionBlocks: access.remoteEvictionBlocks,
    },
    {
      pool: options.pool,
      checkpoints: options.checkpoints,
      toolRegistry: options.toolRegistry,
      failureTracker,
      codeLens: options.codeLens,
      diffDecorations: options.diffDecorations,
      events: options.events ?? {},
      workspaceState: options.workspaceState,
      templateEngine: options.templateEngine,
      forgeLoader: options.forgeLoader,
      secrets: options.secrets,
      workspaceRoot: options.workspaceRoot,
      getConfigPath: options.getConfigPath,
      cliSessions: options.cliSessions,
      attachmentStore: options.attachmentStore,
      ...(options.historyArchive ? { archivedSessions: options.historyArchive.overflow } : {}),
      modelLogFollowers: options.modelLogFollowers,
      questions: options.questions,
      notifications: options.notifications,
    },
  );
}

export function wireProviderHostAndPanels(
  options: SidebarProviderOptions,
  runtime: SidebarRuntimeParts,
  agentAsker: ReturnType<typeof createSidebarAgentAsk>,
  access: SidebarProviderAccess,
): {
  hiddenChatAlerts: HiddenChatAlerts;
  hostFacade: ForgeHostFacade;
  jobsBridge: JobsPanelBridge | undefined;
  sessionSearch: SessionContentSearch;
} {
  const hiddenChatAlerts = new HiddenChatAlerts({
    events: options.events ?? {},
    addApprovalSink: (sink) => runtime.agentLoop.addApprovalSink(sink),
    addQuestionSink: (sink) => options.questions.addSink(sink),
    sidebar: access.getSidebar,
    view: access.getView,
    switchConversation: (id) => runtime.tabs.switch(id),
    // `visible` says the view is in the layout; only this says the owner can
    // see it, and a card raised while another window has focus is unseen.
    windowFocused: () => vscode.window.state.focused,
  });
  const hostFacade = createSidebarHostFacade({
    runtime,
    getSidebar: access.getSidebar,
    pool: options.pool,
    questions: options.questions,
    notifications: options.notifications,
    getConfig: access.getConfig,
    persistConversation: (conversationId) =>
      logDetachedRejection(access.persistSession(conversationId), 'sidebar: save the chat state'),
    interrupt: (conversationId) => runtime.promptRouter.interruptForSteering(conversationId),
    unloadModels: access.unloadModels,
    restartModel: access.restartModel,
    ...agentLinkFacadeDeps(
      options.workspaceRoot,
      () => access.persistSession(),
      access.postSessionSync,
      (conversationId, message) => access.post({ type: 'notice', message, conversationId }),
    ),
    askAgent: (conversationId, request, signal, onSessionLinked, onAccepted) =>
      agentAsker.ask(conversationId, request, signal, onSessionLinked, onAccepted),
    cancelAgentAsk: (conversationId) => agentAsker.cancel(conversationId),
  });
  // The sessions panel's Jobs section: one bridge, pushing only while a panel
  // is open, reading the same store the scheduler and `manage_jobs` write.
  const jobsBridge = options.jobsStore
    ? new JobsPanelBridge({
        store: options.jobsStore,
        getView: access.getView,
        hostFacade: access.getHostFacade,
      })
    : undefined;
  // The search box's other half: the host reads the transcripts the webview cannot.
  const sessionSearch = new SessionContentSearch({
    getSidebar: access.getSidebar,
    getView: access.getView,
    originChannelOf: access.originChannelOf,
    ...(options.historyArchive ? { overflow: options.historyArchive.overflow } : {}),
  });
  return { hiddenChatAlerts, hostFacade, jobsBridge, sessionSearch };
}

export function wireProviderWebviewActions(
  options: SidebarProviderOptions,
  runtime: SidebarRuntimeParts,
  agentAsker: ReturnType<typeof createSidebarAgentAsk>,
  access: SidebarProviderAccess,
  voiceService?: SidebarVoiceService,
): ReturnType<typeof createProviderWebviewActions> {
  return createProviderWebviewActions({
    post: access.post,
    postModels: access.postModels,
    postSessionSync: access.postSessionSync,
    postTokenBudget: access.postTokenBudget,
    postWorkspaceInfo: access.postWorkspaceInfo,
    getView: access.getView,
    activeConversationId: () => access.getSidebar().activeConversationId,
    pool: options.pool,
    tabs: runtime.tabs,
    agentLoop: runtime.agentLoop,
    questions: options.questions,
    slashHandler: runtime.slashHandler,
    promptRouter: runtime.promptRouter,
    cancelAgentAsk: (id) => agentAsker.cancel(id),
    ...(voiceService ? { voice: () => voiceService } : {}),
    webviewQueue: access.webviewQueue,
    ...(options.attachmentStore ? { attachmentStore: options.attachmentStore } : {}),
    hostFacade: access.getHostFacade,
    getRemoteStatus: access.getRemoteStatus,
    jobsBridge: access.getJobsBridge,
    sessionSearch: access.getSessionSearch,
    globalState: () => options.globalState,
    undo: access.undo,
    keep: access.keep,
    reviewCheckpoint: access.reviewCheckpoint,
    openingReady: access.openingReady,
    loadOlderRows: access.loadOlderRows,
    newConversation: () =>
      logDetachedRejection(access.newConversation(), 'sidebar: open a new chat'),
  });
}
