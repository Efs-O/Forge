import * as path from 'path';
import * as vscode from 'vscode';
import { SidebarProvider } from '../sidebar/SidebarProvider';
import {
  registerSidebarVoiceDisposal,
  type SharedWhisperRunnerService,
} from '../voice/SharedWhisperRunner';
import { HistoryArchive } from '../sidebar/conversation/HistoryArchive';
import { repairMissingProvenance } from '../sidebar/conversation/provenanceRepair';
import { buildStatusBarTurnEvents } from '../sidebar/statusBarTurnEvents';
import { getLogger } from '../util/logger';
import { setupBackendPool, trackExternalModelLifecycle } from './backendPoolSetup';
import { setupToolActivation } from './toolActivationSetup';
import type { setupKeepUndo } from './keepUndoSetup';
import { wireRemoteStarter } from '../llm/RemoteStarterClient';
import { disposeLocalLlamaFetch } from '../llm/localLlamaFetch';
import type { ForgeConfig } from '../config/types';
import { createCheckpointStack } from './checkpointSetup';
import { TemplateEngine } from '../llm/TemplateEngine';
import { createForgeInstructionsLoader } from '../llm/ForgeInstructionsLoader';
import { BackendStatusBar } from './BackendStatusBar';
import { SessionTimeStatusBar } from './SessionTimeStatusBar';
import { logDetachedRejection } from '../util/detachedPromise';

function trackSidebarLifecycle(params: {
  context: vscode.ExtensionContext;
  getConfig: () => ForgeConfig;
  sidebarProvider: SidebarProvider;
  activeTurnModels: Map<string, string>;
  backendSetup: ReturnType<typeof setupBackendPool>;
  toolSetup: ReturnType<typeof setupToolActivation>;
  recoverPendingReplies: () => Promise<void>;
  sharedWhisperRunner: SharedWhisperRunnerService;
}): void {
  const {
    context,
    getConfig,
    sidebarProvider,
    activeTurnModels,
    backendSetup,
    toolSetup,
    recoverPendingReplies,
    sharedWhisperRunner,
  } = params;
  const { pool, externalServers, sharedRegistry, remoteLeases, externalLifecycleLeaseId } =
    backendSetup;
  const { workspaceRoot, chatAttachments } = toolSetup;
  const log = getLogger();

  // The shared whisper server (SIDEBAR_VOICE_INPUT_PLAN.md §4): ONE disposer,
  // order-independent (Claude M1) — it awaits the provider's dispose and then
  // the server, so no subscription-order assumption is load-bearing. Consumers
  // never dispose the server; a window without the lease or with a foreign
  // port holder never builds one at all.
  registerSidebarVoiceDisposal(context, () => sidebarProvider.dispose(), sharedWhisperRunner);
  context.subscriptions.push({
    dispose: () =>
      logDetachedRejection(disposeLocalLlamaFetch(), 'extension: dispose the local llama fetch'),
  });
  trackExternalModelLifecycle({
    pool,
    servers: externalServers,
    registry: sharedRegistry,
    leaseId: externalLifecycleLeaseId,
    isBusy: (modelName) =>
      [...activeTurnModels.values()].includes(modelName) || remoteLeases.hasLease(modelName),
  });
  // The laptop side: before a request to a `remote_start` model, ask the desktop
  // to start or load it and hold a lease, renewed only while a turn runs here.
  wireRemoteStarter(getConfig, activeTurnModels);
  logDetachedRejection(recoverPendingReplies(), 'extension: recover pending replies');
  // globalStorage is shared: prune after session load and only with a workspace,
  // since workspace-less windows share a derived id.
  if (workspaceRoot) {
    void Promise.resolve()
      .then(() => chatAttachments.prune(sidebarProvider.liveConversationIds()))
      .catch((error: unknown) =>
        log.warn(
          `[ChatAttachmentStore] activation prune failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
  }
}

export function wireSidebarLifecycle(params: {
  context: vscode.ExtensionContext;
  config: ForgeConfig;
  getConfig: () => ForgeConfig;
  activeConfigPath: string;
  templateEngine: TemplateEngine | undefined;
  statusBar: BackendStatusBar;
  backendSetup: ReturnType<typeof setupBackendPool>;
  toolSetup: ReturnType<typeof setupToolActivation>;
  checkpoints: ReturnType<typeof createCheckpointStack>;
  codeLensProvider: ReturnType<typeof setupKeepUndo>['codeLensProvider'];
  diffDecorations: ReturnType<typeof setupKeepUndo>['diffDecorations'];
  sessionTimeBarRef: { current?: SessionTimeStatusBar };
  recoverPendingReplies: () => Promise<void>;
  sharedWhisperRunner: SharedWhisperRunnerService;
  activeTurnModels: Map<string, string>;
}): SidebarProvider {
  const { context, backendSetup, toolSetup } = params;
  // The window's one log-follower registry, from the backend setup: the slash
  // handler reveals a followed `server_log` for the chat's own model through it.
  const { pool, serverLogs } = backendSetup;
  const {
    indexManager,
    workspaceRoot,
    cliSessions,
    toolRegistry,
    jobsStore,
    userQuestions,
    userNotifications,
    chatAttachments,
  } = toolSetup;
  const forgeLoader = createForgeInstructionsLoader();
  if (forgeLoader) context.subscriptions.push(forgeLoader);
  const { activeTurnModels } = params;
  const historyArchive = HistoryArchive.inStorageDir(context.storageUri?.fsPath, workspaceRoot);
  const sidebarProvider = new SidebarProvider({
    extensionUri: context.extensionUri,
    pool,
    config: params.config,
    checkpoints: params.checkpoints,
    toolRegistry,
    indexManager,
    questions: userQuestions,
    notifications: userNotifications,
    workspaceState: context.workspaceState,
    codeLens: params.codeLensProvider,
    diffDecorations: params.diffDecorations,
    templateEngine: params.templateEngine,
    events: buildStatusBarTurnEvents({
      statusBar: params.statusBar,
      pool,
      userNotifications,
      activeTurnModels,
      followSessionTime: (conversationId) =>
        params.sessionTimeBarRef.current?.follow(conversationId),
      refreshSessionTime: () => params.sessionTimeBarRef.current?.refresh(),
    }),
    forgeLoader,
    secrets: context.secrets,
    workspaceRoot,
    getConfigPath: () => params.activeConfigPath,
    cliSessions,
    attachmentStore: chatAttachments,
    historyArchive,
    jobsStore,
    globalState: context.globalState,
    modelLogFollowers: serverLogs,
    sharedWhisperRunner: params.sharedWhisperRunner,
  });
  trackSidebarLifecycle({
    context,
    getConfig: params.getConfig,
    sidebarProvider,
    activeTurnModels,
    backendSetup,
    toolSetup,
    recoverPendingReplies: params.recoverPendingReplies,
    sharedWhisperRunner: params.sharedWhisperRunner,
  });
  // One-time repair of the provenance older builds dropped: chats a CLI agent opened that
  // the sessions panel now reads `You` (owner, 2026-12-12). Detached, because it reads
  // every saved body once; the workspace's own flag makes later starts a single lookup.
  if (historyArchive) {
    logDetachedRejection(
      repairMissingProvenance({
        storageDirectory: path.dirname(historyArchive.filePath),
        state: context.workspaceState,
        overflow: historyArchive.overflow,
      }).then((report) => {
        // The pass runs after the session load, so every chat it stamped in `open/` or
        // `history/` is already in memory without the starter. Its next save writes the
        // body from that runtime and would erase the stamp for good.
        if (report) sidebarProvider.applyStarterProvenance(report.loadedStamps);
      }),
      'extension: repair archived chat provenance',
    );
  }
  return sidebarProvider;
}
