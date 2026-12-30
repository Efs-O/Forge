import * as path from 'path';
import * as vscode from 'vscode';
import { errorMessage } from '../util/describeError';
import { executeWindowReloadCommand } from './windowReload';
import type { ForgeConfig } from '../config/types';
import { loadConfig } from '../config/ConfigLoader';
import { workspaceConfigTrustSource, workspaceForgeDirOf } from './workspaceConfigTrustPrompt';
import { updateForgeKeyFile } from '../config/ConfigWriter';
import { getHostIdentity } from '../agentMesh/state/hostIdentity';
import { RemoteRuntime } from '../remote/RemoteRuntime';
import type { SharedWhisperRunnerService } from '../voice/SharedWhisperRunner';
import { RemoteSetupIncompleteError } from '../remote/RemoteStartRetry';
import { currentWorkspaceIdentity, workspaceAliases } from '../remote/remoteControllerOptions';
import {
  createRemoteWindowSurface,
  publishWindowRecord,
  removeWindowRecord,
  windowDirectory,
  ownWindowId,
  type RemoteWindowRecord,
} from '../remote/RemoteWindowRegistry';
import { RemoteWindowsProbe } from '../remote/RemoteWindowsProbe';
import { TelegramChannel, TELEGRAM_BOT_TOKEN_SECRET } from '../remote/TelegramChannel';
import { thisWindowHostedElsewhere } from './remoteWindowKind';
import { startWakeRelay } from './wakeRelaySetup';
import type { JobStore } from '../jobs/JobStore';
import type { SidebarProvider } from '../sidebar/SidebarProvider';
import { getLogger } from '../util/logger';
import { consumeClaudeReopen } from '../agentMesh/bus/claudeReopen';
import {
  clearOwnReloadReservation,
  reloadForTelegram,
  writeReloadReservation,
} from '../remote/remoteReloadReservation';
import { logDetachedRejection } from '../util/detachedPromise';
import { FileLeaseHeldError } from '../util/FileLease';
import { showTransientNotice } from './transientNotice';

const log = getLogger();
const RELOAD_NOTICE_KEY = 'forge.remote.telegramReloadNotice';

/**
 * Report a remote start or reload that did not happen, from the two places
 * that can fail this way (the first start here, a config reload in
 * `extensionActivation.ts` — the placement of the second call is pinned by a
 * test, so a site cannot quietly move back to its own popup).
 *
 * A refused lease is not a failure: another window already serves Telegram, and
 * two windows are a normal setup. That one gets a notice that closes itself
 * after 10 s and never reaches the bell list. Everything else — no bot token, a
 * network failure, a reload reservation, a stale lease that could not be
 * reclaimed — is still the red error it has always been, with the same text.
 */
export function reportRemoteStartFailure(err: unknown, verb: 'start' | 'reload'): void {
  if (err instanceof FileLeaseHeldError) {
    log.info('[remote] Telegram is connected in another Forge window');
    showTransientNotice('Telegram stays connected in the other Forge window.');
    return;
  }
  const message = errorMessage(err);
  log.error(`[remote] start failed: ${message}`);
  void vscode.window.showErrorMessage(`Forge remote failed to ${verb}: ${message}`);
}

/** Hold the remote runtime until the remote flag is enabled. A failed create
 *  clears the hold so a later config reload can retry. */
export function createLazyRemoteRuntime(
  create: () => Promise<RemoteRuntime>,
  onActive: (runtime: RemoteRuntime) => void,
): {
  ensure(): Promise<RemoteRuntime>;
  onConfigReloaded(config: ForgeConfig, report: (error: Error) => void): void;
} {
  let runtimePromise: Promise<RemoteRuntime> | undefined;
  const ensure = (): Promise<RemoteRuntime> => {
    runtimePromise ??= create()
      .then((runtime) => {
        onActive(runtime);
        return runtime;
      })
      .catch((error: unknown) => {
        runtimePromise = undefined;
        throw error;
      });
    return runtimePromise;
  };

  return {
    ensure,
    onConfigReloaded: (config, report) => {
      if (config.remote?.enabled === true && !runtimePromise) {
        void ensure().catch((error: Error) => report(error));
      } else if (runtimePromise) {
        void runtimePromise.then((runtime) => runtime.applyConfig(config)).catch(report);
      }
    },
  };
}

/**
 * Build and start the remote runtime: the channel factories (Telegram from
 * SecretStorage), the config setters, the wake relay,
 * the initial applyConfig, and the remote command registrations. Returns the
 * runtime so the caller (activate) can assign the module-level
 * `activeRemoteRuntime` (deactivate reads it) and wire `onReloaded`.
 *
 * The config setters reassign the outer `let config` through `setConfig` (the
 * same pattern `registerNativeCommands` uses) and apply the reloaded config to
 * the local runtime reference. `publishRemoteStatus` is referenced by
 * `onStatusChanged` before its `const` line, matching the original order: the
 * callback is only invoked later, once the `const` is initialized.
 */
function createReloadNoticeDelivery(
  context: vscode.ExtensionContext,
  getRuntime: () => RemoteRuntime,
): () => Promise<void> {
  let reloadNotice = context.workspaceState.get<{ chatId: string; expiresAt: number }>(
    RELOAD_NOTICE_KEY,
  );
  return async (): Promise<void> => {
    const notice = reloadNotice;
    if (!notice) return;
    const runtime = getRuntime();
    const expired = notice.expiresAt <= Date.now();
    if (!expired && !runtime.activeTransports().includes('telegram')) return;
    reloadNotice = undefined;
    try {
      // A lost Telegram response can still mean delivery. Consume before sending.
      await context.workspaceState.update(RELOAD_NOTICE_KEY, undefined);
      if (!expired) await runtime.sendTelegramReloadNotice(notice.chatId);
    } catch (error) {
      log.warn(`[remote] Telegram reload notice failed: ${String(error)}`);
    }
  };
}

function buildTelegramChannelFactory(secrets: vscode.SecretStorage) {
  return async (
    cursor: Parameters<
      NonNullable<
        NonNullable<ConstructorParameters<typeof RemoteRuntime>[0]['channelFactories']>['telegram']
      >
    >[0],
  ) => {
    const token = await secrets.get(TELEGRAM_BOT_TOKEN_SECRET);
    if (!token) {
      throw new RemoteSetupIncompleteError(
        'Telegram is enabled but no bot token is stored. Run “Forge: Set Telegram Bot Token”.',
      );
    }
    return new TelegramChannel({
      token,
      ...cursor,
      onError: (message) => void vscode.window.showErrorMessage(message),
    });
  };
}

function buildReloadWindowHandler(context: vscode.ExtensionContext, workspaceId: string) {
  return async (telegramChatId?: string): Promise<void> => {
    await reloadForTelegram({
      ...(telegramChatId ? { telegramChatId } : {}),
      setReloadNotice: async (chatId, expiresAt) =>
        context.workspaceState.update(RELOAD_NOTICE_KEY, { chatId, expiresAt }),
      clearReloadNotice: async () => context.workspaceState.update(RELOAD_NOTICE_KEY, undefined),
      writeReservation: () =>
        writeReloadReservation(
          path.join(context.globalStorageUri.fsPath, 'remote-leases'),
          'telegram',
          workspaceId,
        ),
      clearReservation: () =>
        clearOwnReloadReservation(
          path.join(context.globalStorageUri.fsPath, 'remote-leases'),
          'telegram',
          workspaceId,
        ),
      executeWindowReloadCommand,
      log,
      showErrorMessage: (message) => void vscode.window.showErrorMessage(message),
    });
  };
}

function createWindowRecordPublisher(params: {
  windowsDirectory: string;
  workspaceId: string;
  workspaceRoot: string;
  windowId: string;
  getConfig: () => ForgeConfig;
  getRuntime: () => RemoteRuntime;
}) {
  const { windowsDirectory, workspaceId, workspaceRoot, windowId, getConfig, getRuntime } = params;
  return async (): Promise<void> => {
    const identity = currentWorkspaceIdentity(
      workspaceAliases(getConfig(), workspaceRoot || undefined),
      workspaceId,
      workspaceRoot || undefined,
    );
    const record: RemoteWindowRecord = {
      windowId,
      host: getHostIdentity(),
      workspaceId,
      workspaceName: identity.name ?? (workspaceRoot ? path.basename(workspaceRoot) : 'no folder'),
      workspacePath: workspaceRoot || 'no folder',
      ...(identity.alias ? { alias: identity.alias } : {}),
      serving: getRuntime().activeTransports().length > 0,
      writtenAt: Date.now(),
    };
    try {
      await publishWindowRecord({ directory: windowsDirectory, record });
    } catch (error) {
      log.warn(
        `[remote] could not write this window's record: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
}

function buildRemoteRuntimeOptions(params: {
  context: vscode.ExtensionContext;
  deps: {
    workspaceRoot: string;
    workspaceId: string;
    configPath: string;
    isModelLoaded: (modelName: string) => boolean;
    getConfig: () => ForgeConfig;
    setConfig: (next: ForgeConfig) => void;
    sidebarProvider: SidebarProvider;
    jobStore: JobStore;
    sharedWhisperRunner: SharedWhisperRunnerService;
  };
  hostedElsewhere: string | undefined;
  windowsDirectory: string;
  windowsProbe: RemoteWindowsProbe;
  getRuntime: () => RemoteRuntime;
  onStatusChanged: () => void;
}): ConstructorParameters<typeof RemoteRuntime>[0] {
  const {
    context,
    deps,
    hostedElsewhere,
    windowsDirectory,
    windowsProbe,
    getRuntime,
    onStatusChanged,
  } = params;
  const {
    workspaceRoot,
    workspaceId,
    configPath,
    isModelLoaded,
    sidebarProvider,
    jobStore,
    sharedWhisperRunner,
  } = deps;
  const configTrust = workspaceConfigTrustSource(context, workspaceForgeDirOf());
  const updateRemoteKeyAndReload = async (
    mutate: (doc: { setIn(path: string[], value: unknown): void }) => void,
  ) => {
    updateForgeKeyFile(configPath, 'remote', mutate);
    const next = loadConfig(path.dirname(configPath), { trust: configTrust });
    deps.setConfig(next);
    await getRuntime().applyConfig(next);
  };
  return {
    storageDirectory: context.globalStorageUri.fsPath,
    configTrust,
    ...(workspaceRoot ? { workspaceRoot } : {}),
    workspaceId,
    configPath,
    isModelLoaded,
    ...(hostedElsewhere ? { hostedElsewhere } : {}),
    host: sidebarProvider.getHostFacade(),
    secrets: context.secrets,
    // Shared job store (B3): /jobs and /job edit the same files the scheduler and manage_jobs use.
    jobStore,
    channelFactories: {
      telegram: buildTelegramChannelFactory(context.secrets),
    },
    notifyLocal: (message) => void vscode.window.showErrorMessage(message),
    setInactivityTimeout: (minutes) =>
      updateRemoteKeyAndReload((doc) =>
        doc.setIn(['remote', 'auth', 'inactivity_timeout_minutes'], minutes),
      ),
    setRateLimit: (perMinute) =>
      updateRemoteKeyAndReload((doc) => doc.setIn(['remote', 'rate_limit_per_minute'], perMinute)),
    reloadWindow: buildReloadWindowHandler(context, workspaceId),
    openWorkspace: async (directory, forceNewWindow) => {
      // `forceNewWindow` is what makes `new-window` a second window instead of
      // focusing the one that already has this folder open — and that distinction
      // is the whole feature: focusing an existing window means nothing reloads,
      // so nothing runs the claim, and the chat goes silent after "switching…".
      await vscode.commands.executeCommand(
        'vscode.openFolder',
        vscode.Uri.file(directory),
        forceNewWindow,
      );
    },
    // Read live rather than captured: the owner can change `forge.configFile`
    // without reloading, and a switch must ask what the target will load today.
    userConfigFileSetting: () =>
      vscode.workspace.getConfiguration('forge').get<string>('configFile') ?? undefined,
    confirmWhisperServerStart: async (detail) =>
      (await vscode.window.showWarningMessage(detail, { modal: true }, 'Start Whisper server')) ===
      'Start Whisper server',
    sharedWhisperRunner,
    // The phone's window list, Close button and open-window cap. The cap is read
    // live because the owner can edit config.yaml without reloading, and the
    // switch must be judged against the limit the owner set today.
    windowSurface: createRemoteWindowSurface({
      directory: windowsDirectory,
      probe: windowsProbe,
      cap: () => deps.getConfig().remote?.workspace_switch?.max_open_windows ?? 5,
      setCap: (cap) =>
        updateRemoteKeyAndReload((doc) =>
          doc.setIn(['remote', 'workspace_switch', 'max_open_windows'], cap),
        ),
      aliasesFor: () => workspaceAliases(deps.getConfig(), workspaceRoot || undefined),
    }),
    // A window closes itself: `workbench.action.closeWindow` is the same command
    // the owner would run from the palette, and only the window that read the
    // request ever runs it.
    closeWindow: async () => {
      await vscode.commands.executeCommand('workbench.action.closeWindow');
    },
    // Notebook and custom-editor documents count too: `textDocuments` misses a
    // dirty notebook, and `workbench.action.closeWindow` would hit that editor's
    // save prompt and leave the window open while the phone thinks it closed.
    hasUnsavedEditors: () =>
      vscode.workspace.textDocuments.some((document) => document.isDirty) ||
      vscode.workspace.notebookDocuments.some((notebook) => notebook.isDirty),
    onStatusChanged,
  };
}

function registerRemoteRuntimeDisposables(
  context: vscode.ExtensionContext,
  windowsProbe: RemoteWindowsProbe,
  windowsDirectory: string,
  windowId: string,
  remoteRuntime: RemoteRuntime,
): void {
  context.subscriptions.push({ dispose: () => void windowsProbe.dispose() });
  // `deactivate()` gives up this window's record: a dead owner's file is pruned
  // by the next reader anyway, but a clean close should not leave one behind for
  // that reader to discover.
  context.subscriptions.push({
    dispose: () =>
      logDetachedRejection(
        removeWindowRecord({ directory: windowsDirectory, windowId }),
        'vscode: remove the window record',
      ),
  });
  context.subscriptions.push({
    dispose: () =>
      logDetachedRejection(remoteRuntime.dispose(), 'vscode: dispose the remote runtime'),
  });
}

export async function setupRemoteRuntime(
  context: vscode.ExtensionContext,
  deps: {
    workspaceRoot: string;
    workspaceId: string;
    configPath: string;
    isModelLoaded: (modelName: string) => boolean;
    getConfig: () => ForgeConfig;
    setConfig: (next: ForgeConfig) => void;
    sidebarProvider: SidebarProvider;
    jobStore: JobStore;
    sharedWhisperRunner: SharedWhisperRunnerService;
  },
): Promise<RemoteRuntime> {
  const { workspaceRoot, workspaceId, sidebarProvider } = deps;

  // A VS Code tunnel or SSH window runs this extension host ON the desktop, but
  // its SecretStorage is the machine being typed on, which by owner rule holds
  // no bot token. The desktop's own, non-remote Forge window is the transport
  // host (LAPTOP_HEAD_PLAN.md D2), so a transport started here would only
  // collide with it — a Telegram 409, and a wake-relay port clash. A WSL,
  // container or Codespaces window is not that case: it is this computer's own,
  // or a VM with no second Forge window in it, so `remoteWindowKind.ts` counts
  // it as local and the transports still run here.
  // The reason is logged once and handed to the runtime, so every remote command
  // that would have started or paired a transport says it too.
  const hostedElsewhere = thisWindowHostedElsewhere()
    ? "Telegram and the wake relay run in the desktop's own Forge window, " +
      'not in this VS Code Remote window.'
    : undefined;
  if (hostedElsewhere) log.info(hostedElsewhere);

  // Phase 3 window files. Built here because this is the only place that knows
  // global storage, the config path and the VS Code commands the list, the Close
  // button and the cap check all need; the command layer reaches them only
  // through the controller options, so no command module touches a filesystem or
  // spawns PowerShell.
  const windowsDirectory = windowDirectory(context.globalStorageUri.fsPath);
  const windowsProbe = new RemoteWindowsProbe();
  await consumeClaudeReopen(
    context.workspaceState,
    (sessionId) =>
      vscode.env.openExternal(
        vscode.Uri.parse(
          `${vscode.env.uriScheme}://anthropic.claude-code/open?session=${sessionId}`,
        ),
      ),
    log,
  );
  const runtimeRef: { current?: RemoteRuntime } = {};
  const requireRuntime = (): RemoteRuntime => {
    if (!runtimeRef.current) throw new Error('Remote runtime not initialized.');
    return runtimeRef.current;
  };
  const deliverReloadNotice = createReloadNoticeDelivery(context, requireRuntime);
  const publishRemoteStatus = async (): Promise<void> => {
    sidebarProvider.setRemoteStatus(await requireRuntime().status());
  };
  const windowId = ownWindowId();
  const publishWindowRecordNow = createWindowRecordPublisher({
    windowsDirectory,
    workspaceId,
    workspaceRoot,
    windowId,
    getConfig: deps.getConfig,
    getRuntime: requireRuntime,
  });

  const remoteRuntime = new RemoteRuntime(
    buildRemoteRuntimeOptions({
      context,
      deps,
      hostedElsewhere,
      windowsDirectory,
      windowsProbe,
      getRuntime: requireRuntime,
      onStatusChanged: () => {
        logDetachedRejection(deliverReloadNotice(), 'vscode: deliver a reload notice');
        logDetachedRejection(publishRemoteStatus(), 'vscode: publish remote status');
        // Serving is a state change, not a heartbeat: this is the one timer that
        // moves the record's `serving` field, and it fires when transports start or
        // stop, not every tick.
        logDetachedRejection(publishWindowRecordNow(), 'vscode: publish the window record');
      },
    }),
  );
  runtimeRef.current = remoteRuntime;

  sidebarProvider.remoteEvictionQuery = (conversationId) =>
    remoteRuntime.blocksConversationEviction(conversationId);
  context.subscriptions.push(
    sidebarProvider.onActiveConversationChanged((conversationId) => {
      logDetachedRejection(
        remoteRuntime.followActiveConversation(conversationId),
        'vscode: follow active conversation',
      );
    }),
  );
  // The sessions panel's phone badge reads the same binding list the eviction
  // gate does, only for the channel instead of for "is this chat pinned". No
  // new state: the binding is created when the first inbound prompt makes the
  // chat, and this is a read of it. An unloaded store answers `undefined`, and
  // a channel the panel does not know (`fake`, anything unknown) badges nothing.
  sidebarProvider.remoteOriginQuery = (conversationId) =>
    remoteRuntime.conversationOriginChannel(conversationId);
  sidebarProvider.tellDrain.registerSource('remote', (id) => remoteRuntime.claimMidTurnTell(id));
  await startWakeRelay(context, deps.getConfig(), sidebarProvider.getHostFacade());
  await remoteRuntime.applyConfig(deps.getConfig()).catch((err) => {
    reportRemoteStartFailure(err, 'start');
  });
  await deliverReloadNotice();
  await publishRemoteStatus();
  await publishWindowRecordNow();
  registerRemoteRuntimeDisposables(
    context,
    windowsProbe,
    windowsDirectory,
    windowId,
    remoteRuntime,
  );
  return remoteRuntime;
}
