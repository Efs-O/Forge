import * as vscode from 'vscode';

/** The fake `vscode` module's folder entry (`test/support/vscode.ts`). */
export interface FakeWorkspaceFolder {
  uri: { fsPath: string };
  name?: string;
}

/**
 * Replace the fake workspace's folders in place and return a function that
 * puts the previous ones back. The real API types `workspaceFolders` as a
 * readonly array, so tests that called `.splice` on it did not type-check;
 * `slice` (the compiler's suggestion) would copy instead and change nothing.
 */
export function setWorkspaceFolders(...folders: FakeWorkspaceFolder[]): () => void {
  const list = vscode.workspace.workspaceFolders as unknown as FakeWorkspaceFolder[] | undefined;
  if (!list) throw new Error('setWorkspaceFolders: the fake vscode workspace has no folders array');
  const previous = [...list];
  list.splice(0, Infinity, ...folders);
  return () => {
    list.splice(0, Infinity, ...previous);
  };
}
