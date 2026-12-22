import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs/promises';
import { existsSync, readdirSync } from 'fs';
import type * as workerThreads from 'node:worker_threads';
import * as chunking from '../../src/search/chunking';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { setWorkspaceFolders } from '../support/workspaceFolders';
import { IndexManager } from '../../src/search/IndexManager';
import { makeSearchCodebaseTool } from '../../src/tools/semanticSearchTool';
import { EmbeddingClient } from '../../src/search/EmbeddingClient';
import type { EmbeddingBackend } from '../../src/backend/EmbeddingBackend';
import type { ForgeConfig } from '../../src/config/types';
import { getLogger } from '../../src/util/logger';
import {
  LEGACY_SEARCH_INDEX_FILE_NAME,
  SEARCH_INDEX_FILE_NAME,
  type SearchChunk,
  type SearchIndexFile,
} from '../../src/search/types';

const ROOT = path.resolve('/ws');

/**
 * Gate for the abort-during-save test. While `replyDelayMs` is set, every
 * worker's reply is held: the wrapper first writes `markerPath` (once the
 * worker's own write work is done — before the reply in every case), then
 * sleeps, then posts. The test aborts inside that window, so the main thread
 * is still waiting on the reply when the abort lands.
 */
const saveWorkerGate = vi.hoisted(() => ({ markerPath: '', replyDelayMs: 0 }));

vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof workerThreads>();
  const OriginalWorker = actual.Worker;
  class GatedWorker extends OriginalWorker {
    constructor(filename: string | URL, options?: workerThreads.WorkerOptions) {
      if (saveWorkerGate.replyDelayMs > 0 && options?.eval && typeof filename === 'string') {
        const prelude = `
          const __gatePort = require('node:worker_threads').parentPort;
          const __gateFs = require('node:fs/promises');
          const __origPost = __gatePort.postMessage.bind(__gatePort);
          __gatePort.postMessage = async (msg, transfer) => {
            await __gateFs.writeFile(${JSON.stringify(saveWorkerGate.markerPath)}, 'done');
            await new Promise((resolve) => setTimeout(resolve, ${saveWorkerGate.replyDelayMs}));
            __origPost(msg, transfer);
          };
        `;
        super(`${prelude}\n${filename}`, options);
        return;
      }
      super(filename, options);
    }
  }
  return { ...actual, Worker: GatedWorker };
});

/** The private seams these tests drive: the embedding build, and index I/O. */
interface Internals {
  buildChunksForPaths(paths: string[]): Promise<SearchChunk[]>;
  findWorkspaceFiles(): Promise<string[]>;
  loadIndex(): Promise<SearchIndexFile | null>;
  saveIndex(): Promise<void>;
}
const internals = IndexManager.prototype as unknown as Internals;

/**
 * The real loadIndex with the instance as `this`: the file freshness tests
 * restore the prototype spy and read the saved file back through the real
 * loader, with the same compatibility fields the manager saved under.
 */
function loadSavedIndex(index: IndexManager): Promise<SearchIndexFile | null> {
  // The prototype spy may already be restored (the version-5 rebuild test
  // restores it before the background search runs); mockRestore on a plain
  // method throws, so only restore while it is still a mock.
  if (vi.isMockFunction(internals.loadIndex)) {
    vi.mocked(internals.loadIndex).mockRestore();
  }
  const loadIndex = internals.loadIndex as (this: IndexManager) => Promise<SearchIndexFile | null>;
  return loadIndex.call(index);
}

function chunk(relPath: string): SearchChunk {
  return {
    id: relPath,
    path: relPath,
    languageId: 'typescript',
    startLine: 1,
    endLine: 1,
    hash: relPath,
    text: relPath,
    embedding: new Float32Array([1]),
  };
}

const createdManagers: IndexManager[] = [];

function manager(): IndexManager {
  const config = { embeddings: { enabled: true, model_path: 'embed.gguf' } } as ForgeConfig;
  const backend = {
    start: async () => {},
    withActivity: <T>(operation: () => Promise<T>) => operation(),
    baseUrl: () => 'http://127.0.0.1:1',
  } as unknown as EmbeddingBackend;
  const instance = new IndexManager(config, backend);
  createdManagers.push(instance);
  return instance;
}

async function disposeCreatedManagers(): Promise<void> {
  const managers = createdManagers.splice(0, createdManagers.length);
  await Promise.all(managers.map((m) => m.dispose()));
}

describe('IndexManager dirty paths (D-01)', () => {
  let build: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    setWorkspaceFolders({ uri: vscode.Uri.file(ROOT) });
    vi.spyOn(EmbeddingClient.prototype, 'embedQuery').mockResolvedValue([1]);
    vi.spyOn(internals, 'loadIndex').mockResolvedValue({
      chunks: [],
      files: {},
    } as unknown as SearchIndexFile);
    vi.spyOn(internals, 'saveIndex').mockResolvedValue();
    vi.spyOn(internals, 'findWorkspaceFiles').mockResolvedValue([]);
    build = vi.spyOn(internals, 'buildChunksForPaths');
  });

  afterEach(async () => {
    await disposeCreatedManagers();
    vi.restoreAllMocks();
    setWorkspaceFolders();
  });

  it('keeps a file saved while its old text was being embedded', async () => {
    const index = manager();
    index.markDirty(path.join(ROOT, 'a.ts'));
    build.mockImplementationOnce(async (_paths: string[]) => {
      index.markDirty(path.join(ROOT, 'a.ts')); // saved again mid-embedding
      return [];
    });
    build.mockImplementation(async () => []);
    await index.search('q');
    await index.search('q');
    expect(build).toHaveBeenNthCalledWith(2, ['a.ts']);
  });

  it('keeps the marks when the embedding fails', async () => {
    const index = manager();
    index.markDirty(path.join(ROOT, 'a.ts'));
    build.mockRejectedValueOnce(new Error('embedding server down'));
    build.mockImplementation(async (paths: string[]) => paths.map(chunk));
    await expect(index.search('q')).rejects.toThrow('embedding server down');
    await index.search('q');
    expect(build).toHaveBeenNthCalledWith(2, ['a.ts']);
  });

  it('a reindex keeps the marks made during its own build', async () => {
    const index = manager();
    build.mockImplementationOnce(async (paths: string[]) => {
      index.markDirty(path.join(ROOT, 'b.ts'));
      return paths.map(chunk);
    });
    build.mockImplementation(async (paths: string[]) => paths.map(chunk));
    await index.reindex();
    await index.search('q');
    expect(build).toHaveBeenNthCalledWith(2, ['b.ts']);
  });
});

describe('IndexManager file freshness', () => {
  let root: string;
  let files: string[];
  let buildSeeds: ReturnType<typeof vi.spyOn>;
  let embedDocuments: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    // os.tmpdir() (the per-file temp folder under the temp guard), never
    // process.cwd(): a save that lands after afterEach must not leave a folder
    // in the repo root for the VSIX allow-list to refuse.
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'index-manager-'));
    files = [];
    setWorkspaceFolders({ uri: vscode.Uri.file(root) });
    vi.spyOn(internals, 'findWorkspaceFiles').mockImplementation(async () => [...files]);
    vi.spyOn(internals, 'loadIndex').mockResolvedValue(null);
    vi.spyOn(EmbeddingClient.prototype, 'embedQuery').mockResolvedValue([1]);
    embedDocuments = vi.spyOn(EmbeddingClient.prototype, 'embedDocuments').mockResolvedValue([[1]]);
    buildSeeds = vi
      .spyOn(chunking, 'buildChunkSeeds')
      .mockImplementation(async (document, relPath) => [
        {
          id: relPath,
          path: relPath,
          languageId: 'typescript',
          startLine: 1,
          endLine: 1,
          hash: 'hash',
          text: document.lineAt(0).text,
        },
      ]);
    vi.spyOn(vscode.workspace, 'findFiles').mockImplementation(async (glob) => {
      const requested = String(glob).includes('scope')
        ? files.filter((file) => file.startsWith('scope/'))
        : files;
      return requested.map((relPath) => vscode.Uri.file(path.join(root, relPath)));
    });
  });

  afterEach(async () => {
    await disposeCreatedManagers();
    vi.restoreAllMocks();
    setWorkspaceFolders();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('indexes a file created on disk after the index was built', async () => {
    const index = manager();
    await index.reindex();
    await fs.mkdir(path.join(root, 'scope'), { recursive: true });
    await fs.writeFile(path.join(root, 'scope/new.ts'), 'export const fresh = true;');
    files.push('scope/new.ts');

    const hits = await index.search('fresh', 5, 'scope/**');

    expect(hits[0]?.path).toBe('scope/new.ts');
    expect(embedDocuments).toHaveBeenCalledTimes(1);
    expect(buildSeeds).toHaveBeenCalledWith(
      expect.anything(),
      'scope/new.ts',
      expect.any(Number),
      expect.anything(),
      expect.anything(),
    );
  });

  it('skips PDF-like files whose first 8000 bytes contain a NUL', async () => {
    const index = manager();
    await fs.writeFile(
      path.join(root, 'report.pdf'),
      Buffer.from('%PDF-1.4\nstream\n\0binary data'),
    );
    files.push('report.pdf');

    await index.reindex();

    expect(embedDocuments).not.toHaveBeenCalled();
  });

  it('skips UTF-16 text because its byte prefix contains NULs', async () => {
    const index = manager();
    await fs.writeFile(path.join(root, 'utf16.txt'), Buffer.from('hello', 'utf16le'));
    files.push('utf16.txt');

    await index.reindex();

    expect(embedDocuments).not.toHaveBeenCalled();
  });

  it.each([
    ['unicode.txt', Buffer.from('Καλημέρα 🌍', 'utf8')],
    ['empty.txt', Buffer.alloc(0)],
  ])('still opens eligible UTF-8 or empty file %s', async (name, content) => {
    const index = manager();
    await fs.writeFile(path.join(root, name), content);
    files.push(name);

    await index.reindex();

    expect(embedDocuments).toHaveBeenCalledOnce();
  });

  it('refreshes changed disk content and returns the new snippet', async () => {
    const index = manager();
    await fs.writeFile(path.join(root, 'changed.ts'), 'old text');
    files.push('changed.ts');
    await index.reindex();
    // real fs: change detection compares mtimeMs and size, and both texts are
    // the same length, so the second write has to land a measurable interval
    // later for the refresh to see it as a change.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await fs.writeFile(path.join(root, 'changed.ts'), 'new text');

    const hits = await index.search('updated');

    expect(hits[0]?.snippet).toBe('new text');
  });

  it('removes a deleted file and its chunks from the saved index', async () => {
    const index = manager();
    await fs.writeFile(path.join(root, 'deleted.ts'), 'remove me');
    files.push('deleted.ts');
    await index.reindex();
    await fs.rm(path.join(root, 'deleted.ts'));
    files = [];

    expect(await index.search('remove')).toEqual([]);
    const saved = await loadSavedIndex(index);
    expect(saved).toMatchObject({ files: {}, chunks: [] });
  });

  it('does not embed unchanged files on a later search', async () => {
    const index = manager();
    await fs.writeFile(path.join(root, 'same.ts'), 'stable text');
    files.push('same.ts');
    await index.reindex();
    embedDocuments.mockClear();

    await index.search('stable');
    await index.search('stable again');

    expect(embedDocuments).not.toHaveBeenCalled();
  });

  it('starts a background rebuild for a version-5 index and returns immediately', async () => {
    const index = manager();
    await fs.mkdir(path.join(root, '.forge'), { recursive: true });
    await fs.writeFile(
      path.join(root, '.forge', LEGACY_SEARCH_INDEX_FILE_NAME),
      JSON.stringify({ version: 5 }),
    );
    const load = vi.mocked(internals.loadIndex);
    load.mockRestore();
    const build = vi.spyOn(internals, 'buildChunksForPaths').mockResolvedValue([]);

    const outcome = await index.searchWithStatus('q');

    expect(outcome).toEqual({
      status: 'indexing',
      reason: 'Semantic index is missing or outdated.',
      startedBackground: true,
      autoIndexEnabled: true,
    });
    await vi.waitFor(() => {
      expect(build).toHaveBeenCalledWith(
        [],
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
    expect(embedDocuments).not.toHaveBeenCalled();
    // The background run's last step is publishing the index. Wait for the
    // rebuilt file (not just existsSync — the v5 seed already exists), so the
    // save worker cannot land after afterEach removes the folder and recreate .forge.
    await vi.waitFor(
      async () => {
        const saved = await loadSavedIndex(index);
        expect(saved?.version).toBeGreaterThan(5);
        // Cleanup runs right after the publish: the seed's JSON must be gone.
        expect(existsSync(path.join(root, '.forge', LEGACY_SEARCH_INDEX_FILE_NAME))).toBe(false);
      },
      { timeout: 10_000 },
    );
  });

  it('starts a background rebuild for a damaged binary index and returns immediately', async () => {
    // One manager publishes a real index; a fresh one must see the damaged
    // file, warn about it, and rebuild it in the background.
    const seeder = manager();
    await seeder.reindex();
    const binPath = path.join(root, '.forge', SEARCH_INDEX_FILE_NAME);
    expect(existsSync(binPath)).toBe(true);
    const damaged = await fs.readFile(binPath);
    damaged[damaged.length - 1] ^= 0xff;
    await fs.writeFile(binPath, damaged);

    const index = manager();
    const load = vi.mocked(internals.loadIndex);
    load.mockRestore();
    const warning = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    const build = vi.spyOn(internals, 'buildChunksForPaths').mockResolvedValue([]);

    const outcome = await index.searchWithStatus('q');

    expect(outcome).toEqual({
      status: 'indexing',
      reason: 'Semantic index is missing or outdated.',
      startedBackground: true,
      autoIndexEnabled: true,
    });
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('damaged'));
    await vi.waitFor(() => {
      expect(build).toHaveBeenCalledWith(
        [],
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
    expect(embedDocuments).not.toHaveBeenCalled();
    // The background run's last step is publishing the index. Wait for the
    // rebuilt file to load, so the save worker cannot land after afterEach
    // removes the folder and recreates .forge.
    await vi.waitFor(
      async () => {
        const saved = await loadSavedIndex(index);
        expect(saved).not.toBeNull();
      },
      { timeout: 10_000 },
    );
  });

  it('returns immediately with grep_search/find_files when index is missing or stale beyond incremental threshold', async () => {
    const index = manager();
    const tool = makeSearchCodebaseTool(index);
    const startBg = vi.spyOn(index, 'startBackgroundReindex').mockReturnValue(true);

    const missingResult = await tool.handler({ query: 'find auth' });

    expect(missingResult).toContain('Semantic index is missing or outdated.');
    expect(missingResult).toContain('background reindex has been started');
    expect(missingResult).toContain('grep_search');
    expect(missingResult).toContain('find_files');
    expect(startBg).toHaveBeenCalledTimes(1);

    startBg.mockClear();
    await index.reindex();
    for (let i = 0; i < 21; i++) {
      const rel = `stale-${i}.ts`;
      await fs.writeFile(path.join(root, rel), `export const x${i} = ${i};`);
      files.push(rel);
    }

    const staleResult = await tool.handler({ query: 'find stale' });

    expect(staleResult).toContain('Semantic index is stale (21 files changed).');
    expect(staleResult).toContain('grep_search');
    expect(staleResult).toContain('find_files');
    expect(startBg).toHaveBeenCalledTimes(1);
    expect(embedDocuments).not.toHaveBeenCalled();
  });

  it('rejects reindex within a bounded time when AbortSignal fires', async () => {
    const index = manager();
    await fs.writeFile(path.join(root, 'slow.ts'), 'export const slow = true;');
    files.push('slow.ts');
    embedDocuments.mockImplementation((_texts: string[], signal?: AbortSignal) => {
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const controller = new AbortController();
    const pending = index.reindex({ signal: controller.signal });
    controller.abort(new DOMException('Turn aborted', 'AbortError'));

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('writes no index file when the reindex is aborted during its save', async () => {
    // The gate holds the save worker's reply: the marker is written once the
    // worker's write work is done, and the abort lands inside the hold window.
    // Before the fix the worker renamed the file itself, so the index was
    // already published when the abort rejected; the fix publishes on the main
    // thread only, behind a final abort check.
    saveWorkerGate.markerPath = path.join(root, 'save-worker-marker');
    saveWorkerGate.replyDelayMs = 200;
    try {
      const index = manager();
      await fs.writeFile(path.join(root, 'abort-save.ts'), 'export const abortSave = true;');
      files.push('abort-save.ts');

      const controller = new AbortController();
      const pending = index.reindex({ signal: controller.signal });
      await vi.waitFor(() => expect(existsSync(path.join(root, 'save-worker-marker'))).toBe(true), {
        timeout: 10_000,
        interval: 5,
      });
      controller.abort(new DOMException('Turn aborted', 'AbortError'));

      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(existsSync(path.join(root, '.forge', SEARCH_INDEX_FILE_NAME))).toBe(false);
      const forgeEntries = await fs.readdir(path.join(root, '.forge'));
      expect(forgeEntries.filter((name) => name.includes('.tmp-'))).toEqual([]);
    } finally {
      saveWorkerGate.markerPath = '';
      saveWorkerGate.replyDelayMs = 0;
    }
  });

  it('forwards context.abortSignal from search_codebase and rejects when aborted', async () => {
    const index = manager();
    await index.reindex();
    await fs.writeFile(path.join(root, 'dirty.ts'), 'export const dirty = true;');
    files.push('dirty.ts');
    embedDocuments.mockImplementation((_texts: string[], signal?: AbortSignal) => {
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const controller = new AbortController();
    const tool = makeSearchCodebaseTool(index);
    const pending = tool.handler(
      { query: 'dirty' },
      { beforeMutate: () => {}, abortSignal: controller.signal },
    );
    controller.abort(new DOMException('Steered', 'AbortError'));

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('forwards progress, supports abort, and surfaces errors when reindex joins a background run', async () => {
    const index = manager();
    await fs.writeFile(path.join(root, 'a.ts'), 'export const a = 1;');
    await fs.writeFile(path.join(root, 'b.ts'), 'export const b = 2;');
    files.push('a.ts', 'b.ts');

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let callCount = 0;
    embedDocuments.mockImplementation(async (texts: string[]) => {
      callCount += 1;
      if (callCount === 1) await firstGate;
      return texts.map(() => [1, 0]);
    });

    expect(index.startBackgroundReindex()).toBe(true);
    const seenProgress: Array<{ completedFiles: number; totalFiles: number }> = [];
    const joining = index.reindex({ onProgress: (p) => seenProgress.push(p) });

    releaseFirst();
    const summary = await joining;
    expect(summary).toEqual({ filesIndexed: 2, chunksIndexed: 2 });
    expect(seenProgress.length).toBeGreaterThan(0);
    expect(seenProgress.at(-1)).toEqual({ completedFiles: 2, totalFiles: 2 });

    // Error surfacing: a failing background reindex rejects the joining caller instead of returning 0/0.
    embedDocuments.mockRejectedValueOnce(new Error('embedding server crashed'));
    expect(index.startBackgroundReindex()).toBe(true);
    await expect(index.reindex()).rejects.toThrow(/embedding server crashed/);

    // Abort: cancelling one of two joining callers stops only that caller; cancelling the last aborts the shared run.
    embedDocuments.mockClear();
    let sharedAborted = false;
    embedDocuments.mockImplementation((_texts: string[], signal?: AbortSignal) => {
      return new Promise((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            sharedAborted = true;
            reject(signal.reason);
          },
          { once: true },
        );
      });
    });

    expect(index.startBackgroundReindex()).toBe(true);
    const c1 = new AbortController();
    const c2 = new AbortController();
    const j1 = index.reindex({ signal: c1.signal });
    const j2 = index.reindex({ signal: c2.signal });
    await vi.waitFor(() => expect(embedDocuments).toHaveBeenCalled());

    c1.abort(new DOMException('Caller 1 cancelled', 'AbortError'));
    await expect(j1).rejects.toMatchObject({ name: 'AbortError' });
    expect(sharedAborted).toBe(false);

    c2.abort(new DOMException('Caller 2 cancelled', 'AbortError'));
    await expect(j2).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(sharedAborted).toBe(true));
  });

  it('aborts and awaits an unawaited background rebuild on dispose so removing root leaves no recreated folder', async () => {
    saveWorkerGate.markerPath = path.join(root, 'save-worker-marker');
    saveWorkerGate.replyDelayMs = 200;
    try {
      const index = manager();
      await fs.writeFile(path.join(root, 'bg-dispose.ts'), 'export const bgDispose = true;');
      files.push('bg-dispose.ts');

      expect(index.startBackgroundReindex()).toBe(true);
      const backgroundRun = index.reindex();
      await vi.waitFor(() => expect(existsSync(path.join(root, 'save-worker-marker'))).toBe(true), {
        timeout: 10_000,
        interval: 5,
      });

      await index.dispose();
      await expect(backgroundRun).rejects.toMatchObject({ name: 'AbortError' });
      expect(existsSync(path.join(root, '.forge', SEARCH_INDEX_FILE_NAME))).toBe(false);
      const forgeEntries = await fs.readdir(path.join(root, '.forge'));
      expect(forgeEntries.filter((name) => name.includes('.tmp-'))).toEqual([]);
      await fs.rm(root, { recursive: true, force: true });

      expect(existsSync(root)).toBe(false);
      expect(existsSync(path.join(root, '.forge'))).toBe(false);
    } finally {
      saveWorkerGate.markerPath = '';
      saveWorkerGate.replyDelayMs = 0;
    }
  });

  it('awaits the background rebuild inside dispose without joining the run', async () => {
    saveWorkerGate.markerPath = path.join(root, 'save-worker-marker');
    saveWorkerGate.replyDelayMs = 200;
    try {
      const index = manager();
      await fs.writeFile(
        path.join(root, 'bg-dispose-no-join.ts'),
        'export const bgDisposeNoJoin = true;',
      );
      files.push('bg-dispose-no-join.ts');

      expect(index.startBackgroundReindex()).toBe(true);
      await vi.waitFor(() => expect(existsSync(path.join(root, 'save-worker-marker'))).toBe(true), {
        timeout: 10_000,
        interval: 5,
      });

      await index.dispose();

      // Synchronous checks immediately after dispose(): if dispose() only aborted
      // without awaiting active.promise, the staging file cleanup has not settled yet.
      expect(existsSync(path.join(root, '.forge', SEARCH_INDEX_FILE_NAME))).toBe(false);
      expect(
        readdirSync(path.join(root, '.forge')).filter((name) => name.includes('.tmp-')),
      ).toEqual([]);

      await fs.rm(root, { recursive: true, force: true });
      expect(existsSync(root)).toBe(false);
      expect(existsSync(path.join(root, '.forge'))).toBe(false);
    } finally {
      saveWorkerGate.markerPath = '';
      saveWorkerGate.replyDelayMs = 0;
    }
  });

  it('refuses reindex and search after dispose', async () => {
    const index = manager();
    await index.dispose();

    expect(index.startBackgroundReindex()).toBe(false);
    await expect(index.reindex()).rejects.toThrow(/disposed/i);
    await expect(index.search('anything')).rejects.toThrow(/disposed/i);
    await expect(index.searchWithStatus('anything')).rejects.toThrow(/disposed/i);
  });

  it('surfaces background reindex failure in search_codebase instead of looping or reporting already running', async () => {
    const config = { embeddings: { enabled: true, model_path: 'embed.gguf' } } as ForgeConfig;
    const backend = {
      start: vi
        .fn()
        .mockRejectedValue(
          new Error('Embedding endpoint http://127.0.0.1:8099 serves "other.gguf"'),
        ),
      withActivity: <T>(operation: () => Promise<T>) => operation(),
      baseUrl: () => 'http://127.0.0.1:8099',
      applyForgeConfig: vi.fn(),
      startApproval: () => undefined,
    } as unknown as EmbeddingBackend;
    const index = new IndexManager(config, backend);
    createdManagers.push(index);
    const tool = makeSearchCodebaseTool(index);

    const first = await tool.handler({ query: 'find auth' });
    expect(first).toContain('A background reindex has been started.');

    await vi.waitFor(async () => {
      const next = await tool.handler({ query: 'find auth' });
      expect(next).toContain('Background reindex failed:');
      expect(next).toContain('serves "other.gguf"');
      expect(next).not.toContain('already running');
      expect(next).not.toContain('has been started');
    });
  });

  it('aborts a hung background backend.start after the bounded start timeout and surfaces the reason', async () => {
    const config = { embeddings: { enabled: true, model_path: 'embed.gguf' } } as ForgeConfig;
    const backend = {
      start: vi.fn(
        (signal?: AbortSignal) =>
          new Promise<void>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
      ),
      withActivity: <T>(operation: () => Promise<T>) => operation(),
      baseUrl: () => 'http://127.0.0.1:8099',
      applyForgeConfig: vi.fn(),
      startApproval: () => undefined,
    } as unknown as EmbeddingBackend;
    const index = new IndexManager(config, backend, { backgroundStartTimeoutMs: 40 });
    createdManagers.push(index);
    const tool = makeSearchCodebaseTool(index);

    const first = await tool.handler({ query: 'find auth' });
    expect(first).toContain('A background reindex has been started.');

    await vi.waitFor(async () => {
      const next = await tool.handler({ query: 'find auth' });
      expect(next).toContain('Background reindex failed:');
      expect(next).toContain('timed out');
      expect(next).not.toContain('already running');
    });
  });
});
