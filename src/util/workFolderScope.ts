import { AsyncLocalStorage } from 'node:async_hooks';

const workFolderStorage = new AsyncLocalStorage<string | undefined>();

/** Run async work with the work folder belonging to one conversation turn. */
export function runInWorkFolder<T>(folder: string | undefined, fn: () => Promise<T>): Promise<T> {
  return workFolderStorage.run(folder, fn);
}

/** The work folder active in this async call chain, if any. */
export function currentWorkFolder(): string | undefined {
  return workFolderStorage.getStore();
}

/** Tools whose workspace context is supplied by VS Code and cannot follow a chat folder. */
export const WORK_FOLDER_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  'code_intel',
  'search_codebase',
  'rename_symbol',
  'apply_code_action',
  'format_file',
]);
