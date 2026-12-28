import * as vscode from 'vscode';
import type { IBackendPool } from '../backend/BackendPool';
import { restartModelBackend } from '../backend/restartBackend';
import type { ModelLogFollowers } from '../backend/showModelLog';
import type { ForgeConfig } from '../config/types';
import { expandAlias, splitModelProfile } from '../config/ConfigResolver';
import type { HostToWebview, WebviewToHost, AttachmentData } from './messageBridge';
import type { ConversationRuntime, SidebarRuntime } from './conversation/sessionTypes';
import type { CliSessionRegistry } from '../cliAgents/CliSessionRegistry';
import type { HistoryArchive } from './conversation/HistoryArchive';
import {
  loadSidebarSession,
  saveActiveConversationId,
  saveSidebarSession,
} from './conversation/sessionTypes';
import { logDetachedRejection } from '../util/detachedPromise';
import { CheckpointStack } from '../checkpoint/CheckpointStack';
import { ToolRegistry } from '../tools/ToolRegistry';
import type { KeepUndoCodeLensProvider } from './KeepUndoCodeLens';
import type { DiffDecorations } from './DiffDecorations';
import { CheckpointReview } from './CheckpointReview';
import { ToolFailureTracker } from '../tools/StripTools';
import type { TemplateEngine } from '../llm/TemplateEngine';
import type { ForgeInstructionsLoader } from '../llm/ForgeInstructionsLoader';
import type { AgentLoop, SidebarProviderEvents } from './AgentLoop';
import type { PromptRunOptions } from './PromptRun';
import type { ChatAttachmentStore } from './ChatAttachmentStore';
import {
  wireCheckpointAndAsk,
  wireProviderHostAndPanels,
  wireProviderRuntime,
  wireProviderWebviewActions,
  type SidebarProviderAccess,
} from './sidebarProviderWiring';
import type { SidebarRuntimeParts } from './sidebarWiring';
import type { MidTurnInbox } from '../agent/MidTurnInbox';
import { reindexCodebase } from './reindexCommand';
import type { ContextBudgetPublisher } from './ContextBudgetPublisher';
import type { ConversationTabs } from './conversation/ConversationTabs';
import type { SendPipeline } from './SendPipeline';
import { routeWebviewMessage } from './webviewMessageRouter';
import { webviewToHostSchema } from './webviewMessageSchema';
import { parseWebviewMessage } from '../util/webviewMessageBoundary';
import type { createProviderWebviewActions } from './providerWebviewActions';
import type { JobsPanelBridge } from './jobPanelUpdates';
import type { SessionContentSearch } from './conversation/sessionContentSearch';
import { stampLoadedProvenance } from './conversation/loadedProvenance';
import type { ProvenanceStamp } from './conversation/provenanceRepair';
import type { JobStore } from '../jobs/JobStore';
import {
  modelsMessageFor,
  followedSessionMetricsFor,
  buildSessionSyncMessage,
} from './sidebarPayloads';
import { timeSessionSync } from './sessionSyncTiming';
import { handleLoadOlderRows } from './olderTranscriptRows';
import {
  SessionSyncRowTracker,
  forgetHeldRowsOnReady,
  recordingSessionSyncPost,
  rowSignatureOf,
} from './sessionSyncRowTracker';
import { workspaceInfoMessageForView } from './workspaceInfo';
import { ForgeOpening } from './forgeOpening';
import { readHistoryPanelSize } from './historyPanelSizeStore';
import { buildWebviewHtml, webviewResourceRoots } from './WebviewBuilder';
import type { IndexManager } from '../search/IndexManager';
import type { ForgeHostFacade } from './ForgeHostFacade';
import { bridgeConversationWriter, bridgeReplySender } from './bridgeSidebarHooks';
import { armNewChatClanker, clankerNewChatsFor } from './chatClanker';
import { statusRowProgress } from './turnMirrorWiring';
import { ResidencyPoller } from './ResidencyPoller';
import type { UserQuestionService } from './UserQuestionService';
import type { UserNotificationService } from './UserNotificationService';
import type { createSidebarAgentAsk } from './sidebarAgentAsk';
import type { StartAgentAsk } from '../agentMesh/links/pendingAgentAsks';
import type { MidTurnTellDrain } from '../agent/MidTurnTellDrain';
import type { HiddenChatAlerts } from './hiddenChatAlerts';
import type { SidebarPromptRouter } from './backgroundExitNotice';
import { attachmentsRootUri } from './attachmentAccess';
import { listMemoryKeys } from '../tools/memoryTools';
import { retainSessionMemoryKeys } from './memorySnapshotLifecycle';
import { WebviewQueueState } from './evictionGate';
import { watchActivityViewConfiguration } from './activityViewSetting';
import { liveConversationIds } from './liveConversationIds';
import type { CheckpointActions } from './checkpointActions';
import { SidebarVoiceService } from './voice/SidebarVoiceService';
import type { SharedWhisperRunnerService } from '../voice/SharedWhisperRunner';

export type { SidebarProviderEvents };
const RESIDENCY_POLL_MS = 1500;

/** Construction options for `SidebarProvider`. */
export interface SidebarProviderOptions {
  // ── Core required services ───────────────────────────────────────────────
  extensionUri: vscode.Uri;
  pool: IBackendPool;
  config: ForgeConfig;
  checkpoints: CheckpointStack;
  toolRegistry: ToolRegistry;
  indexManager: IndexManager;
  questions: UserQuestionService;
  notifications: UserNotificationService;
  workspaceState: vscode.Memento;
  codeLens: KeepUndoCodeLensProvider;
  diffDecorations: DiffDecorations;
  sharedWhisperRunner: SharedWhisperRunnerService;

  // ── Optional services & lifecycle hooks ──────────────────────────────────
  templateEngine?: TemplateEngine | undefined;
  events?: SidebarProviderEvents | undefined;
  forgeLoader?: ForgeInstructionsLoader | undefined;
  secrets?: vscode.SecretStorage | undefined;
  workspaceRoot?: string | undefined;
  getConfigPath?: (() => string) | undefined;
  cliSessions?: CliSessionRegistry | undefined;
  attachmentStore?: ChatAttachmentStore | undefined;
  historyArchive?: HistoryArchive | undefined;
  jobsStore?: JobStore | undefined;
  /** The store the history panel's saved size lives in; see `HistoryPanelSize.ts`. */
  globalState?: vscode.Memento | undefined;
  /** The registry following each configured `server_log` into its own output
   *  channel, handed to `/logs` through the slash handler. */
  modelLogFollowers?: ModelLogFollowers | undefined;
}

export class SidebarProvider implements vscode.WebviewViewProvider {
  public static readonly viewId = 'forge.sidebar';

  private readonly extensionUri: vscode.Uri;
  private readonly pool: IBackendPool;
  private config: ForgeConfig;
  private readonly checkpoints: CheckpointStack;
  private readonly indexManager: IndexManager;
  private readonly questions: UserQuestionService;
  private readonly workspaceState: vscode.Memento;
  private readonly events: SidebarProviderEvents;
  private readonly workspaceRoot: string | undefined;
  private readonly attachmentStore: ChatAttachmentStore | undefined;
  private readonly historyArchive: HistoryArchive | undefined;
  /** The store the history panel's saved size lives in; see `HistoryPanelSize.ts`. */
  private readonly globalState: vscode.Memento | undefined;
  /** The window's follower registry, which `Forge: Show Backend Console` reveals
   *  for the active chat's model; the slash handler is handed the same instance. */
  readonly modelLogFollowers: ModelLogFollowers | undefined;

  private view: vscode.WebviewView | undefined;
  private sidebar: SidebarRuntime;
  private readonly failureTracker = new ToolFailureTracker();
  private readonly agentLoop: AgentLoop;
  private readonly review = new CheckpointReview();
  private readonly checkpointActions: CheckpointActions;
  private readonly budget: ContextBudgetPublisher;
  private readonly tabs: ConversationTabs;
  private readonly send: SendPipeline;
  public readonly tellDrain: MidTurnTellDrain;
  /** The busy-chat tell inbox, read by the reply lifecycle's rule-3 query. */
  private readonly midTurnInbox: MidTurnInbox;
  private readonly promptRouter: SidebarPromptRouter;
  private readonly hostFacade: ForgeHostFacade;
  private readonly hiddenChatAlerts: HiddenChatAlerts;
  private readonly opening: ForgeOpening;
  private readonly agentAsker: ReturnType<typeof createSidebarAgentAsk>;
  private readonly jobsBridge: JobsPanelBridge | undefined;
  /** Desktop dictation: one ffmpeg child per recording conversation (`voice/` folder). */
  private readonly voice: SidebarVoiceService;
  /** The panel's content search: panel-scoped and released the same way (`sessionContentSearch.ts`). */
  private readonly sessionSearch: SessionContentSearch;
  /**
   * The webview-action bundle, built once. Every entry is a thunk over `this`,
   * so caching the object still reads live state on the message that needs it;
   * allocating it per message only re-created the same closures.
   */
  private readonly webviewActions: ReturnType<typeof createProviderWebviewActions>;
  remoteEvictionQuery: ((conversationId: string) => boolean | undefined) | undefined;
  remoteOriginQuery: ((conversationId: string) => string | undefined) | undefined;
  private readonly residency = new ResidencyPoller(
    () => this.pool.residencySignature(),
    () => this.postModels(),
    RESIDENCY_POLL_MS,
    () => this.pool.refreshExternalResidency(),
  );

  constructor(options: SidebarProviderOptions) {
    this.extensionUri = options.extensionUri;
    this.pool = options.pool;
    this.config = options.config;
    this.checkpoints = options.checkpoints;
    this.indexManager = options.indexManager;
    this.questions = options.questions;
    this.workspaceState = options.workspaceState;
    this.events = options.events ?? {};
    this.workspaceRoot = options.workspaceRoot;
    this.attachmentStore = options.attachmentStore;
    this.historyArchive = options.historyArchive;
    this.globalState = options.globalState;
    this.modelLogFollowers = options.modelLogFollowers;

    const access = this.wiringAccess();
    const runtimeHolder: { current?: SidebarRuntimeParts } = {};
    const getRuntime = (): SidebarRuntimeParts => {
      if (!runtimeHolder.current) throw new Error('Sidebar runtime not initialized');
      return runtimeHolder.current;
    };
    const wiredActions = wireCheckpointAndAsk(options, this.review, access, getRuntime);
    this.checkpointActions = wiredActions.checkpointActions;
    this.agentAsker = wiredActions.agentAsker;
    this.sidebar = loadSidebarSession(options.workspaceState, options.historyArchive);
    for (const conversation of this.sidebar.conversations)
      options.toolRegistry.exfilTaint?.hydrateConversation(conversation, options.toolRegistry);
    retainSessionMemoryKeys(this.sidebar, listMemoryKeys(options.workspaceState));
    const runtime = wireProviderRuntime(options, this.failureTracker, access, getRuntime);
    runtimeHolder.current = runtime;
    this.agentLoop = runtime.agentLoop;
    this.budget = runtime.budget;
    this.tabs = runtime.tabs;
    this.send = runtime.send;
    this.tellDrain = runtime.tellDrain;
    this.midTurnInbox = runtime.midTurnInbox;
    this.promptRouter = runtime.promptRouter;
    const panels = wireProviderHostAndPanels(options, runtime, this.agentAsker, access);
    this.hiddenChatAlerts = panels.hiddenChatAlerts;
    this.opening = new ForgeOpening(
      options.globalState,
      () => this.view?.visible === true && this.getActive().messages.length === 0,
      (msg) => this.post(msg),
    );
    this.hostFacade = panels.hostFacade;
    this.jobsBridge = panels.jobsBridge;
    this.sessionSearch = panels.sessionSearch;
    this.agentLoop.restoreSessionTimers(this.sidebar);
    logDetachedRejection(this.persistSession(), 'save chat state');
    this.voice = new SidebarVoiceService({
      getConfig: () => this.config,
      post: (msg) => this.post(msg),
      activeConversationId: () => this.getActive().id,
      shared: options.sharedWhisperRunner,
    });
    this.webviewActions = wireProviderWebviewActions(
      options,
      runtime,
      this.agentAsker,
      access,
      this.voice,
    );
  }

  private wiringAccess(): SidebarProviderAccess {
    return {
      getConfig: () => this.config,
      setActiveModel: (name) => {
        this.config.active_model = name;
      },
      getSidebar: () => this.sidebar,
      setSidebar: (next) => {
        this.sidebar = next;
      },
      getActive: () => this.getActive(),
      getView: () => this.view,
      post: (msg) => this.post(msg),
      postModels: () => this.postModels(),
      postSessionSync: () => this.postSessionSync(),
      markTellConsumed: (conversationId) => this.sessionRows.markTellConsumed(conversationId),
      postTokenBudget: () => this.postTokenBudget(),
      postWorkspaceInfo: () => this.postWorkspaceInfo(),
      openingReady: () => this.opening.ready(),
      loadOlderRows: (msg) =>
        handleLoadOlderRows(
          {
            sidebar: () => this.sidebar,
            attachments: { store: this.attachmentStore, view: () => this.view },
            post: (reply) => this.post(reply),
            rows: this.sessionRows,
            resync: () => this.postSessionSync(),
          },
          msg,
        ),
      persistSession: (changedId) => this.persistSession(changedId),
      persistActiveId: () => this.persistActiveId(),
      baseOf: (id) => this.baseOf(id),
      reindexCodebase: () => this.reindexCodebase(),
      newConversation: () => this.newConversation(),
      submitPrompt: (text) => this.submitPrompt(text),
      undo: () => this.undo(),
      keep: () => this.keep(),
      reviewCheckpoint: () => this.reviewCheckpoint(),
      unloadModels: () => this.unloadModels(),
      unloadActiveModel: () => this.unloadConversationModel(),
      restartModel: (modelName) => this.restartModel(modelName),
      webviewQueue: this.webviewQueue,
      getRemoteStatus: () => this.remoteStatus,
      remoteEvictionBlocks: (id) =>
        this.remoteEvictionQuery ? this.remoteEvictionQuery(id) : false,
      originChannelOf: (id) => this.remoteOriginQuery?.(id),
      getHostFacade: () => this.hostFacade,
      getJobsBridge: () => this.jobsBridge,
      getSessionSearch: () => this.sessionSearch,
    };
  }

  startConversationRetention = (): void => this.tabs.startRetention();

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void {
    this.view = webviewView;
    this.webviewQueue.viewResolved();
    this.tabs.refreshRetention();
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: webviewResourceRoots(this.extensionUri, this.attachmentStore?.rootPath),
    };
    webviewView.webview.html = buildWebviewHtml(this.extensionUri, webviewView.webview);
    webviewView.webview.onDidReceiveMessage((raw: unknown) => {
      const message = parseWebviewMessage('sidebar', raw, webviewToHostSchema);
      if (message === undefined) return;
      this.handleMessage(message);
    });
    watchActivityViewConfiguration(webviewView, (message) => this.post(message));
    webviewView.onDidChangeVisibility(() => {
      this.residency.sync(this.view?.visible ?? false);
      this.hiddenChatAlerts.seen();
      this.opening.seen();
    });
    webviewView.onDidDispose(() => {
      if (this.view === webviewView) {
        this.view = undefined;
        this.sessionRows.reset();
        this.webviewQueue.viewDisposed();
        this.tabs.refreshRetention();
        // The Jobs panel's view is gone: its store listener, watchers and pending publish go too.
        this.jobsBridge?.dispose();
      }
      this.residency.stop();
    });
    this.residency.sync(this.view?.visible ?? false);
  }

  // ── Public API ────────────────────────────────────────────────────────────
  setRemoteStatus(status: { transports: string[]; paired: boolean }): void {
    this.remoteStatus = { transports: [...status.transports], paired: status.paired };
    this.tabs.refreshRetention();
    this.post({ type: 'remoteStatus', ...this.remoteStatus });
  }
  /** Opens the active turn's changes in VS Code's native diff editor. */
  reviewCheckpoint = (): Promise<void> => this.checkpointActions.reviewCheckpoint();
  undo = (): Promise<string[]> => this.checkpointActions.undo();
  keep = (): Promise<void> => this.checkpointActions.keep();
  canUndo = (): boolean => this.checkpointActions.canUndo();
  async newConversation(): Promise<void> {
    // The owner's switch (`approvals.clanker_new_chats` in policy.yaml) opens every
    // chat this button and `/new` start in Clanker; `chatClanker.ts` holds the rule.
    const created = this.tabs.create();
    const on = clankerNewChatsFor(this.config);
    armNewChatClanker(created, { clankerNewChats: on }, this.hostFacade);
  }

  /** Stable addressed seam for the extension-scoped remote runtime. */
  getHostFacade = (): ForgeHostFacade => this.hostFacade;

  /** The chat the sidebar is showing. `Forge: Show Backend Console` resolves its
   *  model from here, so the palette and `/logs` answer about the same chat. */
  activeConversation = (): ConversationRuntime => this.tabs.active();

  onActiveConversationChanged(listener: (conversationId: string) => void): { dispose(): void } {
    return this.tabs.onActiveConversationChanged(listener);
  }

  readonly persistBridgeConversation = bridgeConversationWriter(
    (id) => this.persistSession(id),
    () => this.postSessionSync(),
  );
  readonly submitBridgeReply = bridgeReplySender(() => this.send);

  /** Route tool-authored chat messages through the same path as typed prompts. */
  deliverChatMessage: SidebarPromptRouter['deliverChatMessage'] = (text, id, steer) =>
    this.promptRouter.deliverChatMessage(text, id, steer);

  /** Recovery-reply routing, rule 3: a background-exit notice still queued for
   *  this chat, so the reply lifecycle keeps its route alive past the turn that
   *  judged it. */
  hasPendingBackgroundExit = (conversationId: string): boolean =>
    this.midTurnInbox.hasPendingBackgroundExit(conversationId);

  startAgentAsk: StartAgentAsk = (id, request) => this.agentAsker.start(id, request);

  clearChat = (): void => this.tabs.clearActive();

  // Dictation (SIDEBAR_VOICE_INPUT_PLAN.md): `forge.toggleDictation` ALWAYS toggles the
  // visible conversation, both modes; HOLD cannot be keybound (VS Code has no key-up event).
  voiceStart = (conversationId: string): Promise<void> => this.voice.voiceStart(conversationId);
  /** Stop it; not-recording is an idempotent no-op posting `voiceState idle`. */
  voiceStop = (conversationId: string): Promise<void> => this.voice.voiceStop(conversationId);
  toggleDictation = (): void => this.voice.toggle();

  /** Change the active conversation's model and finish any old-backend release. */
  switchModel = async (name: string | null): Promise<void> => this.tabs.pinModel(name);

  submitPrompt = (text: string, attachments?: AttachmentData[]): Promise<void> =>
    this.send.submitExternal(text, attachments);

  async unloadModels(): Promise<void> {
    await this.pool.stopAll(true);
    this.events.onBackendStopped?.(this.config.active_model);
    this.post({
      type: 'backendDown',
      message: 'All models unloaded. Send a prompt to start the backend again.',
    });
  }

  /** Unload only one chat's model (default: the active tab). Throws on refusal. */
  unloadConversationModel = (conversationId?: string) =>
    this.tabs.unloadModelOf(conversationId ?? this.getActive().id);

  /** Addressed lifecycle seam for owner-authenticated remote controls: release, then start the way a turn reaches the model — a managed external server (Strata) goes through `prepareExternal`, never the llama-server spawn. */
  async restartModel(modelName: string): Promise<void> {
    await this.pool.release(modelName);
    await restartModelBackend(this.pool, this.config, modelName);
  }

  prefillInput(text: string): void {
    void vscode.commands
      .executeCommand('workbench.view.extension.forge-sidebar')
      .then(() => this.post({ type: 'setInput', text }));
  }

  runPromptToMarkdown = (text: string, options?: PromptRunOptions): Promise<string> =>
    this.agentLoop.runPromptToMarkdown(text, undefined, options);

  async reindexCodebase(): Promise<void> {
    await reindexCodebase(this.indexManager, (msg) => this.post(msg));
  }

  applyForgeConfig(next: ForgeConfig): void {
    this.config = next;
    this.agentLoop.clearCapabilityCache();
    this.pool.applyForgeConfig(next);
    this.indexManager.applyForgeConfig(next);
    this.postModels();
  }

  // ── Internal ──────────────────────────────────────────────────────────────

  private postModels(): void {
    this.post(modelsMessageFor(this.sidebar, this.config, this.pool));
  }
  private remoteStatus: { transports: string[]; paired: boolean } = {
    transports: [],
    paired: false,
  };
  private readonly webviewQueue = new WebviewQueueState();
  /** Rows the panel holds per chat; a sync leaves out the ones it already has. */
  private readonly sessionRows = new SessionSyncRowTracker();
  private post(msg: HostToWebview): void {
    void this.view?.webview.postMessage(msg);
    const row = statusRowProgress(msg, (id) => this.agentLoop.isStreamingConv(id));
    if (row) this.agentLoop.reportProgress(row);
  }

  postWorkspaceInfo(): void {
    const webview = this.view?.webview;
    this.post(workspaceInfoMessageForView(this.workspaceRoot ?? '', webview));
  }

  private postSessionSync(): void {
    this.hiddenChatAlerts.seen();
    const streamingIds = this.agentLoop.getStreamingIds();
    const openIds = new Set([
      ...this.sidebar.conversations.map((c) => c.id),
      this.sidebar.activeConversationId,
    ]);
    this.sessionRows.retainOpen(openIds);
    timeSessionSync({
      clock: () => Date.now(),
      build: () =>
        buildSessionSyncMessage(this.sidebar, streamingIds, {
          rowsHeld: (conversationId) =>
            this.sessionRows.omitsRows(
              conversationId,
              streamingIds,
              openIds,
              rowSignatureOf(this.sidebar, conversationId),
            ),
          sessionActiveMs: (conversation) => this.agentLoop.getSessionActiveMs(conversation),
          attachmentsRoot: attachmentsRootUri({
            store: this.attachmentStore,
            view: () => this.view,
          }),
          waitingIds: new Set([
            ...this.agentLoop.pendingApprovalConversationIds(),
            ...this.questions.pendingConversationIds(),
          ]),
          archived: this.historyArchive?.overflow.list(),
          historyPanelSize: readHistoryPanelSize(this.globalState),
          originChannelOf: (conversationId) => this.remoteOriginQuery?.(conversationId),
        }),
      post: recordingSessionSyncPost(
        this.sessionRows,
        () => this.view !== undefined,
        (conversationId) => rowSignatureOf(this.sidebar, conversationId),
        (msg) => this.post(msg),
      ),
    });
    this.tabs.refreshRetention();
  }

  /** Every conversation id the session can still reach, open or archived. */
  liveConversationIds(): string[] {
    return liveConversationIds(this.sidebar, this.historyArchive?.overflow.list() ?? []);
  }

  /**
   * Fold provenance the one-time repair (`provenanceRepair.ts`) stamped on disk into the
   * chats this window had already loaded, so the next save of one of them writes the
   * starter instead of erasing it. Re-syncs the panel because the badge is projected from
   * these runtimes, not from the file.
   */
  applyStarterProvenance(stamps: readonly ProvenanceStamp[]): void {
    if (stampLoadedProvenance(this.sidebar, stamps) > 0) this.postSessionSync();
  }

  /** A forgotten workspace memory must also leave already-saved compaction snapshots. */
  forgetMemoryKey(_key: string): void {
    if (retainSessionMemoryKeys(this.sidebar, listMemoryKeys(this.workspaceState))) {
      logDetachedRejection(this.persistSession(), 'save chat state');
      this.postSessionSync();
    }
  }

  private persistSession(changedId?: string): Promise<boolean> {
    return saveSidebarSession(this.workspaceState, this.sidebar, this.historyArchive, changedId);
  }

  /** Tab-switch persistence: one string, not the whole transcript blob. */
  private persistActiveId(): void {
    saveActiveConversationId(this.workspaceState, this.sidebar.activeConversationId);
  }

  /** Strip @profile + expand aliases to the base model name (F6). */
  private baseOf(id: string | null | undefined): string | null {
    if (!id) return null;
    return splitModelProfile(expandAlias(this.config, id)).base;
  }

  private postTokenBudget(): void {
    this.budget.publish(this.getActive());
  }

  private getActive = (): ConversationRuntime => this.tabs.active();

  getSessionMetrics(followedId: string | undefined) {
    return followedSessionMetricsFor(this.sidebar, this.getActive(), this.agentLoop, followedId);
  }

  private handleMessage(msg: WebviewToHost): void {
    // A reloaded webview holds no rows: the sync its ready message asks for sends them all.
    forgetHeldRowsOnReady(this.sessionRows, msg);
    routeWebviewMessage(this.webviewActions, msg);
  }

  async dispose(): Promise<void> {
    // Whatever panel is open stops here: its store listener, its three watchers, its pending publish and its transcript walk must not outlive the extension.
    this.jobsBridge?.dispose();
    this.sessionSearch.dispose();
    this.promptRouter.dispose();
    // Dictation children die with the provider (AC10); the shared whisper
    // server is NOT disposed here — deactivate disposes it after every provider.
    this.voice.dispose();
    this.hiddenChatAlerts.dispose();
    this.opening.dispose();
    this.residency.stop();
    this.tabs.disposeRetention();
    this.budget.dispose();
    this.review.dispose();
    await this.agentLoop.dispose();
    await this.checkpoints.dispose();
  }
}
