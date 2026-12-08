import * as fs from 'fs/promises';
import * as path from 'path';

export enum FileType {
  Unknown = 0,
  File = 1,
  Directory = 2,
}

export enum DiagnosticSeverity {
  Error = 0,
  Warning = 1,
  Information = 2,
  Hint = 3,
}

export enum SymbolKind {
  File = 0,
  Module = 1,
  Namespace = 2,
  Package = 3,
  Class = 4,
  Method = 5,
  Property = 6,
  Field = 7,
  Constructor = 8,
  Enum = 9,
  Interface = 10,
  Function = 11,
  Variable = 12,
}

export const workspace = {
  workspaceFolders: [] as Array<{ uri: { fsPath: string }; name?: string }>,
  getConfiguration: (_section?: string) => ({
    get: <T>(_key: string, fallback?: T): T | undefined => fallback,
  }),
  fs: {
    lastDeleteOptions: undefined as { recursive?: boolean; useTrash?: boolean } | undefined,
    async delete(
      uri: { fsPath: string },
      options?: { recursive?: boolean; useTrash?: boolean },
    ): Promise<void> {
      workspace.fs.lastDeleteOptions = options;
      await fs.rm(uri.fsPath, { recursive: options?.recursive === true });
    },
    async readDirectory(uri: { fsPath: string }): Promise<Array<[string, FileType]>> {
      const entries = await fs.readdir(uri.fsPath, { withFileTypes: true });
      return entries.map((entry) => [
        entry.name,
        entry.isDirectory() ? FileType.Directory : FileType.File,
      ]);
    },
    async stat(uri: { fsPath: string }): Promise<{
      type: FileType;
      size: number;
      ctime: number;
      mtime: number;
    }> {
      const stats = await fs.stat(uri.fsPath);
      return {
        type: stats.isDirectory() ? FileType.Directory : FileType.File,
        size: stats.size,
        ctime: stats.birthtimeMs,
        mtime: stats.mtimeMs,
      };
    },
  },
  findFiles: async (): Promise<Array<{ fsPath: string }>> => [],
  asRelativePath: (uri: { fsPath: string }): string => {
    const root = workspace.workspaceFolders[0]?.uri.fsPath;
    return root ? path.relative(root, uri.fsPath).replace(/\\/g, '/') : uri.fsPath;
  },
  openTextDocument: async (uri: { fsPath: string }) => {
    let text = '';
    try {
      text = await fs.readFile(uri.fsPath, 'utf8');
    } catch {
      // Most tests use an in-memory URI without a backing file.
    }
    const lines = text.split(/\r?\n/u);
    return {
      uri,
      lineCount: lines.length,
      lineAt: (line: number) => ({ text: lines[line] ?? '' }),
      getWordRangeAtPosition: (position: { line: number; character: number }) => {
        const sourceLine = lines[position.line] ?? '';
        const match = [...sourceLine.matchAll(/[\p{L}\p{N}_$]+/gu)].find((word) => {
          const start = word.index ?? 0;
          return start <= position.character && position.character < start + word[0].length;
        });
        if (!match) return undefined;
        const start = match.index ?? 0;
        return {
          start: { line: position.line, character: start },
          end: { line: position.line, character: start + match[0].length },
        };
      },
      getText: (range: {
        start: { line: number; character: number };
        end: { line: number; character: number };
      }) => {
        if (range.start.line === range.end.line) {
          return (lines[range.start.line] ?? '').slice(range.start.character, range.end.character);
        }
        return '';
      },
      // Real documents report a line count, and open_file clamps a requested
      // line against it. Without one here the stub would hand back NaN and the
      // clamp would go untested.
      save: async () => true,
    };
  },
  applyEdit: async () => true,
  createFileSystemWatcher: () => ({
    onDidChange: () => undefined,
    onDidCreate: () => undefined,
    onDidDelete: () => undefined,
    dispose: () => undefined,
  }),
};

export const window = {
  activeTextEditor: undefined as unknown,
  /** What showTextDocument was last called with, for tools that only open. */
  lastShown: undefined as { document: unknown; options?: unknown } | undefined,
  visibleTextEditors: [] as Array<{ document: { uri: { fsPath: string } } }>,
  /** A test host is the window the owner is in. */
  state: { focused: true, active: true, transient: false },
  tabGroups: { all: [] as Array<{ tabs: Array<{ input?: unknown }> }> },
  createOutputChannel: () => ({
    appendLine: () => undefined,
    clear: () => undefined,
    show: () => undefined,
    dispose: () => undefined,
  }),
  showWarningMessage: async () => undefined,
  showInformationMessage: async () => undefined,
  showErrorMessage: async () => undefined,
  showQuickPick: async (): Promise<string | undefined> => undefined,
  showInputBox: async (): Promise<string | undefined> => undefined,
  showTextDocument: async (document: unknown, options?: unknown) => {
    window.lastShown = { document, options };
    return document;
  },
  createTerminal: () => ({ show: () => undefined, sendText: () => undefined }),
  createInputBox: () => makeQuickInput(),
  createQuickPick: () => makeQuickInput(),
  withProgress: (
    options: { location: number; title: string; cancellable?: boolean },
    task: (
      report: { report(value: { message?: string; title?: string }): void },
      token: {
        readonly isCancellationRequested: boolean;
        onCancellationRequested(handler: () => void): { dispose(): void };
      },
    ) => Promise<unknown>,
  ): Promise<unknown> => openProgressNotice(options, task),
  onDidChangeWindowState(listener: (state: { focused: boolean }) => void): { dispose(): void } {
    windowStateListeners.push(listener);
    return {
      dispose: () => {
        const index = windowStateListeners.indexOf(listener);
        if (index >= 0) windowStateListeners.splice(index, 1);
      },
    };
  },
};

/** One `withProgress` call as the fake ran it. A test reads `options` for the
 *  title and location, `pending` for whether its notice is still on screen,
 *  and calls `cancel()` the way the owner's X does. */
export interface FakeProgressNotice {
  readonly options: { location: number; title: string; cancellable?: boolean };
  readonly pending: boolean;
  cancel(): void;
}

/** Every notice any test in this file has opened, oldest first. The fake has no
 *  reset hook, so a test that counts takes its slice of this list and filters
 *  by `pending`; every test disposes what it opened, which settles its task. */
export const progressNotices: FakeProgressNotice[] = [];

let nextProgressNoticeRejection: Error | undefined;

/** Make the next `withProgress` call reject with `error` instead of showing a
 *  notice: the way VS Code can answer a notification it never managed to show.
 *  The notice is still recorded, already closed, and the task never runs, so
 *  the caller is left holding a timer and a listener of its own. */
export function rejectNextProgressNotice(error: Error): void {
  nextProgressNoticeRejection = error;
}

function openProgressNotice(
  options: { location: number; title: string; cancellable?: boolean },
  task: (
    report: { report(value: { message?: string; title?: string }): void },
    token: {
      readonly isCancellationRequested: boolean;
      onCancellationRequested(handler: () => void): { dispose(): void };
    },
  ) => Promise<unknown>,
): Promise<unknown> {
  const rejection = nextProgressNoticeRejection;
  nextProgressNoticeRejection = undefined;
  let pending = true;
  let requestCancel: () => void = () => undefined;
  const token = {
    isCancellationRequested: false,
    onCancellationRequested(handler: () => void) {
      requestCancel = handler;
      return { dispose: () => undefined };
    },
  };
  progressNotices.push({
    options,
    get pending(): boolean {
      return pending;
    },
    cancel: () => requestCancel(),
  });
  if (rejection !== undefined) {
    pending = false;
    return Promise.reject(rejection);
  }
  return task({ report: () => undefined }, token).then(
    (value) => {
      pending = false;
      return value;
    },
    (error: unknown) => {
      pending = false;
      throw error;
    },
  );
}

const windowStateListeners: Array<(state: { focused: boolean }) => void> = [];

/** How many window-state listeners are registered right now: a notice that
 *  closed on its timer must leave none behind. */
export function windowStateListenerCount(): number {
  return windowStateListeners.length;
}

/** Move the fake window's focus, the way VS Code does: the state first, then
 *  every listener with that state as the argument. */
export function fireWindowFocus(focused: boolean): void {
  window.state.focused = focused;
  for (const listener of [...windowStateListeners]) listener({ ...window.state });
}

/**
 * Minimal fake of a VS Code quick input. Tests drive it by calling the
 * captured accept/hide handlers, which is how the real widget reports a typed
 * answer or an Escape.
 */
export interface FakeQuickInput {
  value: string;
  prompt?: string;
  placeholder?: string;
  ignoreFocusOut: boolean;
  canSelectMany: boolean;
  items: FakeQuickItem[];
  selectedItems: FakeQuickItem[];
  visible: boolean;
  disposed: boolean;
  show(): void;
  hide(): void;
  dispose(): void;
  onDidAccept(handler: () => void): { dispose(): void };
  onDidHide(handler: () => void): { dispose(): void };
  accept(text?: string): void;
}

export interface FakeQuickItem {
  label: string;
  description?: string;
  alwaysShow?: boolean;
  questionKind?: string;
  optionIndex?: number;
}

export const openQuickInputs: FakeQuickInput[] = [];

function makeQuickInput(): FakeQuickInput {
  let acceptHandler: (() => void) | undefined;
  let hideHandler: (() => void) | undefined;
  const input: FakeQuickInput = {
    value: '',
    ignoreFocusOut: false,
    canSelectMany: false,
    items: [],
    selectedItems: [],
    visible: false,
    disposed: false,
    show() {
      this.visible = true;
    },
    hide() {
      if (!this.visible) return;
      this.visible = false;
      hideHandler?.();
    },
    dispose() {
      this.disposed = true;
      this.hide();
    },
    onDidAccept(handler) {
      acceptHandler = handler;
      return { dispose: () => undefined };
    },
    onDidHide(handler) {
      hideHandler = handler;
      return { dispose: () => undefined };
    },
    accept(text?: string) {
      if (text !== undefined) this.value = text;
      acceptHandler?.();
    },
  };
  openQuickInputs.push(input);
  return input;
}

let clipboardText = '';
export const env = {
  appRoot: undefined as string | undefined,
  remoteName: undefined as string | undefined,
  clipboard: {
    writeText: async (value: string): Promise<void> => {
      clipboardText = value;
    },
    readText: async (): Promise<string> => clipboardText,
  },
  openExternal: async (): Promise<boolean> => true,
};

export const languages = {
  getDiagnostics: (_uri?: unknown): unknown => [],
};

export const extensions = {
  getExtension: (_id: string): unknown => undefined,
};

export class Disposable {
  constructor(private readonly fn?: () => void) {}

  dispose(): void {
    this.fn?.();
  }

  static from(...values: Array<{ dispose(): void }>): Disposable {
    return new Disposable(() => {
      for (const value of values) value.dispose();
    });
  }
}

export class RelativePattern {
  constructor(
    public readonly base: string,
    public readonly pattern: string,
  ) {}
}

export const Uri = {
  file: (fsPath: string) => ({ fsPath, scheme: 'file' }),
  joinPath: (base: { fsPath: string }, ...segments: string[]) => ({
    fsPath: path.join(base.fsPath, ...segments),
    scheme: 'file',
  }),
  parse: (value: string) => ({ fsPath: value, toString: () => value }),
};

/** Mirrors the real enum's values; `Notification` is the one a self-closing
 *  notice passes, the only notification an extension can close itself. */
export const ProgressLocation = { Window: 0, Notification: 1 } as const;

/** Mirrors the real enum's values; `Beside` is the one Forge passes. */
export const ViewColumn = { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3 } as const;

export class Position {
  constructor(
    public readonly line: number,
    public readonly character: number,
  ) {}
}

export class Range {
  public readonly start: Position;
  public readonly end: Position;

  constructor(start: Position, end: Position) {
    this.start = start;
    this.end = end;
  }
}

const commandHandlers = new Map<string, (...args: unknown[]) => unknown>();

export const commands = {
  executeCommand: async (): Promise<unknown> => undefined,
  registerCommand(id: string, handler: (...args: unknown[]) => unknown): { dispose(): void } {
    // Registering an id again replaces it: a test file builds one owner of the
    // command per test, and the previous owner has usually disposed already.
    commandHandlers.set(id, handler);
    return {
      dispose: () => {
        if (commandHandlers.get(id) === handler) commandHandlers.delete(id);
      },
    };
  },
};

/** Whether the fake still holds this command — what a test reads after
 *  `dispose()` to check the registration went away with its owner. */
export function isCommandRegistered(id: string): boolean {
  return commandHandlers.has(id);
}

/** Run the registered handler the way clicking a link in a notice does. Throws
 *  when nothing registers the id, so a test expecting the command to be gone
 *  fails instead of passing silently. */
export function invokeRegisteredCommand(id: string, ...args: unknown[]): unknown {
  const handler = commandHandlers.get(id);
  if (!handler) throw new Error(`no command registered: ${id}`);
  return handler(...args);
}

export class WorkspaceEdit {
  readonly edits: Array<[{ fsPath: string }, unknown]> = [];

  set(uri: { fsPath: string }, textEdits: unknown): void {
    this.edits.push([uri, textEdits]);
  }

  entries(): Array<[{ fsPath: string }, unknown]> {
    return this.edits;
  }
}
