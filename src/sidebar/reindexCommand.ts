/**
 * The `/reindex` command: rebuild the semantic code index, with progress.
 *
 * Split out of `SidebarProvider` — it is a self-contained VS Code interaction
 * that reports to both the notification area and the chat.
 */

import * as vscode from 'vscode';
import type { HostToWebview } from './messageBridge';
import type { IndexManager } from '../search/IndexManager';
import { errorMessage } from '../util/describeError';

export async function reindexCodebase(
  indexManager: IndexManager,
  post: (msg: HostToWebview) => void,
): Promise<void> {
  try {
    const summary = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Forge: rebuilding semantic code index...',
        cancellable: false,
      },
      async (progress) => {
        let reported = 0;
        return indexManager.reindex({
          onProgress: ({ completedFiles, totalFiles }) => {
            if (totalFiles <= 0) return;
            const target = Math.floor((completedFiles / totalFiles) * 100);
            const increment = target - reported;
            if (increment > 0) {
              reported = target;
              progress.report({
                increment,
                message: `${completedFiles}/${totalFiles} files`,
              });
            }
          },
        });
      },
    );
    const message = `Forge: semantic index rebuilt (${summary.filesIndexed} files, ${summary.chunksIndexed} chunks).`;
    post({ type: 'token', text: `\n> ${message}\n` });
    void vscode.window.showInformationMessage(message);
  } catch (err) {
    const message = `Forge: ${errorMessage(err)}`;
    post({ type: 'error', message });
    void vscode.window.showErrorMessage(message);
  }
}
