/** VS Code-backed diagnostics source; it reports host and path limitations while keeping `editDiagnostics.ts` injectable and testable. */
import * as fs from 'fs/promises';
import * as vscode from 'vscode';
import { isPathInside } from '../util/pathContainment';
import type { DiagnosticsSource, ReportedProblem } from './editDiagnostics';

/** Caps primed documents at 5 MB because larger files can exceed the diagnostics deadline; skipped files are reported as unchecked. */
const MAX_PRIMED_FILE_BYTES = 5 * 1024 * 1024;

const TS_JS_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']);
const TS_JS_LANGUAGES = new Set(['typescript', 'typescriptreact', 'javascript', 'javascriptreact']);
const pendingDiagnostics = new Map<string, PendingDiagnosticsMark>();
const reportedDiagnosticsUris = new Set<string>();
const completedDiagnosticsChecks = new Set<string>();
const timedOutDiagnosticsChecks = new Set<string>();
// shared resource: one diagnostics subscription per host, taken when the first edit needs it.
let pendingDiagnosticsSubscription: vscode.Disposable | undefined;
// Every `onDidChangeDiagnostics` subscription this module opens, tracked so the
// ones whose owner never used the disposer they were handed still go away when
// the extension does. `disposeDiagnosticsSource()` is the deactivate sweep.
const openDiagnosticsSubscriptions = new Set<{ dispose(): void }>();

/** The instant a Forge edit began waiting for its next diagnostics check. */
export interface PendingDiagnosticsMark {
  markedAt: number;
}

/** Mark an eligible Forge-written document until its next diagnostics check. */
export function markDiagnosticsPending(uriOrPath: vscode.Uri | string): void {
  const uri = typeof uriOrPath === 'string' ? vscode.Uri.file(uriOrPath) : uriOrPath;
  const key = uri.toString();
  if (!hasDiagnosticsProvider(uri) || !installDiagnosticsObserver()) return;

  reportedDiagnosticsUris.add(key);
  completedDiagnosticsChecks.delete(key);
  timedOutDiagnosticsChecks.delete(key);
  pendingDiagnostics.set(key, { markedAt: Date.now() });
}

/** Whether a Forge edit still needs a diagnostics change event for this document. */
export function hasPendingDiagnostics(uri: vscode.Uri): boolean {
  return pendingDiagnostics.has(uri.toString());
}

/** The timestamp for a pending edit, so its wait ends four seconds after the edit. */
export function pendingDiagnosticsMark(uri: vscode.Uri): PendingDiagnosticsMark | undefined {
  return pendingDiagnostics.get(uri.toString());
}

/** Clear only the same mark that timed out, preserving a newer edit's wait. */
export function clearPendingDiagnostics(uri: vscode.Uri, mark: PendingDiagnosticsMark): void {
  const key = uri.toString();
  if (pendingDiagnostics.get(key) === mark) {
    pendingDiagnostics.delete(key);
    timedOutDiagnosticsChecks.add(key);
    disposeDiagnosticsObserverWhenIdle();
  }
}

/** Whether a matching diagnostics event already cleared a mark for this edit. */
export function hasCompletedDiagnosticsCheck(uri: vscode.Uri): boolean {
  return completedDiagnosticsChecks.has(uri.toString());
}

/** Whether a prior timeout should keep retries from starting another cold wait. */
export function hasTimedOutDiagnosticsCheck(uri: vscode.Uri): boolean {
  return timedOutDiagnosticsChecks.has(uri.toString());
}

/** Whether VS Code has a known diagnostics provider for this document. */
export function hasDiagnosticsProvider(uri: vscode.Uri): boolean {
  const key = uri.toString();
  if (reportedDiagnosticsUris.has(key)) return true;

  const languages = getLanguages();
  const getDiagnostics = languages?.['getDiagnostics'] as
    | ((resource: vscode.Uri) => vscode.Diagnostic[])
    | undefined;
  try {
    if (typeof getDiagnostics === 'function' && getDiagnostics(uri).length > 0) {
      reportedDiagnosticsUris.add(key);
      return true;
    }
  } catch {
    // A diagnostics read that cannot run is not evidence that a provider exists.
  }

  const documents = vscode.workspace.textDocuments ?? [];
  const languageId = documents.find((document) => document.uri.toString() === key)?.languageId;
  if (languageId !== undefined && TS_JS_LANGUAGES.has(languageId)) return true;
  return TS_JS_EXTENSIONS.has(pathExtension(uri.fsPath));
}

function pathExtension(filePath: string): string {
  const filename = filePath.replace(/\\/gu, '/').split('/').pop() ?? '';
  const dot = filename.lastIndexOf('.');
  return dot < 0 ? '' : filename.slice(dot).toLowerCase();
}

/** Install one observer for provider history and pending-mark cleanup. */
function installDiagnosticsObserver(): boolean {
  if (pendingDiagnosticsSubscription) return true;
  const languages = getLanguages();
  const onDidChange = languages?.['onDidChangeDiagnostics'] as
    | ((listener: (event: { uris: vscode.Uri[] }) => void) => vscode.Disposable)
    | undefined;
  if (typeof onDidChange !== 'function') return false;

  try {
    pendingDiagnosticsSubscription = onDidChange((event) => {
      for (const changedUri of event.uris) {
        const key = changedUri.toString();
        reportedDiagnosticsUris.add(key);
        if (pendingDiagnostics.delete(key)) completedDiagnosticsChecks.add(key);
      }
      disposeDiagnosticsObserverWhenIdle();
    });
    openDiagnosticsSubscriptions.add(pendingDiagnosticsSubscription);
    return true;
  } catch {
    return false;
  }
}

function disposeDiagnosticsObserverWhenIdle(): void {
  if (pendingDiagnostics.size > 0) return;
  const subscription = pendingDiagnosticsSubscription;
  pendingDiagnosticsSubscription = undefined;
  if (!subscription) return;
  openDiagnosticsSubscriptions.delete(subscription);
  subscription.dispose();
}

/**
 * Dispose every diagnostics subscription this module opened — the idle
 * observer, and any `onChange` subscription whose owner never called the
 * disposer it was handed (`editDiagnostics.ts` installs its language-served
 * clearing listener once per watcher and keeps no handle to it). Called from
 * `extension.ts` `deactivate()`: a subscription with no owner left behind is
 * one the host keeps calling into a dead extension.
 */
export function disposeDiagnosticsSource(): void {
  const subscriptions = [...openDiagnosticsSubscriptions];
  openDiagnosticsSubscriptions.clear();
  pendingDiagnosticsSubscription = undefined;
  for (const subscription of subscriptions) {
    try {
      subscription.dispose();
    } catch {
      // A host that refuses to dispose its own event stream is not a reason to
      // abandon the rest of shutdown.
    }
  }
}

/** VS Code's test hosts may omit the language namespace entirely. */
function getLanguages(): Record<string, unknown> | undefined {
  try {
    return (vscode as unknown as { languages?: Record<string, unknown> }).languages;
  } catch {
    return undefined;
  }
}

/** Returns the VS Code-backed source only when both diagnostics event and query APIs exist; otherwise the feature is a no-op. */
export function vscodeDiagnosticsSource(): DiagnosticsSource | undefined {
  const languages = getLanguages();
  const getDiagnostics = languages?.['getDiagnostics'] as
    | (() => [vscode.Uri, vscode.Diagnostic[]][])
    | undefined;
  const onDidChange = languages?.['onDidChangeDiagnostics'] as
    | ((listener: (event: { uris: vscode.Uri[] }) => void) => { dispose(): void })
    | undefined;
  if (typeof getDiagnostics !== 'function' || typeof onDidChange !== 'function') {
    return undefined;
  }
  return {
    reported() {
      const pairs = getDiagnostics();
      if (!Array.isArray(pairs)) return undefined;
      return pairs.map(([uri, problems]) => {
        reportedDiagnosticsUris.add(uri.toString());
        return [uri.fsPath, problems.map(toReportedProblem)];
      });
    },
    onChange(listener) {
      const subscription = onDidChange((event) => listener(event.uris.map((uri) => uri.fsPath)));
      openDiagnosticsSubscriptions.add(subscription);
      return () => {
        openDiagnosticsSubscriptions.delete(subscription);
        subscription.dispose();
      };
    },
    /** Loads workspace documents without showing them so diagnostics can run; skips outside-workspace or oversized paths with an explicit reason. */
    async ensureChecked(path: string): Promise<string | undefined> {
      const roots = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
      if (!roots.some((root) => isPathInside(root, path))) return undefined;
      let size: number;
      try {
        size = (await fs.stat(path)).size;
      } catch {
        // Gone or unreadable before the open lands: the open would have failed
        // the same way, and the note already says what an unchecked edit means.
        return undefined;
      }
      if (size > MAX_PRIMED_FILE_BYTES) {
        return (
          `the file is ${(size / 1_048_576).toFixed(1)} MB and this host opens only ` +
          `files up to ${MAX_PRIMED_FILE_BYTES / 1_048_576} MB for checking`
        );
      }
      try {
        await vscode.workspace.openTextDocument(vscode.Uri.file(path));
      } catch {
        // Binary, unreadable, or gone by the time the open lands: the note reads
        // whatever the service did report, so a failed priming step has to fail
        // nothing here.
      }
      return undefined;
    },
    /**
     * The language id of an open document, if one holds this file.
     *
     * Only open documents are asked: `ensureChecked` has already opened the file
     * it intends to have checked, and a language id for a file nothing holds
     * would be a guess.
     */
    languageOf(path: string): string | undefined {
      const target = vscode.Uri.file(path).fsPath;
      // A host without the document list simply has no answer here.
      const documents: readonly vscode.TextDocument[] = vscode.workspace.textDocuments ?? [];
      return documents.find((document) => document.uri.fsPath === target)?.languageId;
    },
  };
}

function toReportedProblem(diagnostic: vscode.Diagnostic): ReportedProblem {
  const code = diagnostic.code;
  return {
    // Zero-based in the API, one-based in everything a model reads.
    line: diagnostic.range.start.line + 1,
    severity: diagnostic.severity,
    message: diagnostic.message,
    ...(diagnostic.source === undefined ? {} : { source: diagnostic.source }),
    ...(code === undefined
      ? {}
      : { code: typeof code === 'object' ? String(code.value) : String(code) }),
  };
}
