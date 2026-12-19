import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as workerThreads from 'node:worker_threads';

const faultState = vi.hoisted(() => ({ failNextSaveAfterFirstWrite: false }));

vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof workerThreads>();
  const OriginalWorker = actual.Worker;
  class FaultInjectingWorker extends OriginalWorker {
    constructor(filename: string | URL, options?: workerThreads.WorkerOptions) {
      if (faultState.failNextSaveAfterFirstWrite && options?.eval && typeof filename === 'string') {
        faultState.failNextSaveAfterFirstWrite = false;
        const prelude = `
          const __fsPromises = require('node:fs/promises');
          const __origOpen = __fsPromises.open.bind(__fsPromises);
          __fsPromises.open = async (...args) => {
            const handle = await __origOpen(...args);
            const origWrite = handle.write.bind(handle);
            let writes = 0;
            handle.write = async (...wArgs) => {
              writes++;
              if (writes >= 2) throw new Error('Injected write failure');
              return origWrite(...wArgs);
            };
            return handle;
          };
        `;
        super(`${prelude}\n${filename}`, options);
        return;
      }
      super(filename, options);
    }
  }
  return { ...actual, Worker: FaultInjectingWorker };
});
import {
  loadIndexOffMainThread,
  saveIndexOffMainThread,
  type IndexCompatibility,
} from '../../src/search/indexStorage';
import * as atomicWrite from '../../src/util/atomicWrite';
import { cosineSimilarity } from '../../src/search/semanticMath';
import { SEARCH_INDEX_VERSION, type SearchIndexFile } from '../../src/search/types';

function makeIndex(chunkCount: number, dims = 4): SearchIndexFile {
  const packed = new Float32Array(chunkCount * dims);
  const chunks = Array.from({ length: chunkCount }, (_, i) => {
    const embedding = packed.subarray(i * dims, (i + 1) * dims);
    for (let j = 0; j < dims; j++) {
      embedding[j] = (((i + j) % 10) + 1) * 0.1;
    }
    return {
      id: `file-${i}.ts:1-2:hash`,
      path: `file-${i}.ts`,
      languageId: 'typescript',
      startLine: 1,
      endLine: 2,
      hash: 'hash',
      text: `export const v${i} = ${i};`,
      embedding,
    };
  });
  return {
    version: SEARCH_INDEX_VERSION,
    workspaceRoot: '/ws',
    modelPath: '/models/embed.gguf',
    includeGlobs: ['**/*'],
    excludeGlobs: ['**/node_modules/**'],
    maxFileSizeKb: 256,
    promptStyle: 'gemma',
    builtAt: 1_700_000_000_000,
    files: { 'file-0.ts': { mtimeMs: 1000, size: 24 } },
    chunks,
  };
}

function compatibilityFor(index: SearchIndexFile): IndexCompatibility {
  return {
    version: index.version,
    workspaceRoot: index.workspaceRoot,
    modelPath: index.modelPath,
    includeGlobs: index.includeGlobs,
    excludeGlobs: index.excludeGlobs,
    maxFileSizeKb: index.maxFileSizeKb,
    promptStyle: index.promptStyle,
  };
}

function startEventLoopGapTracker(): () => { ticks: number; maxGapMs: number } {
  let ticks = 0;
  let maxGapMs = 0;
  let last: number | null = null;
  let stopped = false;

  const tick = (): void => {
    if (stopped) return;
    const now = performance.now();
    // Initialize `last` on the first tick so synchronous worker spawn setup is excluded.
    if (last !== null) {
      const gap = now - last;
      if (gap > maxGapMs) maxGapMs = gap;
    }
    last = now;
    ticks += 1;
    setImmediate(tick);
  };
  setImmediate(tick);

  return () => {
    stopped = true;
    return { ticks, maxGapMs };
  };
}

describe('indexStorage off-main-thread load/save', () => {
  let root: string;

  beforeEach(async () => {
    // os.tmpdir() (the per-file temp folder under the temp guard), never
    // process.cwd(): a leaked folder must not reach the VSIX allow-list.
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'index-storage-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('saves and loads an index as packed Float32Array views without synchronous fs calls', async () => {
    const source = await fs.readFile(path.resolve('src/search/indexStorage.ts'), 'utf8');
    expect(source).not.toMatch(/Sync\(/);

    const indexPath = path.join(root, '.forge', 'embeddings.index.json');
    const index = makeIndex(2500);
    const expected = compatibilityFor(index);

    const stopTracker = startEventLoopGapTracker();
    await saveIndexOffMainThread(indexPath, index);
    const loaded = await loadIndexOffMainThread(indexPath, expected);
    const { ticks } = stopTracker();

    expect(loaded).not.toBeNull();
    expect(loaded?.chunks).toHaveLength(2500);
    expect(loaded?.chunks[0]?.embedding).toBeInstanceOf(Float32Array);
    expect(loaded?.chunks[0]?.embedding.buffer).toBe(loaded?.chunks[1]?.embedding.buffer);
    expect(loaded?.files['file-0.ts']).toEqual({ mtimeMs: 1000, size: 24 });
    expect(ticks).toBeGreaterThan(0);
  });

  it('publishes through the shared contention retry, carrying the save signal', async () => {
    const indexPath = path.join(root, '.forge', 'embeddings.index.json');
    const controller = new AbortController();
    const calls: Array<{ from: string; to: string; signal?: AbortSignal | undefined }> = [];
    const realRenameContended = atomicWrite.renameContended;
    vi.spyOn(atomicWrite, 'renameContended').mockImplementation(async (from, to, options) => {
      calls.push({ from, to, signal: options?.signal });
      await realRenameContended(from, to, options);
    });
    await saveIndexOffMainThread(indexPath, makeIndex(3), controller.signal);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.to).toBe(indexPath);
    expect(calls[0]?.from.startsWith(indexPath + '.tmp-')).toBe(true);
    expect(calls[0]?.signal).toBe(controller.signal);
    expect((await fs.stat(indexPath)).isFile()).toBe(true);
  });

  it('matches number[] cosineSimilarity scoring after Float32Array round-trip', async () => {
    const indexPath = path.join(root, '.forge', 'embeddings.index.json');
    const index = makeIndex(5, 4);
    const query = [0.25, 0.5, 0.75, 1.0];
    const numberVectors = index.chunks.map((c) => Array.from(c.embedding));
    const expectedScores = numberVectors.map((vec) => cosineSimilarity(query, vec));

    await saveIndexOffMainThread(indexPath, index);
    const loaded = await loadIndexOffMainThread(indexPath, compatibilityFor(index));
    expect(loaded).not.toBeNull();

    loaded?.chunks.forEach((chunk, i) => {
      const score = cosineSimilarity(query, chunk.embedding);
      expect(score).toBeCloseTo(expectedScores[i] ?? 0, 6);
    });
  });

  it('keeps the event loop ticking under 250 ms gap during 50k x 768 save and load', async () => {
    const indexPath = path.join(root, '.forge', 'embeddings.index.json');
    const index = makeIndex(50_000, 768);
    const expected = compatibilityFor(index);

    // 250 ms guards against main-thread JSON parse/stringify blocking (which took hundreds of ms
    // or crashed the extension host) while leaving headroom for GC and CI scheduling noise.
    let saveDone = false;
    const pendingSave = saveIndexOffMainThread(indexPath, index).then(() => {
      saveDone = true;
    });
    const stopSaveTracker = startEventLoopGapTracker();
    await vi.waitFor(() => expect(saveDone).toBe(true), { timeout: 30_000, interval: 5 });
    await pendingSave;
    const saveStats = stopSaveTracker();
    expect(saveStats.ticks).toBeGreaterThan(0);
    expect(saveStats.maxGapMs).toBeLessThan(250);

    let loadDone = false;
    const pendingLoad = loadIndexOffMainThread(indexPath, expected).then((result) => {
      loadDone = true;
      return result;
    });
    const stopLoadTracker = startEventLoopGapTracker();
    await vi.waitFor(() => expect(loadDone).toBe(true), { timeout: 30_000, interval: 5 });
    const loadStats = stopLoadTracker();
    expect(loadStats.ticks).toBeGreaterThan(0);
    expect(loadStats.maxGapMs).toBeLessThan(250);
    const loaded = await pendingLoad;
    expect(loaded?.chunks).toHaveLength(50_000);
  }, 60_000);

  it('returns null for an incompatible version-5 index without throwing', async () => {
    const indexPath = path.join(root, '.forge', 'embeddings.index.json');
    await fs.mkdir(path.dirname(indexPath), { recursive: true });
    await fs.writeFile(indexPath, JSON.stringify({ version: 5, chunks: [] }), 'utf8');

    const loaded = await loadIndexOffMainThread(indexPath, compatibilityFor(makeIndex(0)));
    expect(loaded).toBeNull();
  });

  it('rejects promptly when aborted before or during load', async () => {
    const indexPath = path.join(root, '.forge', 'embeddings.index.json');
    const index = makeIndex(100);
    await saveIndexOffMainThread(indexPath, index);

    const controller = new AbortController();
    const pending = loadIndexOffMainThread(indexPath, compatibilityFor(index), controller.signal);
    controller.abort(new DOMException('Cancelled', 'AbortError'));

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('saves atomically so a mid-write failure or abort preserves the previous index and leaves no temp file', async () => {
    const indexPath = path.join(root, '.forge', 'embeddings.index.json');
    const original = makeIndex(5, 4);
    await saveIndexOffMainThread(indexPath, original);
    const originalBytes = await fs.readFile(indexPath);

    const replacement = makeIndex(2000, 4);
    faultState.failNextSaveAfterFirstWrite = true;
    await expect(saveIndexOffMainThread(indexPath, replacement)).rejects.toThrow(
      /Injected write failure/,
    );

    expect(await fs.readFile(indexPath)).toEqual(originalBytes);
    const loadedAfterFail = await loadIndexOffMainThread(indexPath, compatibilityFor(original));
    expect(loadedAfterFail?.chunks).toHaveLength(5);
    const dirEntriesAfterFail = await fs.readdir(path.dirname(indexPath));
    expect(dirEntriesAfterFail.filter((name) => name.includes('.tmp-'))).toEqual([]);

    const controller = new AbortController();
    const largeReplacement = makeIndex(2000, 4);
    const pendingAbort = saveIndexOffMainThread(indexPath, largeReplacement, controller.signal);
    controller.abort(new DOMException('Cancelled', 'AbortError'));
    await expect(pendingAbort).rejects.toMatchObject({ name: 'AbortError' });

    expect(await fs.readFile(indexPath)).toEqual(originalBytes);
    const dirEntriesAfterAbort = await fs.readdir(path.dirname(indexPath));
    expect(dirEntriesAfterAbort.filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('streaming loader fails with parse_error on truncated files and corrupt chunks', async () => {
    const indexPath = path.join(root, '.forge', 'embeddings.index.json');
    const index = makeIndex(3, 4);
    await saveIndexOffMainThread(indexPath, index);
    const fullJson = await fs.readFile(indexPath, 'utf8');
    const expected = compatibilityFor(index);

    const chunksMarker = fullJson.indexOf('"chunks":[');
    const firstChunkEnd = fullJson.indexOf('}', chunksMarker + 10);
    const lastBracket = fullJson.lastIndexOf(']');

    const truncatedCases = [
      { label: 'in header', content: fullJson.slice(0, Math.floor(chunksMarker / 2)) },
      { label: 'in chunks', content: fullJson.slice(0, firstChunkEnd - 5) },
      { label: 'in tail', content: fullJson.slice(0, lastBracket + 1) },
    ];

    for (const testCase of truncatedCases) {
      await fs.writeFile(indexPath, testCase.content, 'utf8');
      const statuses: string[] = [];
      const loaded = await loadIndexOffMainThread(indexPath, expected, undefined, {
        streamThresholdBytes: 0,
        readBufferBytes: 16,
        onWorkerStatus: (status) => statuses.push(status),
      });
      expect(loaded, testCase.label).toBeNull();
      expect(statuses, testCase.label).toEqual(['parse_error']);
    }

    const corruptChunk = `${fullJson.slice(0, chunksMarker + 10)}{bad_json}]}`;
    await fs.writeFile(indexPath, corruptChunk, 'utf8');
    const corruptStatuses: string[] = [];
    const loadedCorrupt = await loadIndexOffMainThread(indexPath, expected, undefined, {
      streamThresholdBytes: 0,
      readBufferBytes: 16,
      onWorkerStatus: (status) => corruptStatuses.push(status),
    });
    expect(loadedCorrupt).toBeNull();
    expect(corruptStatuses).toEqual(['parse_error']);
  });

  it('streaming loader round-trips escaped quotes, backslashes, and multi-byte UTF-8 across tiny reads', async () => {
    const indexPath = path.join(root, '.forge', 'embeddings.index.json');
    const index = makeIndex(3, 4);
    index.chunks[0]!.text = 'const s = "escaped \\"quote\\" and \\\\ backslash"; // 🚀 日本語 café';
    index.chunks[1]!.text = 'trailing backslash \\\\ and "quotes" + "braces { [ ] } 🚀"';
    index.chunks[2]!.text = 'multi-byte boundary: 日本語テスト éàü 🚀';

    await saveIndexOffMainThread(indexPath, index);
    const statuses: string[] = [];
    const loaded = await loadIndexOffMainThread(indexPath, compatibilityFor(index), undefined, {
      streamThresholdBytes: 0,
      readBufferBytes: 7,
      onWorkerStatus: (status) => statuses.push(status),
    });

    expect(statuses).toEqual(['loaded']);
    expect(loaded).not.toBeNull();
    expect(loaded?.chunks).toHaveLength(3);
    expect(loaded?.chunks[0]?.text).toBe(index.chunks[0]?.text);
    expect(loaded?.chunks[1]?.text).toBe(index.chunks[1]?.text);
    expect(loaded?.chunks[2]?.text).toBe(index.chunks[2]?.text);
    expect(loaded?.files).toEqual(index.files);
  });
});
