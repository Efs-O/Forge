import * as path from 'path';
import * as vscode from 'vscode';
import { SidebarProvider } from '../sidebar/SidebarProvider';
import { watchWorkspaceFolders } from '../sidebar/workspaceInfo';
import { errorMessage } from '../util/describeError';
import { getLogger } from '../util/logger';
import type { RemoteRuntime } from '../remote/RemoteRuntime';
import { type createLazyRemoteRuntime, reportRemoteStartFailure } from './remoteRuntimeSetup';
import { setupJobs } from './jobsSetup';
import { registerExternalModelLifecycleLease, setupBackendPool } from './backendPoolSetup';
import { registerActivationCommands } from './commandRegistrationSetup';
import { setupToolActivation } from './toolActivationSetup';
import { wireControlServer } from './controlServerSetup';
import type { ExfilTaintStore } from '../tools/exfilTaint';
import type { LazyToolGroupState } from '../tools/lazyToolGroups';
import { MemoryStore, memoryFolderFor, attachMemoryStore } from '../memory/memoryStore';

import type { SelfWindow } from '../agentMesh/bus/selfWindow';
import type { TailnetServicesWiring } from './tailnetServicesSetup';
import { wireTailnetServices } from './tailnetServicesSetup';
import { RemoteMediaJobs } from '../media/remoteMediaJobs';
import { activateAgentBridge } from './agentBridgeActivation';
import type { ControlServer } from '../backend/ControlServer';
import { configureRemoteWindowRoute } from '../llm/RemoteWindowRoute';
import { thisWindowHostedElsewhere } from './remoteWindowKind';
import { registerIndexWatchers } from './indexWatchers';
import type { ForgeConfig } from '../config/types';
import { createCheckpointStack } from './checkpointSetup';
import { watchForgeConfig } from './configReload';
import type { WorkspaceConfigTrust } from './workspaceConfigTrustPrompt';
import { TemplateEngine } from '../llm/TemplateEngine';
import { BackendStatusBar } from './BackendStatusBar';
import { SessionTimeStatusBar } from './SessionTimeStatusBar';
import { ModelManagerPanel } from '../sidebar/modelManager/ModelManagerPanel';
import { wireSidebarLifecycle } from './sidebarActivation';

export { wireSidebarLifecycle };

export async function initializeMemoriesAndTemplates(
  context: vscode.ExtensionContext,
  activeConfigPath: string,
  config: ForgeConfig,
  getConfig: () => ForgeConfig,
): Promise<TemplateEngine | undefined> {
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
  configureRemoteWindowRoute(thisWindowHostedElsewhere(), getConfig);

  // ── Template engine (v0.8) ────────────────────────────────────────────────
  const builtinDir = path.join(context.extensionPath, 'config', 'templates', 'builtin');
  const userDirs = config.templates_dir ? [config.templates_dir] : [];
  try {
    return new TemplateEngine(builtinDir, userDirs);
  } catch (err) {
    getLogger().warn(
      `[TemplateEngine] init failed; prompt-based turns will report the setup error: ${errorMessage(err)}`,
    );
    return undefined;
  }
}

export function wireCoreSubsystems(params: {
  context: vscode.ExtensionContext;
  config: ForgeConfig;
  getConfig: () => ForgeConfig;
  activeConfigPath: string;
  storagePath: string;
  templateEngine: TemplateEngine | undefined;
  exfilTaint: ExfilTaintStore;
  lazyToolGroups: LazyToolGroupState;
  requireSidebarProvider: () => SidebarProvider;
  getRemoteRuntime: () => RemoteRuntime | undefined;
}) {
  const {
    context,
    config,
    getConfig,
    activeConfigPath,
    storagePath,
    templateEngine,
    exfilTaint,
    lazyToolGroups,
    requireSidebarProvider,
    getRemoteRuntime,
  } = params;
  const log = getLogger();
  // ── Backend pool ──────────────────────────────────────────────────────────
  // Created before the tool registry so the media tools' unload path and
  // `shell`'s running-backend view can be injected.
  const backendSetup = setupBackendPool(context, config, getConfig);
  const { pool, externalServers, sharedRegistry, remoteLeases } = backendSetup;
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
    getConfig,
    activeConfigPath,
    templateEngine,
    pool,
    getSidebarProvider: requireSidebarProvider,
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
  const { workspaceRoot, sdServers } = toolSetup;
  const checkpoints = createCheckpointStack(context);

  const wiredControlServer = wireControlServer({
    context,
    pool,
    getConfig,
    workspaceRoot,
    getSidebarProvider: requireSidebarProvider,
    getRemoteRuntime,
    selfWindow: selfWindowRef,
  });
  const { controlServer, recoverPendingReplies } = wiredControlServer;
  controlServerRef.current = controlServer;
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
  return {
    backendSetup,
    toolSetup,
    checkpoints,
    wiredControlServer,
    controlServer,
    recoverPendingReplies,
    tailnetServices,
  };
}

export function wireRuntimeAndWatchers(params: {
  context: vscode.ExtensionContext;
  configTrust: WorkspaceConfigTrust;
  getConfig: () => ForgeConfig;
  setConfig: (next: ForgeConfig) => void;
  activeConfigPath: string;
  statusBar: BackendStatusBar;
  templateEngine: TemplateEngine | undefined;
  sidebarProvider: SidebarProvider;
  checkpoints: ReturnType<typeof createCheckpointStack>;
  wiredControlServer: ReturnType<typeof wireControlServer>;
  tailnetServices: TailnetServicesWiring;
  lazyRemoteRuntime: ReturnType<typeof createLazyRemoteRuntime>;
  backendSetup: ReturnType<typeof setupBackendPool>;
  toolSetup: ReturnType<typeof setupToolActivation>;
  sessionTimeBarRef: { current?: SessionTimeStatusBar };
  activeTurnModels: Map<string, string>;
}): void {
  const { agentBridge, jobsSetup } = wireRuntimeServices({
    context: params.context,
    getConfig: params.getConfig,
    sidebarProvider: params.sidebarProvider,
    checkpoints: params.checkpoints,
    controlServer: params.wiredControlServer.controlServer,
    backendSetup: params.backendSetup,
    toolSetup: params.toolSetup,
    sessionTimeBarRef: params.sessionTimeBarRef,
  });
  registerConfigWatcherAndCommands({
    configTrust: params.configTrust,
    context: params.context,
    getConfig: params.getConfig,
    setConfig: params.setConfig,
    activeConfigPath: params.activeConfigPath,
    statusBar: params.statusBar,
    templateEngine: params.templateEngine,
    sidebarProvider: params.sidebarProvider,
    wiredControlServer: params.wiredControlServer,
    tailnetServices: params.tailnetServices,
    agentBridge,
    jobsSetup,
    lazyRemoteRuntime: params.lazyRemoteRuntime,
    sdServers: params.toolSetup.sdServers,
    backendSetup: params.backendSetup,
    activeTurnModels: params.activeTurnModels,
  });
}

function wireRuntimeServices(params: {
  context: vscode.ExtensionContext;
  getConfig: () => ForgeConfig;
  sidebarProvider: SidebarProvider;
  checkpoints: ReturnType<typeof createCheckpointStack>;
  controlServer: ControlServer;
  backendSetup: ReturnType<typeof setupBackendPool>;
  toolSetup: ReturnType<typeof setupToolActivation>;
  sessionTimeBarRef: { current?: SessionTimeStatusBar };
}) {
  const {
    context,
    getConfig,
    sidebarProvider,
    checkpoints,
    controlServer,
    backendSetup,
    toolSetup,
    sessionTimeBarRef,
  } = params;
  const { workspaceRoot, workspaceId, jobsStore, indexManager } = toolSetup;
  const agentBridge = activateAgentBridge({
    context,
    getConfig,
    workspaceRoot,
    sidebar: sidebarProvider,
    checkpoints,
    controlServer,
  });
  const jobsSetup = setupJobs(
    context,
    getConfig,
    workspaceId,
    sidebarProvider,
    jobsStore,
    backendSetup.pool,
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
  return { agentBridge, jobsSetup };
}

function registerConfigWatcherAndCommands(params: {
  context: vscode.ExtensionContext;
  configTrust: WorkspaceConfigTrust;
  getConfig: () => ForgeConfig;
  setConfig: (next: ForgeConfig) => void;
  activeConfigPath: string;
  statusBar: BackendStatusBar;
  templateEngine: TemplateEngine | undefined;
  sidebarProvider: SidebarProvider;
  wiredControlServer: ReturnType<typeof wireControlServer>;
  tailnetServices: TailnetServicesWiring;
  agentBridge: ReturnType<typeof activateAgentBridge>;
  jobsSetup: ReturnType<typeof setupJobs>;
  lazyRemoteRuntime: ReturnType<typeof createLazyRemoteRuntime>;
  sdServers: ReturnType<typeof setupToolActivation>['sdServers'];
  backendSetup: ReturnType<typeof setupBackendPool>;
  activeTurnModels: Map<string, string>;
}): void {
  const {
    configTrust,
    context,
    getConfig,
    setConfig,
    activeConfigPath,
    statusBar,
    templateEngine,
    sidebarProvider,
    wiredControlServer,
    tailnetServices,
    agentBridge,
    jobsSetup,
    lazyRemoteRuntime,
    sdServers,
    backendSetup,
    activeTurnModels,
  } = params;
  const log = getLogger();
  const initialConfig = getConfig();
  // The registry the sidebar was handed at construction: this starts it
  // following and disposes it with the window, and never builds a second one.
  const { serverLogs } = backendSetup;
  log.info('[Forge] backend will start on first prompt');
  statusBar.setStopped(initialConfig.active_model);
  serverLogs.apply(initialConfig);
  context.subscriptions.push(serverLogs);

  context.subscriptions.push(
    watchForgeConfig({
      configPath: activeConfigPath,
      configTrust,
      getConfig,
      onReloaded: (next) => {
        setConfig(next);
        if (next.log_level) log.setLevel(next.log_level);
        templateEngine?.reload(next.templates_dir ? [next.templates_dir] : []);
        sidebarProvider.applyForgeConfig(next);
        // pool.applyForgeConfig is called inside sidebarProvider.applyForgeConfig
        wiredControlServer.applyConfig();
        // Disabling the starter closes the listener and releases every lease.
        tailnetServices.applyConfig();
        agentBridge.applyConfig();
        statusBar.setStopped(next.active_model);
        serverLogs.apply(next);
        sdServers?.applyForgeConfig(next);
        ModelManagerPanel.current?.refresh();
        // A reload can disable jobs (delete the recurring wake task) or change
        // a schedule (re-register it). Reconcile either way.
        jobsSetup?.onConfigReloaded();
        lazyRemoteRuntime.onConfigReloaded(next, (err) => {
          reportRemoteStartFailure(err, 'reload');
        });
      },
    }),
  );

  registerActivationCommands(context, {
    backend: backendSetup.pool,
    sidebar: sidebarProvider,
    statusBar,
    getConfig,
    configPath: activeConfigPath,
    setConfig,
    controlServer: wiredControlServer.controlServer,
    getActiveTurnModels: () => activeTurnModels,
  });
  registerExternalModelLifecycleLease(context, backendSetup);
}
