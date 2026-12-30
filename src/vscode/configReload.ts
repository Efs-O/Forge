/**
 * Hot-reloading config.yaml.
 *
 * Split out of `extension.ts`. The one rule that is easy to lose here: the
 * user's active model selection — including any `@profile` — must survive a
 * reload whenever its base model still exists in the new config, or editing an
 * unrelated setting silently switches the model mid-conversation.
 */

import * as path from 'path';
import * as vscode from 'vscode';
import { isDeepStrictEqual } from 'util';
import type { ForgeConfig } from '../config/types';
import { watchForgeConfigPaths } from '../config/configWatcher';
import type { WorkspaceConfigTrust } from './workspaceConfigTrustPrompt';
import { noticeStaleBuildOnConfigFailure } from './staleBuild';
import { expandAlias, splitModelProfile } from '../config/ConfigResolver';
import { getLogger } from '../util/logger';

const log = getLogger();

export interface ConfigReloadOptions {
  configPath: string;
  getConfig: () => ForgeConfig;
  /** Applies the reloaded config across the extension. */
  onReloaded: (next: ForgeConfig) => void;
  /** The owner's trust decisions for this window. */
  configTrust: WorkspaceConfigTrust;
}

export function watchForgeConfig(options: ConfigReloadOptions): vscode.Disposable {
  return watchForgeConfigPaths({
    primaryConfigYamlPath: options.configPath,
    extraAbsolutePaths: [],
    trust: options.configTrust.trust,
    reloadRequests: options.configTrust.reloadRequests,
    onReload: (newConfig, err, pending) => {
      if (pending) void options.configTrust.offer(path.dirname(options.configPath), pending);
      if (err) {
        // Before blaming the file: a window that was not reloaded after an upgrade
        // validates it with the old build's rules, and that is the difference
        // between a config error and a stale window.
        noticeStaleBuildOnConfigFailure();
        void vscode.window.showErrorMessage(`Forge: config reload failed — ${err.message}`);
        return;
      }
      if (!newConfig) return;

      const prevActive = options.getConfig().active_model;
      // Preserve the previous selection (incl. any @profile) across reloads if
      // its base model still exists in the new config (F6).
      const prevBase = prevActive
        ? splitModelProfile(expandAlias(newConfig, prevActive)).base
        : null;
      if (prevActive && prevBase && newConfig.models.some((m) => m.name === prevBase)) {
        newConfig.active_model = prevActive;
      }

      // Watchers can report duplicate events (including machine-wide policy
      // saves). Reapplying an identical effective config needlessly runs every
      // subsystem's lifecycle, including remote transport replacement.
      if (isDeepStrictEqual(newConfig, options.getConfig())) return;
      options.onReloaded(newConfig);
      log.info('Forge: config reloaded');
      void vscode.window.showInformationMessage(
        'Forge: configuration reloaded (restart backend if you changed llama-server spawn settings)',
      );
    },
  });
}
