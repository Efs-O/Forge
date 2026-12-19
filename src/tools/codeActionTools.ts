import * as vscode from 'vscode';
import type { RegisteredTool } from './ToolRegistry';
import { resolveRealWorkspacePath, resolveWorkspaceUri } from '../util/WorkspacePaths';
import { applyAndSaveWorkspaceEdit } from './workspaceEditApply';
import { numberArg, stringArg } from './toolArgs';
import {
  clearPendingDiagnostics,
  hasDiagnosticsProvider,
  hasCompletedDiagnosticsCheck,
  hasTimedOutDiagnosticsCheck,
  markDiagnosticsPending,
  pendingDiagnosticsMark,
} from './editDiagnosticsSource';

interface ListedCodeAction {
  title: string;
  kind?: string;
  disabled?: string;
  applies: boolean;
}

interface CodeActionsResult {
  actions: vscode.CodeAction[];
  diagnosticsWaitTimedOut: boolean;
  diagnosticsStillEmpty: boolean;
  tabCloseNote?: string;
}

export interface DiagnosticsReadyResult<T> {
  result: T;
  diagnosticsWaitTimedOut: boolean;
  diagnosticsStillEmpty: boolean;
  diagnosticsFreshnessWaitTimedOut: boolean;
  tabCloseNote?: string;
}

const DIAGNOSTICS_WAIT_MS = 4_000;
const CODE_ACTION_RESOLVE_COUNT = 100;

function rangeContainsPosition(range: vscode.Range, position: vscode.Position): boolean {
  if (position.line < range.start.line || position.line > range.end.line) return false;
  if (position.line === range.start.line && position.character < range.start.character)
    return false;
  if (position.line === range.end.line && position.character > range.end.character) return false;
  return true;
}

/**
 * Build query ranges covering diagnostics on the target line (so VS Code passes
 * them in `CodeActionContext.diagnostics` and returns quick fixes) plus the
 * caller's cursor position when no diagnostic range already contains it.
 */
function codeActionQueryRanges(uri: vscode.Uri, position: vscode.Position): vscode.Range[] {
  const ranges: vscode.Range[] = [];
  const seen = new Set<string>();
  let positionCovered = false;

  for (const diagnostic of vscode.languages.getDiagnostics(uri)) {
    const range = diagnostic?.range;
    if (!range || typeof range.start?.line !== 'number' || typeof range.end?.line !== 'number') {
      continue;
    }
    if (position.line < range.start.line || position.line > range.end.line) continue;
    if (rangeContainsPosition(range, position)) positionCovered = true;
    const key = `${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}`;
    if (!seen.has(key)) {
      seen.add(key);
      ranges.push(range);
    }
  }

  if (!positionCovered) {
    ranges.push(new vscode.Range(position, position));
  }
  return ranges;
}

function deduplicateCodeActions(actions: vscode.CodeAction[]): vscode.CodeAction[] {
  const byKey = new Map<string, number>();
  const result: vscode.CodeAction[] = [];
  for (const action of actions) {
    const key = `${action.title}\0${action.kind?.value ?? ''}`;
    const existingIndex = byKey.get(key);
    if (existingIndex === undefined) {
      byKey.set(key, result.length);
      result.push(action);
    } else if (result[existingIndex].edit === undefined && action.edit !== undefined) {
      result[existingIndex] = action;
    }
  }
  return result;
}

function isBookkeepingOnlyCommand(command: vscode.Command | undefined): boolean {
  if (!command) return true;
  if (command.command !== '_typescript.applyCodeActionCommand') return false;

  const payload = command.arguments?.[0];
  const commands =
    typeof payload === 'object' &&
    payload !== null &&
    'action' in payload &&
    typeof payload.action === 'object' &&
    payload.action !== null &&
    'commands' in payload.action
      ? payload.action.commands
      : undefined;
  return commands === undefined || (Array.isArray(commands) && commands.length === 0);
}

/** Whether Forge can safely apply an action by applying its WorkspaceEdit alone. */
function codeActionApplies(
  action: vscode.CodeAction,
): action is vscode.CodeAction & { edit: vscode.WorkspaceEdit } {
  return (
    action.edit !== undefined &&
    action.disabled === undefined &&
    isBookkeepingOnlyCommand(action.command)
  );
}

async function waitForDiagnostics(
  uri: vscode.Uri,
  requireNonEmpty: boolean,
  timeoutMs = DIAGNOSTICS_WAIT_MS,
): Promise<boolean> {
  if (timeoutMs <= 0) return true;
  return new Promise((resolve, reject) => {
    let settled = false;
    let subscription: vscode.Disposable | undefined;
    const finish = (timedOut: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      subscription?.dispose();
      resolve(timedOut);
    };
    const timeout = setTimeout(() => finish(true), timeoutMs);
    try {
      subscription = vscode.languages.onDidChangeDiagnostics((event) => {
        if (
          event.uris.some((changedUri) => changedUri.toString() === uri.toString()) &&
          (!requireNonEmpty || vscode.languages.getDiagnostics(uri).length > 0)
        ) {
          finish(false);
        }
      });
      if (settled) subscription.dispose();
    } catch (error) {
      clearTimeout(timeout);
      reject(error);
    }
  });
}

async function waitForFreshnessMark(uri: vscode.Uri): Promise<boolean> {
  const pendingMark = pendingDiagnosticsMark(uri);
  if (!pendingMark) return false;
  const remainingMs = DIAGNOSTICS_WAIT_MS - (Date.now() - pendingMark.markedAt);
  const timedOut = await waitForDiagnostics(uri, false, remainingMs);
  if (timedOut) clearPendingDiagnostics(uri, pendingMark);
  return timedOut;
}

function findOpenTextTab(tabGroups: vscode.TabGroups, uri: vscode.Uri): vscode.Tab | undefined {
  return tabGroups.all
    .flatMap((group) => group.tabs)
    .find(
      (tab) =>
        tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === uri.toString(),
    );
}

function waitForInitialDiagnostics(
  uri: vscode.Uri,
  waitForFreshDiagnostics: boolean | undefined,
): { promise: Promise<boolean>; isFreshnessWait: boolean } {
  const pendingMark = waitForFreshDiagnostics ? pendingDiagnosticsMark(uri) : undefined;
  if (pendingMark) {
    return { promise: waitForFreshnessMark(uri), isFreshnessWait: true };
  }
  const shouldWait =
    !(waitForFreshDiagnostics && hasCompletedDiagnosticsCheck(uri)) &&
    !(waitForFreshDiagnostics && hasTimedOutDiagnosticsCheck(uri)) &&
    hasDiagnosticsProvider(uri) &&
    vscode.languages.getDiagnostics(uri).length === 0;
  return {
    promise: shouldWait ? waitForDiagnostics(uri, true) : Promise.resolve(false),
    isFreshnessWait: false,
  };
}

async function closeTemporaryTab(
  tabGroups: vscode.TabGroups,
  uri: vscode.Uri,
): Promise<string | undefined> {
  const currentTab = findOpenTextTab(tabGroups, uri);
  if (!currentTab) return undefined;
  try {
    await tabGroups.close(currentTab, true);
    return undefined;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `Note: could not close temporary editor tab (${message}).`;
  }
}

/** Load a document and make TypeScript diagnostics/quick fixes eligible by opening a tab. */
export async function withDiagnosticsReady<T>(
  uri: vscode.Uri,
  run: (document: vscode.TextDocument) => Promise<T>,
  options: { waitForFreshDiagnostics?: boolean } = {},
): Promise<DiagnosticsReadyResult<T>> {
  const document = await vscode.workspace.openTextDocument(uri);
  const window = vscode.window;
  const tabGroups = window?.tabGroups;
  const canOpenTab =
    tabGroups &&
    typeof window?.showTextDocument === 'function' &&
    typeof tabGroups.close === 'function' &&
    typeof vscode.languages.onDidChangeDiagnostics === 'function';
  if (!canOpenTab) {
    const diagnosticsFreshnessWaitTimedOut = options.waitForFreshDiagnostics
      ? await waitForFreshnessMark(uri)
      : false;
    const result = await run(document);
    return {
      result,
      diagnosticsWaitTimedOut: false,
      diagnosticsStillEmpty: false,
      diagnosticsFreshnessWaitTimedOut,
    };
  }

  const hadOpenTab = Boolean(findOpenTextTab(tabGroups, uri));
  if (!hadOpenTab) {
    await window.showTextDocument(document, {
      preview: false,
      preserveFocus: true,
      viewColumn: vscode.ViewColumn.Active,
    });
  }

  let diagnosticsWaitTimedOut = false;
  let diagnosticsFreshnessWaitTimedOut = false;
  let result!: T;
  let diagnosticsStillEmpty = false;
  let tabCloseNote: string | undefined;
  let succeeded = false;
  try {
    const wait = waitForInitialDiagnostics(uri, options.waitForFreshDiagnostics);
    const timedOut = await wait.promise;
    if (wait.isFreshnessWait) diagnosticsFreshnessWaitTimedOut = timedOut;
    else diagnosticsWaitTimedOut = timedOut;
    result = await run(document);
    diagnosticsStillEmpty =
      diagnosticsWaitTimedOut && vscode.languages.getDiagnostics(uri).length === 0;
    succeeded = true;
  } finally {
    if (!hadOpenTab && !document.isDirty) {
      const closeNote = await closeTemporaryTab(tabGroups, uri);
      if (succeeded) tabCloseNote = closeNote;
    }
  }
  return {
    result,
    diagnosticsWaitTimedOut,
    diagnosticsStillEmpty,
    diagnosticsFreshnessWaitTimedOut,
    ...(tabCloseNote ? { tabCloseNote } : {}),
  };
}

async function codeActions(
  path: string,
  line: number,
  character: number,
  requestedPath = path,
  toolName = 'code_intel code_actions',
  afterQuery?: (actions: vscode.CodeAction[], documentUri: vscode.Uri) => Promise<void>,
): Promise<CodeActionsResult> {
  const uri = resolveWorkspaceUri(path);
  const ready = await withDiagnosticsReady(uri, async (document) => {
    const position = new vscode.Position(line, character);
    const queryRanges = codeActionQueryRanges(document.uri, position);
    let collected: vscode.CodeAction[];
    try {
      const batches = await Promise.all(
        queryRanges.map(
          async (range) =>
            (await vscode.commands.executeCommand<vscode.CodeAction[] | undefined>(
              'vscode.executeCodeActionProvider',
              document.uri,
              range,
              undefined,
              CODE_ACTION_RESOLVE_COUNT,
            )) ?? [],
        ),
      );
      collected = batches.flat();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${toolName} failed at ${requestedPath}:${line}:${character} (zero-based): VS Code said "${message}". ` +
          'Check the position is on code (read_file the line), or use code_intel diagnostics to see what the language server reports for this file.',
      );
    }
    const actions = deduplicateCodeActions(collected);
    await afterQuery?.(actions, document.uri);
    return actions;
  });
  return {
    actions: ready.result,
    diagnosticsWaitTimedOut: ready.diagnosticsWaitTimedOut,
    diagnosticsStillEmpty: ready.diagnosticsStillEmpty,
    ...(ready.tabCloseNote ? { tabCloseNote: ready.tabCloseNote } : {}),
  };
}

/** Lists LSP quick fixes without executing provider commands or making edits. */
export async function getCodeActions(args: Record<string, unknown>): Promise<string> {
  const result = await codeActions(
    stringArg(args, 'path', 'code_intel'),
    numberArg(args, 'line', 'code_intel'),
    numberArg(args, 'character', 'code_intel'),
  );
  const listed: ListedCodeAction[] = result.actions.map((action) => ({
    title: action.title,
    ...(action.kind ? { kind: action.kind.value } : {}),
    ...(action.disabled ? { disabled: action.disabled.reason } : {}),
    applies: codeActionApplies(action),
  }));
  const notes = [
    result.diagnosticsWaitTimedOut && result.diagnosticsStillEmpty
      ? 'No problems are reported for this file even after Forge opened it in an editor tab and waited 4 s, so quick fixes (such as adding a missing import) may be missing. Ask again in a few seconds, or make the change with edit_file.'
      : undefined,
    result.tabCloseNote,
  ].filter((note): note is string => note !== undefined);
  return JSON.stringify({
    actions: listed,
    ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
  });
}

/** Applies code actions as WorkspaceEdits without executing provider commands. */
export function makeApplyCodeActionTool(
  extraRoots: () => readonly string[] = () => [],
): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'apply_code_action',
        description:
          'Apply an editable code action identified by its exact title at a zero-based position. ' +
          'Use code_intel with operation "code_actions" first. Only actions that code_intel lists with "applies": true can be applied.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path, absolute or workspace-relative.' },
            line: { type: 'integer', minimum: 0, description: 'Zero-based line number.' },
            character: { type: 'integer', minimum: 0, description: 'Zero-based character offset.' },
            title: {
              type: 'string',
              minLength: 1,
              description: 'Exact title returned by code_intel with operation "code_actions".',
            },
          },
          required: ['path', 'line', 'character', 'title'],
          additionalProperties: false,
        },
      },
    },
    permission: 'write',
    mutation: {
      paths: (args) => (typeof args['path'] === 'string' ? [args['path']] : []),
      showDiff: true,
    },
    handler: async (args, context) => {
      const requestedPath = stringArg(args, 'path', 'apply_code_action');
      const line = numberArg(args, 'line', 'apply_code_action');
      const character = numberArg(args, 'character', 'apply_code_action');
      const filePath = await resolveRealWorkspacePath(requestedPath, undefined, {
        extraRoots: extraRoots(),
      });
      const result = await codeActions(
        filePath,
        line,
        character,
        requestedPath,
        'apply_code_action',
        async (actions, documentUri) => {
          const action = actions.find((candidate) => candidate.title === args['title']);
          if (!action) {
            const applicableTitles = [
              ...new Set(actions.filter(codeActionApplies).map((candidate) => candidate.title)),
            ];
            const location = `${requestedPath}:${line}:${character} (zero-based)`;
            if (applicableTitles.length) {
              const titles = applicableTitles.map((title) => `"${title}"`).join(', ');
              throw new Error(
                `apply_code_action: no current action titled "${args['title']}" at ${location}. Actions it can apply there now: ${titles}. Pass one of these titles exactly, or make the change with edit_file.`,
              );
            }
            throw new Error(
              `apply_code_action: no current action titled "${args['title']}" at ${location}, and no action it can apply is offered there now. Make the change with edit_file.`,
            );
          }
          if (action.disabled) throw new Error(`apply_code_action: ${action.disabled.reason}`);
          if (!codeActionApplies(action)) {
            if (action.command && !isBookkeepingOnlyCommand(action.command)) {
              throw new Error(
                `apply_code_action: "${action.title}" runs the VS Code command ${action.command.command}, which Forge does not run. Make the change with edit_file.`,
              );
            }
            throw new Error(
              `apply_code_action: "${action.title}" carries no edit. Make the change with edit_file.`,
            );
          }
          markDiagnosticsPending(documentUri);
          await applyAndSaveWorkspaceEdit('apply_code_action', action.edit, extraRoots(), context);
        },
      );
      const summary = `Applied code action: ${stringArg(args, 'title', 'apply_code_action')}`;
      return result.tabCloseNote ? `${summary}\n${result.tabCloseNote}` : summary;
    },
  };
}
