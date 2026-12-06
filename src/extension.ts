import * as path from 'path';
import * as vscode from 'vscode';
import { SidebarProvider } from './sidebar/SidebarProvider';
import { openPendingLocalSetup } from './sidebar/localSetupChat';
import { HistoryArchive } from './sidebar/conversation/HistoryArchive';
import { watchWorkspaceFolders } from './sidebar/workspaceInfo';
import { buildStatusBarTurnEvents } from './sidebar/statusBarTurnEvents';
import { disposeServerChannel } from './backend/DirectBackend';
import { errorMessage } from './util/describeError';
import { wireTailnetServices, type TailnetServicesWiring } from './vscode/tailnetServicesSetup';
import { activateAgentBridge } from './vscode/agentBridgeActivation';
import { RemoteMediaJobs } from './media/remoteMediaJobs';
import { wireControlServer } from './vscode/controlServerSetup';
import type { SelfWindow } from './agentMesh/bus/selfWindow';
import type { ControlServer } from './backend/ControlServer';
import { wireRemoteStarter, releaseRemoteStarterLeases } from './llm/RemoteStarterClient';
import { configureRemoteWindowRoute } from './llm/RemoteWindowRoute';
import { thisWindowHostedElsewhere } from './vscode/remoteWindowKind';
import { registerAgentSetupCommand } from './vscode/agentSetupCommand';
import { bootstrapConfig } from './vscode/configBootstrap';
import { createLazyRemoteRuntime, setupRemoteRuntime } from './vscode/remoteRuntimeSetup';
import { registerRemoteCommands } from './vscode/remoteCommands';
import { disposeLocalLlamaFetch } from './llm/localLlamaFetch';
import { bootstrapWorkspace } from './vscode/workspaceBootstrap';
import { registerIndexWatchers } from './vscode/indexWatchers';
import type { ForgeConfig } from './config/types';
import { initLogger, getLogger } from './util/logger';
import { setRenameContentionListener } from './util/atomicWrite';
import { createCheckpointStack } from './vscode/checkpointSetup';
import { watchForgeConfig } from './vscode/configReload';
import { TemplateEngine } from './llm/TemplateEngine';
import { createForgeInstructionsLoader } from './llm/ForgeInstructionsLoader';
import { closeBrowserSessionOnShutdown } from './tools/browser/BrowserSessionManager';
import { getDesktopDriver } from './tools/desktop/PowerShellDesktopDriver';
import { BackendStatusBar } from './vscode/BackendStatusBar';
import { SessionTimeStatusBar } from './vscode/SessionTimeStatusBar';
import { ServerLogFollowers } from './backend/serverLogFollower';
import { ModelManagerPanel } from './sidebar/modelManager/ModelManagerPanel';
import { flushPendingModelUsage } from './sidebar/modelManager/usageTracker';
import { backgroundExecutionManager } from './tools/BackgroundExecutionManager';
import { backgroundRegistry } from './tools/backgroundRegistry';
import { sweepShellOutput } from './tools/shellOutput';
import { disposeDiagnosticsSource } from './tools/editDiagnosticsSource';
import type { RemoteRuntime } from './remote/RemoteRuntime';
import { setupJobs } from './vscode/jobsSetup';
import { pruneRequestDumps, requestDumpsDirectory } from './sessions/requestDump';
import {
  deactivateExternalModelLifecycle,
  registerExternalModelLifecycleLease,
  setupBackendPool,
  trackExternalModelLifecycle,
} from './vscode/backendPoolSetup';
import { registerActivationCommands } from './vscode/commandRegistrationSetup';
import { setupKeepUndo } from './vscode/keepUndoSetup';
import { setupToolActivation } from './vscode/toolActivationSetup';
import { MemoryStore, memoryFolderFor, attachMemoryStore } from './memory/memoryStore';
import { ExfilTaintStore } from './tools/exfilTaint';
import { LazyToolGroupState } from './tools/lazyToolGroups';
import { logDetachedRejection } from './util/detachedPromise';

// composition-root handle: activate() builds it, deactivate() disposes it.
let activeRemoteRuntime: RemoteRuntime | undefined;
/** Kept for `deactivate()`, which closes the starter BEFORE `stopOnExit`. */
// composition-root handle: activate() builds it, deactivate() disposes it.
let activeTailnetServices: TailnetServicesWiring | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  initLogger(context);
  const log = getLogger();
  log.info(`Forge activating (v${context.extension.packageJSON.version})`);
  setRenameContentionListener((message) => log.warn(message));
  try {
    await backgroundRegistry.reap();
  } catch (error) {
    const message = `Could not reap orphaned Forge background executions: ${error instanceof Error ? error.message : String(error)}`;
    log.error(message, error);
    void vscode.window.showErrorMessage(message);
  }
  void sweepShellOutput().catch((error: unknown) =>
    log.warn(
      `Shell output spill sweep failed: ${error instanceof Error ? error.message : String(error)}`,
    ),
  );

  const storagePath = context.globalStorageUri.fsPath;
  const statusBar = new BackendStatusBar();
  context.subscriptions.push(statusBar);

  registerAgentSetupCommand(context);

  // ── Find or create config ─────────────────────────────────────────────────
  const bootstrapped = bootstrapConfig(context, statusBar, storagePath);
  const pruneOptions = bootstrapped?.config.record_requests
    ? { maxBytes: bootstrapped.config.record_requests.max_mb * 1024 * 1024 }
    : {};
  void pruneRequestDumps(requestDumpsDirectory(), pruneOptions).catch((error: unknown) =>
    log.warn(
      `[requestDump] activation prune failed: ${error instanceof Error ? error.message : String(error)}`,
    ),
  );
  if (!bootstrapped) return;
  const activeConfigPath = bootstrapped.configPath;
  let config: ForgeConfig = bootstrapped.config;
  const workspaceForMemories =
    vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? activeConfigPath;
  const memoryStore = await MemoryStore.migrate(
    memoryFolderFor(workspaceForMemories),
    context.workspaceState,
  );
  attachMemoryStore(context.workspaceState, memoryStore);
  if (memoryStore.migrationFailed) {
    void vscode.window.showErrorMessage(
      `Forge could not move workspace memories to markdown files: ${memoryStore.migrationFailureReason ?? 'unknown migration error'}. Existing memories remain available from VS Code storage; the move will retry next load.`,
    );
  }
  context.subscriptions.push(
    vscode.commands.registerCommand('forge.showMemories', async () => {
      try {
        const file = memoryStore.regenerateIndex();
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
        await vscode.window.showTextDocument(document);
      } catch (error) {
        void vscode.window.showErrorMessage(
          `Could not open Forge memories: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }),
  );
  // Hosted tunnel/SSH windows use the desktop relay for key-based models; local
  // remote kinds keep their own keychain. Configure before requests, using
  // `remoteWindowKind.ts`'s classification; hosted windows do not bind a relay.
  configureRemoteWindowRoute(thisWindowHostedElsewhere(), () => config);

  // ── Template engine (v0.8) ────────────────────────────────────────────────
  const builtinDir = path.join(context.extensionPath, 'config', 'templates', 'builtin');
  const userDirs = config.templates_dir ? [config.templates_dir] : [];
  let templateEngine: TemplateEngine | undefined;
  try {
    templateEngine = new TemplateEngine(builtinDir, userDirs);
  } catch (err) {
    log.warn(
      `[TemplateEngine] init failed; prompt-based turns will report the setup error: ${errorMessage(err)}`,
    );
  }

  // ── Backend pool ──────────────────────────────────────────────────────────
  // Created before the tool registry so the media tools' unload path and
  // `shell`'s running-backend view can be injected.
  const backendSetup = setupBackendPool(context, config, () => config);
  const { pool, externalServers, sharedRegistry, remoteLeases, externalLifecycleLeaseId } =
    backendSetup;
  const exfilTaint = new ExfilTaintStore();
  const lazyToolGroups = new LazyToolGroupState();

  const sidebarProviderRef: { current?: SidebarProvider } = {};
  // Activation builds the provider below; every reader here runs after that, so
  // a missing provider is a wiring bug and names itself instead of throwing a
  // TypeError from the first method call.
  const requireSidebarProvider = (): SidebarProvider => {
    const provider = sidebarProviderRef.current;
    if (!provider) throw new Error('Forge: the sidebar provider has not been created yet.');
    return provider;
  };
  // The media tools unload models through the control server, which is wired
  // below the tool registry; the getter resolves it per call.
  const controlServerRef: { current?: ControlServer } = {};
  // This window's address on the agent bus, published by `setupAgentMessaging`
  // inside `wireControlServer`, below the tool registry; `message_chat` reads it
  // through a getter. One holder per activation, so an old activation disposing
  // cannot clear the address a newer one published.
  const selfWindowRef: { current?: SelfWindow | undefined } = {};
  const toolSetup = setupToolActivation({
    context,
    config,
    getConfig: () => config,
    activeConfigPath,
    templateEngine,
    pool,
    getSidebarProvider: () => requireSidebarProvider(),
    exfilTaint,
    lazyToolGroups,
    log,
    getControlServer: () => controlServerRef.current,
    // The media tools free GPUs through this window's lifecycle, which has to
    // see a managed external server as loaded and refuse while any window is
    // streaming on it (BL-031).
    getExternals: () => ({
      servers: externalServers,
      holds: sharedRegistry.externalTurnHolders(),
    }),
    getSelfWindow: () => selfWindowRef.current,
  });
  const {
    indexManager,
    workspaceRoot,
    workspaceId,
    cliSessions,
    toolRegistry,
    jobsStore,
    userQuestions,
    userNotifications,
    chatAttachments,
    sdServers,
  } = toolSetup;

  const checkpoints = createCheckpointStack(context);

  const wiredControlServer = wireControlServer({
    context,
    pool,
    getConfig: () => config,
    workspaceRoot,
    getSidebarProvider: () => requireSidebarProvider(),
    getRemoteRuntime: () => activeRemoteRuntime,
    selfWindow: selfWindowRef,
  });
  const { controlServer, recoverPendingReplies } = wiredControlServer;
  controlServerRef.current = controlServer;
  const getConfig = () => config;
  const tailnetServices = wireTailnetServices(
    context,
    getConfig,
    pool,
    controlServer,
    remoteLeases,
    // Build media jobs only in the relay-owning window, outside the listener so
    // a listener restart cannot interrupt a render.
    () =>
      new RemoteMediaJobs({
        getConfig,
        root: path.join(storagePath, 'remote-media'),
        secrets: context.secrets,
        ...(sdServers ? { sdServers: () => sdServers.handles() } : {}),
      }),
  );
  activeTailnetServices = tailnetServices;

  // ── KeepUndo CodeLens + Diff Decorations ─────────────────────────────────
  const { diffDecorations, codeLensProvider } = setupKeepUndo(context, () =>
    requireSidebarProvider(),
  );

  // ── Workspace bootstrap: session migration (v2) + FORGE.md auto-create ──
  await bootstrapWorkspace(context, workspaceRoot, config, activeConfigPath, getConfig);

  // ── Sidebar ───────────────────────────────────────────────────────────────
  const forgeLoader = createForgeInstructionsLoader();
  if (forgeLoader) context.subscriptions.push(forgeLoader);
  const sessionTimeBarRef: { current?: SessionTimeStatusBar } = {};
  const activeTurnModels = new Map<string, string>();
  const sidebarProvider = new SidebarProvider({
    extensionUri: context.extensionUri,
    pool,
    config,
    checkpoints,
    toolRegistry,
    indexManager,
    questions: userQuestions,
    notifications: userNotifications,
    workspaceState: context.workspaceState,
    codeLens: codeLensProvider,
    diffDecorations,
    templateEngine,
    events: buildStatusBarTurnEvents({
      statusBar,
      pool,
      userNotifications,
      activeTurnModels,
      followSessionTime: (conversationId) => sessionTimeBarRef.current?.follow(conversationId),
      refreshSessionTime: () => sessionTimeBarRef.current?.refresh(),
    }),
    forgeLoader,
    secrets: context.secrets,
    workspaceRoot,
    getConfigPath: () => activeConfigPath,
    cliSessions,
    attachmentStore: chatAttachments,
    historyArchive: HistoryArchive.inStorageDir(context.storageUri?.fsPath, workspaceRoot),
    jobsStore,
    globalState: context.globalState,
  });
  sidebarProviderRef.current = sidebarProvider;
  context.subscriptions.push({
    dispose: () =>
      logDetachedRejection(sidebarProvider.dispose(), 'extension: dispose the sidebar provider'),
  });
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
  wireRemoteStarter(() => config, activeTurnModels);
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
  // Persistent agent jobs (B1). Runs in whichever window wins the
  // `jobs-scheduler` lease; a no-op when `jobs.enabled` is false.
  const agentBridge = activateAgentBridge({
    context,
    getConfig,
    workspaceRoot,
    sidebar: sidebarProvider,
    checkpoints,
    controlServer,
  });
  const jobsSetup = setupJobs(context, () => config, workspaceId, sidebarProvider, jobsStore, pool);
  const createRemoteRuntime = (): Promise<RemoteRuntime> =>
    setupRemoteRuntime(context, {
      workspaceRoot,
      workspaceId,
      configPath: activeConfigPath,
      isModelLoaded: (modelName) => pool.isLoaded(modelName),
      getConfig: () => config,
      setConfig: (next) => {
        config = next;
      },
      sidebarProvider,
      jobStore: jobsStore,
    });
  const lazyRemoteRuntime = createLazyRemoteRuntime(createRemoteRuntime, (runtime) => {
    activeRemoteRuntime = runtime;
  });
  const ensureRemoteRuntime = lazyRemoteRuntime.ensure;
  registerRemoteCommands(context, ensureRemoteRuntime, getConfig, activeConfigPath);
  if (config.remote?.enabled === true) await ensureRemoteRuntime();
  sidebarProvider.startConversationRetention();
  // Resume human-only wizard steps recorded for this start; setup mode returns
  // earlier, so a marker is consumed only after config loads.
  void openPendingLocalSetup(context.globalState, sidebarProvider.getHostFacade()).catch(
    (error: unknown) => {
      const message = `Could not open the setup chat: ${error instanceof Error ? error.message : String(error)}`;
      log.error(message, error);
      void vscode.window.showErrorMessage(message);
    },
  );
  const sessionTimeBar = new SessionTimeStatusBar((followed) =>
    sidebarProvider.getSessionMetrics(followed),
  );
  sessionTimeBarRef.current = sessionTimeBar;
  context.subscriptions.push(sessionTimeBar);
  // Contributed in package.json since the setting was added, but read by
  // nothing until now -- unticking the box changed no behaviour. Same shape as
  // the `forge.logLevel` gap fixed in 0.13.0. Note the section prefix: the key
  // asked for here is the remainder after 'forge.'.
  const retainSidebarContext = vscode.workspace
    .getConfiguration('forge')
    .get<boolean>('sidebar.retainContextWhenHidden', true);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SidebarProvider.viewId, sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: retainSidebarContext },
    }),
    watchWorkspaceFolders(workspaceRoot, () => sidebarProvider.postWorkspaceInfo()),
  );
  registerIndexWatchers(context, indexManager);

  log.info('[Forge] backend will start on first prompt');
  statusBar.setStopped(config.active_model);
  const serverLogs = new ServerLogFollowers();
  serverLogs.apply(config);
  context.subscriptions.push(serverLogs);

  context.subscriptions.push(
    watchForgeConfig({
      configPath: activeConfigPath,
      getConfig: () => config,
      onReloaded: (next) => {
        config = next;
        if (config.log_level) log.setLevel(config.log_level);
        templateEngine?.reload(config.templates_dir ? [config.templates_dir] : []);
        sidebarProvider.applyForgeConfig(config);
        // pool.applyForgeConfig is called inside sidebarProvider.applyForgeConfig
        wiredControlServer.applyConfig();
        // Disabling the starter closes the listener and releases every lease.
        tailnetServices.applyConfig();
        agentBridge.applyConfig();
        statusBar.setStopped(config.active_model);
        serverLogs.apply(config);
        sdServers?.applyForgeConfig(config);
        ModelManagerPanel.current?.refresh();
        // A reload can disable jobs (delete the recurring wake task) or change
        // a schedule (re-register it). Reconcile either way.
        jobsSetup?.onConfigReloaded();
        lazyRemoteRuntime.onConfigReloaded(config, (err) => {
          getLogger().error(`[remote] start failed: ${err.message}`);
          void vscode.window.showErrorMessage(`Forge remote failed to reload: ${err.message}`);
        });
      },
    }),
  );

  registerActivationCommands(context, {
    backend: pool,
    sidebar: sidebarProvider,
    statusBar,
    getConfig: () => config,
    configPath: activeConfigPath,
    setConfig: (next) => {
      config = next;
    },
    controlServer,
  });
  registerExternalModelLifecycleLease(context, backendSetup);

  log.info('Forge activated');
}

export async function deactivate(): Promise<void> {
  await backgroundExecutionManager.dispose();
  // Before `stopOnExit`: an in-flight ensure must not race the exit, and
  // releasing the leases here is what lets the last-window stop see them idle.
  const tailnetServices = activeTailnetServices;
  activeTailnetServices = undefined;
  tailnetServices?.dispose();
  // Release desktop-model leases best-effort; TTL handles misses, and shutdown
  // must not wait on a desktop that may be asleep.
  await releaseRemoteStarterLeases();
  await deactivateExternalModelLifecycle();
  disposeServerChannel();
  await closeBrowserSessionOnShutdown((err) => getLogger().error('browser close failed', err));
  const desktopDriver = getDesktopDriver();
  await desktopDriver.dispose().catch((e) => getLogger().error('desktop dispose', e));
  flushPendingModelUsage();
  // The edit-diagnostics observer is installed lazily by the first edit, not by
  // activate, so it is not on `context.subscriptions`; an edit still waiting for
  // its report when the window closed left the host calling into a dead
  // extension. Same for the language-served clearing listener, which keeps no
  // handle to its disposer.
  disposeDiagnosticsSource();
  await activeRemoteRuntime?.dispose();
  activeRemoteRuntime = undefined;
}
