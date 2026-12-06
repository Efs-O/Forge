import * as vscode from 'vscode';
import type { IBackendPool } from '../../backend/BackendPool';
import type { ForgeConfig } from '../../config/types';
import { referenceRemovalNote } from '../../config/modelReferences';
import { noticeStaleBuildOnConfigFailure } from '../../vscode/staleBuild';
import { buildModelManagerHtml } from './panelHtml';
import { buildModelManagerState } from './modelSnapshot';
import { editModelField, purgeModel, purgeOrphanFile, removeModelFromConfig } from './editOps';
import { addScannedModels, scanDirectoryForCandidates } from './scanOps';
import { addGroup, removeGroup, setGroupField } from './groupsOps';
import type { ModelManagerHostToPanel, ModelManagerPanelToHost } from './messages';
import { modelManagerPanelToHostSchema } from './modelManagerMessagesSchema';
import { parseWebviewMessage } from '../../util/webviewMessageBoundary';
import { logDetachedRejection } from '../../util/detachedPromise';
import { errorMessage } from '../../util/describeError';

/**
 * Singleton editor-area webview panel for the Model Zoo Manager (F7/§2.3).
 * Stateless view: pushes fresh state on open and whenever `refresh()` is
 * called (the caller wires this to the same config.yaml watcher that already
 * feeds `SidebarProvider.applyForgeConfig`). All writes route through
 * `editOps`/`scanOps`/`groupsOps`, which use the comment-preserving
 * ConfigWriter. See docs/OWNERS.md.
 */
export class ModelManagerPanel {
  static current: ModelManagerPanel | undefined;

  private readonly panel: vscode.WebviewPanel;

  private constructor(
    extensionUri: vscode.Uri,
    private readonly pool: IBackendPool,
    private readonly getConfig: () => ForgeConfig,
    private readonly getConfigPath: () => string,
  ) {
    this.panel = vscode.window.createWebviewPanel(
      'forge.modelManager',
      'Forge: Model Manager',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist', 'webview')],
      },
    );
    this.panel.webview.html = buildModelManagerHtml(extensionUri, this.panel.webview);
    this.panel.webview.onDidReceiveMessage((raw: unknown) => {
      const message = parseWebviewMessage('model-manager', raw, modelManagerPanelToHostSchema);
      if (message === undefined) return;
      return this.handleMessage(message);
    });
    this.panel.onDidDispose(() => {
      if (ModelManagerPanel.current === this) ModelManagerPanel.current = undefined;
    });
  }

  static createOrShow(
    extensionUri: vscode.Uri,
    pool: IBackendPool,
    getConfig: () => ForgeConfig,
    getConfigPath: () => string,
  ): ModelManagerPanel {
    if (ModelManagerPanel.current) {
      ModelManagerPanel.current.panel.reveal();
      return ModelManagerPanel.current;
    }
    const instance = new ModelManagerPanel(extensionUri, pool, getConfig, getConfigPath);
    ModelManagerPanel.current = instance;
    return instance;
  }

  /** Push fresh state — call on open, and whenever config.yaml reloads. */
  refresh(): void {
    logDetachedRejection(this.pushState(), 'sidebar: refresh the model manager panel');
  }

  private post(msg: ModelManagerHostToPanel): void {
    void this.panel.webview.postMessage(msg);
  }

  private async pushState(): Promise<void> {
    try {
      const state = await buildModelManagerState(this.getConfig(), this.getConfigPath(), (name) =>
        this.pool.isLoaded(name),
      );
      this.post(state);
    } catch (err) {
      this.post({ type: 'error', message: `Forge: ${errorMessage(err)}` });
    }
  }

  private reportError(err: unknown, field?: string, modelName?: string): void {
    // A refused write is often not the config's fault: a window that was never
    // reloaded after an upgrade validates config.yaml with the old build's
    // rules, and the panel is where that shows up most.
    noticeStaleBuildOnConfigFailure();
    this.post({
      type: 'error',
      message: `Forge: ${errorMessage(err)}`,
      ...(field !== undefined ? { field } : {}),
      ...(modelName !== undefined ? { modelName } : {}),
    });
  }

  private runConfigEdit(fn: () => void, field?: string, modelName?: string): void {
    try {
      fn();
    } catch (err) {
      this.reportError(err, field, modelName);
    }
  }

  private async handleMessage(msg: ModelManagerPanelToHost): Promise<void> {
    switch (msg.type) {
      case 'ready':
      case 'refresh':
        logDetachedRejection(this.pushState(), 'sidebar: refresh the model manager panel');
        return;
      case 'editField':
        this.runConfigEdit(
          () => editModelField(this.getConfigPath(), msg.modelName, msg.field, msg.value),
          msg.field,
          msg.modelName,
        );
        return;
      case 'removeModel':
        return this.handleRemoveModel(msg);
      case 'purgeModel':
        return this.handlePurgeModel(msg);
      case 'scanDirectory':
        return this.handleScanDirectory();
      case 'addScanned':
        this.runConfigEdit(() =>
          addScannedModels(this.getConfigPath(), this.getConfig(), msg.picks),
        );
        return;
      case 'loadAndTry':
        return this.handleLoadAndTry(msg.modelName);
      case 'revealInExplorer': {
        const model = this.getConfig().models.find((m) => m.name === msg.modelName);
        if (model?.gguf_path) {
          void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(model.gguf_path));
        }
        return;
      }
      case 'setGroupField':
        this.runConfigEdit(() =>
          setGroupField(this.getConfigPath(), msg.groupName, msg.field, msg.value),
        );
        return;
      case 'addGroup':
        this.runConfigEdit(() => addGroup(this.getConfigPath(), msg.groupName));
        return;
      case 'removeGroup':
        this.runConfigEdit(() => removeGroup(this.getConfigPath(), msg.groupName));
        return;
      case 'purgeOrphan':
        return this.handlePurgeOrphan(msg.path);
    }
  }

  private async handleRemoveModel(msg: { modelName: string }): Promise<void> {
    // The prompt has to say what the write will clean up: an allowlist entry
    // or an alias key going with the model is the difference between a delete
    // that leaves the config loadable and one that blocks the next change.
    const note = referenceRemovalNote(this.getConfig(), msg.modelName);
    const choice = await vscode.window.showWarningMessage(
      `Remove "${msg.modelName}" from config.yaml? This does not delete any files.` +
        (note ? `\n${note}` : ''),
      { modal: true },
      'Remove',
    );
    if (choice !== 'Remove') return;
    this.runConfigEdit(() => removeModelFromConfig(this.getConfigPath(), msg.modelName));
  }

  private async handlePurgeModel(msg: { modelName: string; typedName: string }): Promise<void> {
    if (msg.typedName !== msg.modelName) {
      // A cancelled purge is not a config failure: nothing was written, so
      // this is not the moment to tell the user their window is behind an
      // installed build. `reportError` does that, and means it.
      this.post({
        type: 'error',
        message: 'Forge: typed name does not match — purge cancelled',
      });
      return;
    }
    const note = referenceRemovalNote(this.getConfig(), msg.modelName);
    const choice = await vscode.window.showWarningMessage(
      `Permanently delete "${msg.modelName}" and its GGUF file(s) from disk? This cannot be undone.` +
        (note ? `\n${note}` : ''),
      { modal: true },
      'Delete permanently',
    );
    if (choice !== 'Delete permanently') return;
    this.runConfigEdit(() => {
      const kept = purgeModel(this.getConfigPath(), this.getConfig(), msg.modelName, (name) =>
        this.pool.isLoaded(name),
      );
      for (const file of kept) {
        void vscode.window.showInformationMessage(
          `Forge: kept ${file.path} — still used by ${file.usedBy.join(', ')}.`,
        );
      }
    });
  }

  private async handleScanDirectory(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      title: 'Forge: scan directory for GGUF models',
    });
    const dir = picked?.[0]?.fsPath;
    if (!dir) return;
    try {
      const candidates = await scanDirectoryForCandidates(this.getConfig(), dir);
      this.post({ type: 'scanResult', candidates });
    } catch (err) {
      this.reportError(err);
    }
  }

  private async handleLoadAndTry(modelName: string): Promise<void> {
    try {
      await this.pool.acquire(modelName);
      this.post({ type: 'loadResult', modelName, ok: true });
    } catch (err) {
      this.post({
        type: 'loadResult',
        modelName,
        ok: false,
        message: errorMessage(err),
      });
    }
  }

  private async handlePurgeOrphan(filePath: string): Promise<void> {
    const choice = await vscode.window.showWarningMessage(
      `Permanently delete "${filePath}"? It is not referenced by any configured model.`,
      { modal: true },
      'Delete permanently',
    );
    if (choice !== 'Delete permanently') return;
    this.runConfigEdit(() => {
      purgeOrphanFile(filePath);
      logDetachedRejection(this.pushState(), 'sidebar: refresh the model manager panel');
    });
  }
}
