import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setWorkspaceFolders } from '../support/workspaceFolders';

/**
 * The host-backed priming step in `editDiagnosticsSource.ts` — the open that
 * gives a language service something to report on. Every test here is about the
 * one decision that open makes past the workspace-root check: whether the file
 * is small enough that a service could answer inside the wait the note is
 * willing to spend. A 6 MB TypeScript file cannot be parsed and re-reported in
 * two seconds, so opening it is a document load, a stall and no answer, and the
 * note has to say that instead of "nothing reported on it".
 */
const { openTextDocument, onDidChangeDiagnostics, openedSubscriptions } = vi.hoisted(() => {
  const opened: { dispose: ReturnType<typeof vi.fn> }[] = [];
  return {
    openTextDocument: vi.fn(async (_uri: unknown) => ({})),
    openedSubscriptions: opened,
    onDidChangeDiagnostics: vi.fn(() => {
      const subscription = { dispose: vi.fn() };
      opened.push(subscription);
      return subscription;
    }),
  };
});

vi.mock('vscode', () => ({
  workspace: {
    workspaceFolders: [] as { uri: { fsPath: string } }[],
    openTextDocument,
  },
  languages: {
    getDiagnostics: () => [],
    onDidChangeDiagnostics,
  },
  Uri: {
    // `markDiagnosticsPending` keys by `uri.toString()`, so the fake has to
    // answer it the way a real `vscode.Uri` does.
    file: (fsPath: string) => ({ fsPath, toString: () => fsPath }),
  },
}));

import {
  clearPendingDiagnostics,
  disposeDiagnosticsSource,
  markDiagnosticsPending,
  pendingDiagnosticsMark,
  vscodeDiagnosticsSource,
} from '../../src/tools/editDiagnosticsSource';

let root: string;
let source: NonNullable<ReturnType<typeof vscodeDiagnosticsSource>>;
let restoreWorkspace: () => void;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-prime-'));
  restoreWorkspace = setWorkspaceFolders({ uri: { fsPath: root } });
  openTextDocument.mockClear();
  onDidChangeDiagnostics.mockClear();
  openedSubscriptions.length = 0;
  const liveSource = vscodeDiagnosticsSource();
  if (!liveSource) throw new Error('Expected the vscode diagnostics source');
  source = liveSource;
});

afterEach(() => {
  // Nothing here may leave a subscription open past its own test: the sweep is
  // what the deactivate test below measures.
  disposeDiagnosticsSource();
  restoreWorkspace();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the open that primes a closed file', () => {
  it('does not open a file above the bound, and says why in terms the note can use', async () => {
    const target = path.join(root, 'huge.ts');
    fs.writeFileSync(target, Buffer.alloc(6 * 1024 * 1024, 1));
    expect(await source.ensureChecked(target)).toMatch(
      /the file is 6\.0 MB and this host opens only files up to 5 MB for checking/,
    );
    expect(openTextDocument).not.toHaveBeenCalled();
  });

  it('opens a file below the bound, as it always did', async () => {
    const target = path.join(root, 'small.ts');
    fs.writeFileSync(target, 'const q = 1;\n');
    expect(await source.ensureChecked(target)).toBeUndefined();
    expect(openTextDocument).toHaveBeenCalledTimes(1);
  });

  it('skips a file outside every workspace root, and gives no reason for it', async () => {
    const outside = path.join(os.tmpdir(), `forge-prime-outside-${process.pid}.ts`);
    fs.writeFileSync(outside, 'const q = 1;\n');
    try {
      expect(await source.ensureChecked(outside)).toBeUndefined();
      expect(openTextDocument).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  it('says nothing about a file that is gone before the open lands, and fails nothing', async () => {
    expect(await source.ensureChecked(path.join(root, 'not-there.ts'))).toBeUndefined();
    expect(openTextDocument).not.toHaveBeenCalled();
  });
});

/** The `vscode.Uri` these two calls take, from the same fake shape the mock's
 *  `Uri.file` returns. */
type HostUri = Parameters<typeof clearPendingDiagnostics>[0];
const asUri = (fsPath: string): HostUri =>
  ({ fsPath, toString: () => fsPath }) as unknown as HostUri;

describe('the deactivate sweep (clone-ready plan item 9)', () => {
  // The pending map is module state shared by every test in this file, and the
  // idle dispose is deliberately a no-op while ANY edit is still pending. So
  // each test drains what it marked, and starts with an empty map.
  const marked: string[] = [];
  const markPending = (filePath: string): void => {
    markDiagnosticsPending(filePath);
    marked.push(filePath);
  };
  const drainPending = (): void => {
    for (const filePath of marked) {
      const mark = pendingDiagnosticsMark(asUri(filePath));
      if (mark) clearPendingDiagnostics(asUri(filePath), mark);
    }
    marked.length = 0;
  };

  afterEach(drainPending);

  it('disposes the observer a pending edit installed', () => {
    markPending(path.join(root, 'a.ts'));
    expect(onDidChangeDiagnostics).toHaveBeenCalledTimes(1);
    expect(openedSubscriptions[0]?.dispose).not.toHaveBeenCalled();
    disposeDiagnosticsSource();
    expect(openedSubscriptions[0]?.dispose).toHaveBeenCalledTimes(1);
  });

  it('disposes an onChange subscription whose disposer was never called', () => {
    // The shape `editDiagnostics.ts` uses for its language-served clearing
    // listener: one per watcher, installed lazily, and no handle kept to the
    // disposer it returns — so nothing but the sweep can close it.
    source.onChange(() => {});
    expect(onDidChangeDiagnostics).toHaveBeenCalledTimes(1);
    disposeDiagnosticsSource();
    expect(openedSubscriptions[0]?.dispose).toHaveBeenCalledTimes(1);
  });

  it('still lets the disposer close one early, and does not dispose it twice', () => {
    const stop = source.onChange(() => {});
    stop();
    expect(openedSubscriptions[0]?.dispose).toHaveBeenCalledTimes(1);
    disposeDiagnosticsSource();
    expect(openedSubscriptions[0]?.dispose).toHaveBeenCalledTimes(1);
  });

  it('disposes the idle observer once, whether it went idle first or deactivate did', () => {
    const target = path.join(root, 'b.ts');
    markPending(target);
    clearPendingDiagnostics(asUri(target), pendingDiagnosticsMark(asUri(target))!);
    expect(openedSubscriptions[0]?.dispose).toHaveBeenCalledTimes(1);
    disposeDiagnosticsSource();
    expect(openedSubscriptions[0]?.dispose).toHaveBeenCalledTimes(1);
  });

  it('keeps the observer while another edit is still pending', () => {
    const first = path.join(root, 'e.ts');
    const second = path.join(root, 'f.ts');
    markPending(first);
    markPending(second);
    clearPendingDiagnostics(asUri(first), pendingDiagnosticsMark(asUri(first))!);
    expect(openedSubscriptions[0]?.dispose).not.toHaveBeenCalled();
    disposeDiagnosticsSource();
    expect(openedSubscriptions[0]?.dispose).toHaveBeenCalledTimes(1);
  });

  it('is not deaf after the sweep: the next edit installs a fresh observer', () => {
    markPending(path.join(root, 'c.ts'));
    disposeDiagnosticsSource();
    markPending(path.join(root, 'd.ts'));
    expect(onDidChangeDiagnostics).toHaveBeenCalledTimes(2);
  });
});
