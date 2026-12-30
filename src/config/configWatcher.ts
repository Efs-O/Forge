import * as path from 'path';
import * as vscode from 'vscode';
import { heldModelsMessage, loadConfigDetailed } from './ConfigLoader';
import { MAX_FILE_SETTLE_ROUNDS, runWhenFilesSettled, snapshotWatchedFiles } from './fileSettle';
import { defaultPolicyPath } from './PolicyLoader';
import type { ForgeConfig } from './types';
import type { ConfigTrustSource } from './workspaceConfigTrustRecord';
import type { PendingTrust } from './workspaceConfigTrust';

/**
 * Watch workspace `config.yaml` and optional extra absolute paths.
 * Debounces so saves that touch multiple files produce one reload.
 *
 * A save is not one atomic write, so the debounce alone is not enough: the reload
 * would read the first flushed chunk. The wait for the files to go quiet lives in
 * `fileSettle.ts`, and the reason it exists is documented there.
 */
export interface ForgeConfigWatchOptions {
  primaryConfigYamlPath: string;
  extraAbsolutePaths: string[];
  /** Read on every reload, so a trust decision made after activation takes effect. */
  trust: ConfigTrustSource;
  /** Fires a reload with no file change, e.g. after the owner trusts the workspace. */
  reloadRequests?: vscode.Event<void>;
  onReload: (config: ForgeConfig | null, error?: Error, pending?: PendingTrust) => void;
}

export function watchForgeConfigPaths(options: ForgeConfigWatchOptions): vscode.Disposable {
  const { primaryConfigYamlPath, extraAbsolutePaths, trust, onReload } = options;
  const forgeDir = path.dirname(primaryConfigYamlPath);
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set by the disposable below. The settle loop runs on its own timer, so this is
   *  the only way a reload can learn the window has closed: a save just before
   *  dispose would otherwise reload a config nobody is listening to any more. */
  let disposed = false;
  /** Reloads this function asked for itself, after finding the file had moved
   *  under the load. Bounded, so a file edited in a tight loop cannot reload the
   *  extension forever; a real save resets the count. */
  let driftRounds = 0;

  const reload = (): void => {
    const before = snapshotWatchedFiles([...normalizedSeen]);
    try {
      const loaded = loadConfigDetailed(forgeDir, { trust });
      if (loaded.config === undefined) {
        // Every model is held back: there is no config to apply, and the error says why.
        const error = new Error(heldModelsMessage(primaryConfigYamlPath, loaded.pendingTrust));
        onReload(null, error, loaded.pendingTrust);
      } else {
        onReload(loaded.config, undefined, loaded.pendingTrust);
      }
    } catch (err) {
      onReload(null, err instanceof Error ? err : new Error(String(err)));
    }
    // A flush that landed while the file was being read may never raise its own
    // event, and a half-read file that still parses is exactly the accident this
    // block exists to prevent. Compare the bytes on disk with the ones just read.
    if (
      snapshotWatchedFiles([...normalizedSeen]) !== before &&
      driftRounds < MAX_FILE_SETTLE_ROUNDS
    ) {
      driftRounds += 1;
      schedule();
    } else {
      driftRounds = 0;
    }
  };

  const schedule = (): void => {
    if (debounceTimer !== undefined) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      runWhenFilesSettled({
        paths: [...normalizedSeen],
        onLoad: reload,
        cancelled: () => disposed,
      });
    }, 150);
  };

  const normalizedSeen = new Set<string>();
  const watchers: vscode.Disposable[] = [];

  const watchOne = (absPath: string): void => {
    const normalized = path.normalize(absPath);
    if (normalizedSeen.has(normalized)) return;
    normalizedSeen.add(normalized);

    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(path.dirname(normalized), path.basename(normalized)),
    );
    const onEvent = (uri: vscode.Uri): void => {
      const eventPath = path.normalize(uri.fsPath);
      const matches =
        process.platform === 'win32'
          ? eventPath.toLowerCase() === normalized.toLowerCase()
          : eventPath === normalized;
      if (matches) {
        driftRounds = 0;
        schedule();
      }
    };
    watcher.onDidChange(onEvent);
    watcher.onDidCreate(onEvent);
    watchers.push(watcher);
  };

  watchOne(primaryConfigYamlPath);
  // The policy file is machine-wide, so it is watched wherever it lives: an edit
  // to it reloads the same way an edit to config.yaml does, and a save that
  // touches both produces one reload, not two, because the debounce is shared.
  watchOne(defaultPolicyPath());
  for (const p of extraAbsolutePaths) watchOne(p);

  if (options.reloadRequests) {
    watchers.push(options.reloadRequests(() => schedule()));
  }

  watchers.push(
    new vscode.Disposable(() => {
      disposed = true;
      if (debounceTimer !== undefined) clearTimeout(debounceTimer);
    }),
  );

  return vscode.Disposable.from(...watchers);
}
