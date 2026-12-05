import * as vscode from 'vscode';
import { KeepUndoCodeLensProvider } from '../sidebar/KeepUndoCodeLens';
import { DiffDecorations } from '../sidebar/DiffDecorations';
import type { SidebarProvider } from '../sidebar/SidebarProvider';
import { logDetachedRejection } from '../util/detachedPromise';

export interface KeepUndoSetup {
  diffDecorations: DiffDecorations;
  codeLensProvider: KeepUndoCodeLensProvider;
}

/** Register the editor affordances for per-turn Keep and Undo. */
export function setupKeepUndo(
  context: vscode.ExtensionContext,
  getSidebarProvider: () => SidebarProvider,
): KeepUndoSetup {
  const diffDecorations = new DiffDecorations();
  context.subscriptions.push(diffDecorations);

  const codeLensProvider = new KeepUndoCodeLensProvider(
    () => {
      logDetachedRejection(getSidebarProvider().keep(), 'vscode: keep the undo state');
    },
    () => {
      logDetachedRejection(getSidebarProvider().undo(), 'vscode: undo the last change');
    },
    diffDecorations,
  );
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, codeLensProvider),
    codeLensProvider,
  );
  return { diffDecorations, codeLensProvider };
}
