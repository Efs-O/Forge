import * as path from 'path';
import * as vscode from 'vscode';
import type { ForgeConfig } from '../config/types';
import {
  heldModelsMessage,
  loadConfigDetailed,
  findConfigPath,
  resolveExplicitConfigPath,
} from '../config/ConfigLoader';
import type { PendingTrust } from '../config/workspaceConfigTrust';
import type { WorkspaceConfigTrust } from './workspaceConfigTrustPrompt';
import { errorMessage } from '../util/describeError';
import { getLogger } from '../util/logger';
import { noticeStaleBuildOnConfigFailure } from './staleBuild';
import { registerPolicyMigrationRecovery } from './policyMigrationRecovery';
import { enterSetupMode } from '../sidebar/SetupMode';
import type { BackendStatusBar } from './BackendStatusBar';
import { defaultPolicyPath } from '../config/PolicyLoader';
import { watchForgeConfigPaths } from '../config/configWatcher';
import { SidebarProvider } from '../sidebar/SidebarProvider';
import { escapeHtml } from '../documents/markdownToHtml';
import { logDetachedRejection } from '../util/detachedPromise';

export interface ConfigBootstrap {
  config: ForgeConfig;
  configPath: string;
}

/** The workspace config was found, but every model in it is held back for the owner's
 *  decision. There is nothing to start with yet; `bootstrapAndStart` shows the reason and waits. */
interface HeldConfigBootstrap {
  configPath: string;
  pending: PendingTrust;
}

export type BootstrapOutcome = ConfigBootstrap | HeldConfigBootstrap | undefined;

/**
 * Find and load the config on first activation, with the setup-mode fallback.
 * Returns undefined when activation must stop (no config found, or a broken
 * global fallback config) — the caller returns early. Distinct from
 * configReload.ts, which owns the *reload* path, not the first load.
 */
export function bootstrapConfig(
  context: vscode.ExtensionContext,
  statusBar: BackendStatusBar,
  storagePath: string,
  configTrust: WorkspaceConfigTrust,
  policyPath: string = defaultPolicyPath(),
): BootstrapOutcome {
  const log = getLogger();
  const explicitConfig = vscode.workspace.getConfiguration('forge').get<string>('configFile');
  const configPath = findConfigPath(storagePath, explicitConfig);

  // A `forge.configFile` that resolves to nothing used to be invisible:
  // `resolveExplicitConfigPath` returns null for a missing path, and the window
  // quietly used the workspace config — or setup mode — instead. That is how a
  // setting copied onto the wrong machine sat unused for a whole session: the
  // scope was `application`, so a remote window read it from the machine being
  // typed on rather than the one being worked on. Name the setting, the value
  // and what is used instead. Once per activation: `jobsSetup.ts` repeats the
  // same lookup and stays silent on purpose, so the warning is not doubled.
  if (explicitConfig?.trim() && !resolveExplicitConfigPath(explicitConfig)) {
    const message =
      `Forge: forge.configFile is "${explicitConfig}", which is not a config.yaml ` +
      `or a folder holding one. Using ${configPath ?? 'setup mode'} instead.`;
    log.warn(message);
    void vscode.window.showWarningMessage(message);
  }

  if (!configPath) {
    enterSetupMode(
      context,
      statusBar,
      'Forge: No config found. Run the setup wizard to get started.',
    );
    return undefined;
  }

  let config: ForgeConfig;
  try {
    const loaded = loadConfigDetailed(path.dirname(configPath), {
      trust: configTrust.trust,
      policyPath,
    });
    if (loaded.config === undefined) return { configPath, pending: loaded.pendingTrust };
    config = loaded.config;
    if (loaded.pendingTrust) void configTrust.offer(path.dirname(configPath), loaded.pendingTrust);
  } catch (err) {
    const msg = errorMessage(err);
    log.error(msg);
    // A config that the installed build would accept can still fail here: this
    // window may be running last night's rules because it was never reloaded
    // after an upgrade. Say that before the user goes looking for a config error.
    noticeStaleBuildOnConfigFailure();
    // The message shown below tells the owner to run a command this window has
    // not registered, because activation stops here — so register the one they
    // were just told to run before showing the message. `policyMigrationRecovery.ts`
    // owns why it has to be this window's own config path.
    context.subscriptions.push(registerPolicyMigrationRecovery(configPath, configTrust.trust));
    // A broken global fallback config must not brick every workspace. Surface
    // the reason, then drop into setup mode rather than aborting activation.
    // For an explicit/workspace config the user is actively editing, surface a
    // hard error instead so the mistake is not masked.
    const isGlobalFallback = configPath.startsWith(storagePath);
    if (isGlobalFallback) {
      enterSetupMode(
        context,
        statusBar,
        `Forge: global config failed to load — ${msg}. Run setup or fix ${configPath}.`,
      );
    } else {
      void vscode.window.showErrorMessage(msg);
    }
    return undefined;
  }

  if (config.log_level) log.setLevel(config.log_level);
  return { config, configPath };
}

/** Asks for the held items. A decline or a dismissal shows the cause; the sidebar
 *  keeps showing it, and a later decision or edit still loads the config here. */
function askForHeldModels(held: HeldConfigBootstrap, configTrust: WorkspaceConfigTrust): void {
  const message = heldModelsMessage(held.configPath, held.pending);
  getLogger().warn(message);
  void Promise.resolve(configTrust.offer(path.dirname(held.configPath), held.pending))
    .then((trusted) => {
      if (!trusted) void vscode.window.showErrorMessage(message);
    })
    .catch((error: unknown) =>
      getLogger().error(`Forge: config trust prompt failed: ${errorMessage(error)}`),
    );
}

/** The sidebar while the config is held or broken: the reason, and nothing to chat with. */
class HeldConfigView implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;

  constructor(private message: string) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: false };
    this.render();
  }

  show(message: string): void {
    this.message = message;
    this.render();
  }

  private render(): void {
    if (!this.view) return;
    this.view.webview.html =
      '<!DOCTYPE html><html><body style="padding:20px;font-family:sans-serif;">' +
      `<p>${escapeHtml(this.message)}</p></body></html>`;
  }
}

/**
 * Every model is held back, so there is nothing to start with yet. Activation does not
 * wait for the owner: it shows the reason in the sidebar and watches config.yaml. The
 * first load that succeeds (Trust, the forget command, or an edit that removes the
 * held model) removes the sidebar and the watcher, then calls `onLoaded` in this
 * window. No window reload, so running chats and agent sessions are not stopped.
 */
function enterHeldMode(
  context: vscode.ExtensionContext,
  statusBar: BackendStatusBar,
  held: HeldConfigBootstrap,
  configTrust: WorkspaceConfigTrust,
  onLoaded: (loaded: ConfigBootstrap) => void,
): void {
  const folder = path.dirname(held.configPath);
  const view = new HeldConfigView(heldModelsMessage(held.configPath, held.pending));
  statusBar.setNoConfig();
  const registration = vscode.window.registerWebviewViewProvider(SidebarProvider.viewId, view);
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    watcher.dispose();
    registration.dispose();
  };
  const watcher = watchForgeConfigPaths({
    primaryConfigYamlPath: held.configPath,
    extraAbsolutePaths: [],
    trust: configTrust.trust,
    reloadRequests: configTrust.reloadRequests,
    onReload: (config, error, pending) => {
      if (config) {
        stop();
        if (pending) void configTrust.offer(folder, pending);
        if (config.log_level) getLogger().setLevel(config.log_level);
        onLoaded({ config, configPath: held.configPath });
        return;
      }
      if (pending) {
        view.show(heldModelsMessage(held.configPath, pending));
        askForHeldModels({ configPath: held.configPath, pending }, configTrust);
        return;
      }
      const message = error?.message ?? 'Forge: config reload failed.';
      view.show(message);
      void vscode.window.showErrorMessage(message);
    },
  });
  context.subscriptions.push(new vscode.Disposable(stop));
  askForHeldModels(held, configTrust);
}

/**
 * Activation's load. A config that loads starts Forge through `start`. A held config
 * shows its reason and starts Forge later, once the config loads in this window, so
 * this resolves promptly in both cases.
 *
 * `onActivation` runs exactly once per activation, before start or hold, with the
 * config that loaded, or `undefined` when none did (no config, a broken global
 * fallback, or a held config). A held config that loads later does not call it again.
 */
export async function bootstrapAndStart(
  context: vscode.ExtensionContext,
  statusBar: BackendStatusBar,
  storagePath: string,
  configTrust: WorkspaceConfigTrust,
  start: (loaded: ConfigBootstrap) => Promise<void>,
  policyPath?: string,
  onActivation?: (config: ForgeConfig | undefined) => void,
): Promise<void> {
  const outcome = bootstrapConfig(context, statusBar, storagePath, configTrust, policyPath);
  const activated = outcome && !('pending' in outcome) ? outcome : undefined;
  onActivation?.(activated?.config);
  if (!outcome) return;
  if ('pending' in outcome) {
    enterHeldMode(context, statusBar, outcome, configTrust, (loaded) =>
      logDetachedRejection(start(loaded), 'activation: start after the held config loaded'),
    );
    return;
  }
  await start(outcome);
}
