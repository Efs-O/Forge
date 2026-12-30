import * as vscode from 'vscode';
import type { SidebarProvider } from './sidebar/SidebarProvider';
import { disposeServerChannel } from './backend/DirectBackend';
import type { TailnetServicesWiring } from './vscode/tailnetServicesSetup';
import { releaseRemoteStarterLeases } from './llm/RemoteStarterClient';
import { openPendingLocalSetup } from './sidebar/localSetupChat';
import { createLazyRemoteRuntime, setupRemoteRuntime } from './vscode/remoteRuntimeSetup';
import { registerRemoteCommands } from './vscode/remoteCommands';
import { ExfilTaintStore } from './tools/exfilTaint';
import { LazyToolGroupState } from './tools/lazyToolGroups';
import { registerAgentSetupCommand } from './vscode/agentSetupCommand';
import { bootstrapAndStart, type ConfigBootstrap } from './vscode/configBootstrap';
import {
  createWorkspaceConfigTrust,
  workspaceForgeDirOf,
  type WorkspaceConfigTrust,
} from './vscode/workspaceConfigTrustPrompt';
import { bootstrapWorkspace } from './vscode/workspaceBootstrap';
import type { ForgeConfig } from './config/types';
import { initLogger, getLogger } from './util/logger';
import { setRenameContentionListener } from './util/atomicWrite';
import { startEventLoopStallMonitor } from './util/eventLoopStallMonitor';
import { closeBrowserSessionOnShutdown } from './tools/browser/BrowserSessionManager';
import { getDesktopDriver } from './tools/desktop/PowerShellDesktopDriver';
import { BackendStatusBar } from './vscode/BackendStatusBar';
import type { SessionTimeStatusBar } from './vscode/SessionTimeStatusBar';
import { flushPendingModelUsage } from './sidebar/modelManager/usageTracker';
import { backgroundExecutionManager } from './tools/BackgroundExecutionManager';
import { backgroundRegistry } from './tools/backgroundRegistry';
import { sweepShellOutput } from './tools/shellOutput';
import { disposeDiagnosticsSource } from './tools/editDiagnosticsSource';
import type { RemoteRuntime } from './remote/RemoteRuntime';
import { pruneRequestDumps, requestDumpsDirectory } from './sessions/requestDump';
import { deactivateExternalModelLifecycle } from './vscode/backendPoolSetup';
import { setupKeepUndo } from './vscode/keepUndoSetup';
import {
  initializeMemoriesAndTemplates,
  wireCoreSubsystems,
  wireRuntimeAndWatchers,
  wireSidebarLifecycle,
} from './vscode/extensionActivation';
import { SharedWhisperRunnerService } from './voice/SharedWhisperRunner';

// composition-root handle: activate() builds it, deactivate() disposes it.
let activeRemoteRuntime: RemoteRuntime | undefined;
/** Kept for `deactivate()`, which closes the starter BEFORE `stopOnExit`. */
// composition-root handle: activate() builds it, deactivate() disposes it.
let activeTailnetServices: TailnetServicesWiring | undefined;

async function prepareActivationEnvironment(context: vscode.ExtensionContext) {
  initLogger(context);
  const log = getLogger();
  log.info(`Forge activating (v${context.extension.packageJSON.version})`);
  setRenameContentionListener((message) => log.warn(message));
  // Logs `[event-loop] blocked` when this host's loop is held (a stream cut-off
  // can be read against it). Disposed with the other subscriptions.
  context.subscriptions.push(startEventLoopStallMonitor());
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
  return log;
}

async function activateRemoteAndRetention(params: {
  context: vscode.ExtensionContext;
  config: ForgeConfig;
  getConfig: () => ForgeConfig;
  setConfig: (next: ForgeConfig) => void;
  activeConfigPath: string;
  sidebarProvider: SidebarProvider;
  workspaceRoot: string;
  workspaceId: string;
  jobsStore: ReturnType<typeof wireCoreSubsystems>['toolSetup']['jobsStore'];
  isModelLoaded: (modelName: string) => boolean;
  sharedWhisperRunner: SharedWhisperRunnerService;
}) {
  const {
    context,
    config,
    getConfig,
    setConfig,
    activeConfigPath,
    sidebarProvider,
    workspaceRoot,
    workspaceId,
    jobsStore,
    isModelLoaded,
    sharedWhisperRunner,
  } = params;
  const log = getLogger();
  const createRemoteRuntime = (): Promise<RemoteRuntime> =>
    setupRemoteRuntime(context, {
      workspaceRoot,
      workspaceId,
      configPath: activeConfigPath,
      isModelLoaded,
      getConfig,
      setConfig,
      sidebarProvider,
      jobStore: jobsStore,
      sharedWhisperRunner,
    });
  const lazyRemoteRuntime = createLazyRemoteRuntime(createRemoteRuntime, (runtime) => {
    activeRemoteRuntime = runtime;
  });
  const ensureRemoteRuntime = lazyRemoteRuntime.ensure;
  registerRemoteCommands(context, ensureRemoteRuntime, getConfig, activeConfigPath);
  if (config.remote?.enabled === true) await ensureRemoteRuntime();
  sidebarProvider.startConversationRetention();
  void openPendingLocalSetup(context.globalState, sidebarProvider.getHostFacade()).catch(
    (error: unknown) => {
      const message = `Could not open the setup chat: ${error instanceof Error ? error.message : String(error)}`;
      log.error(message, error);
      void vscode.window.showErrorMessage(message);
    },
  );
  return lazyRemoteRuntime;
}

function requireSidebarProviderFrom(ref: { current?: SidebarProvider }): SidebarProvider {
  const provider = ref.current;
  if (!provider) throw new Error('Forge: the sidebar provider has not been created yet.');
  return provider;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = await prepareActivationEnvironment(context);
  // Models with a turn running now: the sidebar's status feeds it, the Monitor reads it.
  // Owned by this activation, so a deactivate does not leave it behind.
  const activeTurnModels = new Map<string, string>();

  const storagePath = context.globalStorageUri.fsPath;
  const statusBar = new BackendStatusBar();
  context.subscriptions.push(statusBar);

  const configTrust = createWorkspaceConfigTrust(context, workspaceForgeDirOf());
  registerAgentSetupCommand(context);
  // Resolves promptly. A held config starts Forge later, once it loads in this window.
  await bootstrapAndStart(
    context,
    statusBar,
    storagePath,
    configTrust,
    (bootstrapped) =>
      startForge({
        context,
        log,
        statusBar,
        storagePath,
        configTrust,
        activeTurnModels,
        bootstrapped,
      }),
    undefined,
    pruneRequestDumpsAtActivation,
  );
}

/**
 * Prunes request dumps once per activation, to the window's record cap. With no loaded
 * config (none found, held for trust, or broken) the default cap applies, so a held
 * workspace config never skips the prune. A held config that loads later does not prune again.
 */
function pruneRequestDumpsAtActivation(config: ForgeConfig | undefined): void {
  const pruneOptions = config?.record_requests
    ? { maxBytes: config.record_requests.max_mb * 1024 * 1024 }
    : {};
  void pruneRequestDumps(requestDumpsDirectory(), pruneOptions).catch((error: unknown) =>
    getLogger().warn(
      `[requestDump] activation prune failed: ${error instanceof Error ? error.message : String(error)}`,
    ),
  );
}

async function startForge(params: {
  context: vscode.ExtensionContext;
  log: ReturnType<typeof getLogger>;
  statusBar: BackendStatusBar;
  storagePath: string;
  configTrust: WorkspaceConfigTrust;
  activeTurnModels: Map<string, string>;
  bootstrapped: ConfigBootstrap;
}): Promise<void> {
  const { context, log, statusBar, storagePath, configTrust, activeTurnModels, bootstrapped } =
    params;
  const activeConfigPath = bootstrapped.configPath;
  let config: ForgeConfig = bootstrapped.config;
  const getConfig = () => config;
  const setConfig = (next: ForgeConfig) => (config = next);
  const templateEngine = await initializeMemoriesAndTemplates(
    context,
    activeConfigPath,
    config,
    getConfig,
  );

  const sidebarProviderRef: { current?: SidebarProvider } = {};
  // Activation builds the provider below; every reader here runs after that, so
  // a missing provider is a wiring bug and names itself instead of throwing a
  // TypeError from the first method call.
  const requireSidebarProvider = () => requireSidebarProviderFrom(sidebarProviderRef);
  const exfilTaint = new ExfilTaintStore();
  const lazyToolGroups = new LazyToolGroupState();
  const {
    backendSetup,
    toolSetup,
    checkpoints,
    wiredControlServer,
    recoverPendingReplies,
    tailnetServices,
  } = wireCoreSubsystems({
    context,
    config,
    getConfig,
    activeConfigPath,
    storagePath,
    templateEngine,
    exfilTaint,
    lazyToolGroups,
    requireSidebarProvider,
    getRemoteRuntime: () => activeRemoteRuntime,
  });
  activeTailnetServices = tailnetServices;

  // ── KeepUndo CodeLens + Diff Decorations ─────────────────────────────────
  const { diffDecorations, codeLensProvider } = setupKeepUndo(context, requireSidebarProvider);

  // ── Workspace bootstrap: session migration (v2) + FORGE.md auto-create ──
  await bootstrapWorkspace(context, toolSetup.workspaceRoot, config, activeConfigPath, getConfig);

  // ── Sidebar ───────────────────────────────────────────────────────────────
  const sharedWhisperRunner = new SharedWhisperRunnerService();
  const sessionTimeBarRef: { current?: SessionTimeStatusBar } = {};
  const sidebarProvider = wireSidebarLifecycle({
    activeTurnModels,
    context,
    config,
    getConfig,
    activeConfigPath,
    templateEngine,
    statusBar,
    backendSetup,
    toolSetup,
    checkpoints,
    codeLensProvider,
    diffDecorations,
    sessionTimeBarRef,
    recoverPendingReplies,
    sharedWhisperRunner,
  });
  sidebarProviderRef.current = sidebarProvider;
  const lazyRemoteRuntime = await activateRemoteAndRetention({
    context,
    config,
    getConfig,
    setConfig,
    activeConfigPath,
    sidebarProvider,
    workspaceRoot: toolSetup.workspaceRoot,
    workspaceId: toolSetup.workspaceId,
    jobsStore: toolSetup.jobsStore,
    isModelLoaded: (modelName) => backendSetup.pool.isLoaded(modelName),
    sharedWhisperRunner,
  });

  wireRuntimeAndWatchers({
    activeTurnModels,
    context,
    configTrust,
    getConfig,
    setConfig,
    activeConfigPath,
    statusBar,
    templateEngine,
    sidebarProvider,
    checkpoints,
    wiredControlServer,
    tailnetServices,
    lazyRemoteRuntime,
    backendSetup,
    toolSetup,
    sessionTimeBarRef,
  });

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
