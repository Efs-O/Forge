import * as crypto from 'node:crypto';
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
import { getLogger } from '../../src/util/logger';
import { cosineSimilarity } from '../../src/search/semanticMath';
import {
  SEARCH_INDEX_FILE_NAME,
  SEARCH_INDEX_VERSION,
  type SearchIndexFile,
} from '../../src/search/types';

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

function indexPathIn(root: string): string {
  return path.join(root, '.forge', SEARCH_INDEX_FILE_NAME);
}

interface PrefixFields {
  dims: number;
  count: number;
  headerLength: number;
  metadataLength: number;
}

function readPrefixFields(bytes: Buffer): PrefixFields {
  return {
    dims: bytes.readUInt32LE(12),
    count: bytes.readUInt32LE(16),
    headerLength: bytes.readUInt32LE(20),
    metadataLength: Number(bytes.readBigUInt64LE(24)),
  };
}

function flippedCopy(bytes: Buffer, offset: number, xor: number): Buffer {
  const copy = Buffer.from(bytes);
  copy.writeUInt8(copy.readUInt8(offset) ^ xor, offset);
  return copy;
}

/**
 * Replaces the header region and rebuilds the file with a CORRECT digest, so a
 * test can isolate the header shape checks from the digest check.
 */
function rebuildWithHeader(bytes: Buffer, newHeaderBytes: Buffer): Buffer {
  const { headerLength, metadataLength } = readPrefixFields(bytes);
  const prefix = Buffer.alloc(32);
  bytes.copy(prefix, 0, 0, 32);
  prefix.writeUInt32LE(newHeaderBytes.length, 20);
  const metadataStart = 32 + headerLength;
  const metadata = bytes.subarray(metadataStart, metadataStart + metadataLength);
  const vectors = bytes.subarray(metadataStart + metadataLength, bytes.length - 32);
  const body = Buffer.concat([prefix, newHeaderBytes, metadata, vectors]);
  const digest = crypto.createHash('sha256').update(body).digest();
  return Buffer.concat([body, digest]);
}

/**
 * Replaces the metadata region and rebuilds the file with a CORRECT digest:
 * the mirror of rebuildWithHeader, isolating the chunk-schema checks from the
 * digest check.
 */
function rebuildWithMetadata(bytes: Buffer, newMetadataBytes: Buffer): Buffer {
  const { headerLength, metadataLength } = readPrefixFields(bytes);
  const prefix = Buffer.alloc(32);
  bytes.copy(prefix, 0, 0, 32);
  prefix.writeBigUInt64LE(BigInt(newMetadataBytes.length), 24);
  const header = bytes.subarray(32, 32 + headerLength);
  const vectors = bytes.subarray(32 + headerLength + metadataLength, bytes.length - 32);
  const body = Buffer.concat([prefix, header, newMetadataBytes, vectors]);
  const digest = crypto.createHash('sha256').update(body).digest();
  return Buffer.concat([body, digest]);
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

    const indexPath = indexPathIn(root);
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
    const indexPath = indexPathIn(root);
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
    const indexPath = indexPathIn(root);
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
    const indexPath = indexPathIn(root);
    const index = makeIndex(50_000, 768);
    const expected = compatibilityFor(index);

    // 250 ms guards against main-thread work blocking the extension host (the
    // old JSON path parsed and stringified hundreds of MB on this thread) while
    // leaving headroom for GC and CI scheduling noise.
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

  it('returns null with status incompatible for a version-6 JSON file at the binary path', async () => {
    const indexPath = indexPathIn(root);
    await fs.mkdir(path.dirname(indexPath), { recursive: true });
    const legacyJson = JSON.stringify({
      version: 6,
      workspaceRoot: '/ws',
      modelPath: '/models/embed.gguf',
      includeGlobs: ['**/*'],
      excludeGlobs: [],
      maxFileSizeKb: 256,
      promptStyle: 'gemma',
      builtAt: 1_700_000_000_000,
      files: {},
      chunks: [],
    });
    expect(legacyJson.length).toBeGreaterThan(32);
    await fs.writeFile(indexPath, legacyJson, 'utf8');

    const statuses: string[] = [];
    const loaded = await loadIndexOffMainThread(
      indexPath,
      compatibilityFor(makeIndex(0)),
      undefined,
      {
        onWorkerStatus: (status) => statuses.push(status),
      },
    );
    expect(loaded).toBeNull();
    expect(statuses).toEqual(['incompatible']);
  });

  it('returns null with status incompatible for another binary format version', async () => {
    const indexPath = indexPathIn(root);
    const index = makeIndex(3, 4);
    await saveIndexOffMainThread(indexPath, index);
    const bytes = await fs.readFile(indexPath);
    bytes.writeUInt32LE(SEARCH_INDEX_VERSION - 1, 8);
    await fs.writeFile(indexPath, bytes);

    const statuses: string[] = [];
    const loaded = await loadIndexOffMainThread(indexPath, compatibilityFor(index), undefined, {
      onWorkerStatus: (status) => statuses.push(status),
    });
    expect(loaded).toBeNull();
    expect(statuses).toEqual(['incompatible']);
  });

  it('returns null with status incompatible when the model path differs', async () => {
    const indexPath = indexPathIn(root);
    const index = makeIndex(3, 4);
    await saveIndexOffMainThread(indexPath, index);
    const expected = { ...compatibilityFor(index), modelPath: '/models/other.gguf' };

    const statuses: string[] = [];
    const loaded = await loadIndexOffMainThread(indexPath, expected, undefined, {
      onWorkerStatus: (status) => statuses.push(status),
    });
    expect(loaded).toBeNull();
    expect(statuses).toEqual(['incompatible']);
  });

  it('rejects promptly when aborted before or during load', async () => {
    const indexPath = indexPathIn(root);
    const index = makeIndex(100);
    await saveIndexOffMainThread(indexPath, index);

    const controller = new AbortController();
    const pending = loadIndexOffMainThread(indexPath, compatibilityFor(index), controller.signal);
    controller.abort(new DOMException('Cancelled', 'AbortError'));

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('saves atomically so a mid-write failure or abort preserves the previous index and leaves no temp file', async () => {
    const indexPath = indexPathIn(root);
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

  it('round-trips vectors byte-for-byte and metadata exactly, including escaped text', async () => {
    const indexPath = indexPathIn(root);
    const index = makeIndex(4, 4);
    index.chunks[0]!.text =
      'const s = "escaped \\"quote\\" and \\\\ backslash";\nnext line // 🚀 日本語 café';
    index.chunks[1]!.text = 'u+2028 line separator \u2028 and \t tab and "quotes" { [ ] }';
    index.chunks[2]!.symbolName = 'runWithSymbol';
    index.chunks[3]!.text = 'plain';

    await saveIndexOffMainThread(indexPath, index);
    const loaded = await loadIndexOffMainThread(indexPath, compatibilityFor(index));
    expect(loaded).not.toBeNull();
    expect(loaded?.chunks).toHaveLength(4);

    for (let i = 0; i < index.chunks.length; i++) {
      const source = index.chunks[i]!;
      const roundTripped = loaded?.chunks[i];
      expect(roundTripped, `chunk ${i}`).toBeDefined();
      const sourceBytes = Buffer.from(
        source.embedding.buffer,
        source.embedding.byteOffset,
        source.embedding.byteLength,
      );
      const loadedBytes = Buffer.from(
        roundTripped!.embedding.buffer,
        roundTripped!.embedding.byteOffset,
        roundTripped!.embedding.byteLength,
      );
      expect(loadedBytes.equals(sourceBytes), `chunk ${i} vector bytes`).toBe(true);
      expect(roundTripped!.id).toBe(source.id);
      expect(roundTripped!.path).toBe(source.path);
      expect(roundTripped!.languageId).toBe(source.languageId);
      expect(roundTripped!.startLine).toBe(source.startLine);
      expect(roundTripped!.endLine).toBe(source.endLine);
      expect(roundTripped!.hash).toBe(source.hash);
      expect(roundTripped!.text).toBe(source.text);
      expect(roundTripped!.symbolName).toBe(source.symbolName);
    }
    expect(loaded?.files).toEqual(index.files);
    expect(loaded?.builtAt).toBe(index.builtAt);
  });

  it('round-trips an empty index', async () => {
    const indexPath = indexPathIn(root);
    const index = makeIndex(0);
    await saveIndexOffMainThread(indexPath, index);

    const statuses: string[] = [];
    const loaded = await loadIndexOffMainThread(indexPath, compatibilityFor(index), undefined, {
      onWorkerStatus: (status) => statuses.push(status),
    });
    expect(statuses).toEqual(['loaded']);
    expect(loaded).not.toBeNull();
    expect(loaded?.chunks).toHaveLength(0);
    expect(loaded?.files).toEqual(index.files);
    expect(loaded?.version).toBe(SEARCH_INDEX_VERSION);
  });

  it('writes a file whose size equals the format formula', async () => {
    const indexPath = indexPathIn(root);
    const index = makeIndex(7, 6);
    await saveIndexOffMainThread(indexPath, index);
    const fileBytes = await fs.readFile(indexPath);
    const { dims, count, headerLength, metadataLength } = readPrefixFields(fileBytes);
    expect(dims).toBe(6);
    expect(count).toBe(7);

    const header = {
      version: index.version,
      workspaceRoot: index.workspaceRoot,
      modelPath: index.modelPath,
      includeGlobs: index.includeGlobs,
      excludeGlobs: index.excludeGlobs,
      maxFileSizeKb: index.maxFileSizeKb,
      promptStyle: index.promptStyle,
      builtAt: index.builtAt,
      files: index.files,
    };
    let metadataBytes = 0;
    for (const chunk of index.chunks) {
      const meta = {
        id: chunk.id,
        path: chunk.path,
        languageId: chunk.languageId,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        hash: chunk.hash,
        text: chunk.text,
        ...(chunk.symbolName !== undefined ? { symbolName: chunk.symbolName } : {}),
      };
      metadataBytes += Buffer.byteLength(JSON.stringify(meta), 'utf8') + 1;
    }
    const headerBytes = Buffer.byteLength(JSON.stringify(header), 'utf8');
    expect(headerLength).toBe(headerBytes);
    expect(metadataLength).toBe(metadataBytes);
    expect(fileBytes.length).toBe(32 + headerBytes + metadataBytes + count * dims * 4 + 32);
  });

  it('returns null with status corrupt for truncated files', async () => {
    const indexPath = indexPathIn(root);
    const index = makeIndex(6, 8);
    await saveIndexOffMainThread(indexPath, index);
    const full = await fs.readFile(indexPath);
    const expected = compatibilityFor(index);
    const { headerLength, metadataLength } = readPrefixFields(full);
    const vectorStart = 32 + headerLength + metadataLength;

    const cases = [
      { label: 'in prefix', bytes: full.subarray(0, 16) },
      { label: 'in header', bytes: full.subarray(0, 32 + Math.floor(headerLength / 2)) },
      {
        label: 'in metadata',
        bytes: full.subarray(0, 32 + headerLength + Math.floor(metadataLength / 2)),
      },
      { label: 'in vectors', bytes: full.subarray(0, vectorStart + 4) },
      { label: 'in digest', bytes: full.subarray(0, full.length - 16) },
    ];

    for (const testCase of cases) {
      await fs.writeFile(indexPath, testCase.bytes);
      const statuses: string[] = [];
      const loaded = await loadIndexOffMainThread(indexPath, expected, undefined, {
        onWorkerStatus: (status) => statuses.push(status),
      });
      expect(loaded, testCase.label).toBeNull();
      expect(statuses, testCase.label).toEqual(['corrupt']);
    }
  });

  it('returns null with status corrupt for a flipped byte in header, metadata or vectors', async () => {
    const indexPath = indexPathIn(root);
    const index = makeIndex(6, 8);
    await saveIndexOffMainThread(indexPath, index);
    const full = await fs.readFile(indexPath);
    const expected = compatibilityFor(index);
    const { headerLength, metadataLength } = readPrefixFields(full);
    const vectorStart = 32 + headerLength + metadataLength;

    const builtAtMarker = '"builtAt":1700000000000';
    const builtAtAt = full.indexOf(builtAtMarker);
    expect(builtAtAt).toBeGreaterThan(-1);

    const cases = [
      {
        label: 'in header, breaking its JSON',
        bytes: flippedCopy(full, full.indexOf(0x22, 32), 0x01),
      },
      {
        label: 'in header, leaving it valid (a builtAt digit)',
        bytes: flippedCopy(full, builtAtAt + builtAtMarker.length - 1, 0x01),
      },
      { label: 'in metadata', bytes: flippedCopy(full, 32 + headerLength + 5, 0x01) },
      { label: 'in vectors', bytes: flippedCopy(full, vectorStart + 2, 0xff) },
    ];

    for (const testCase of cases) {
      await fs.writeFile(indexPath, testCase.bytes);
      const statuses: string[] = [];
      const loaded = await loadIndexOffMainThread(indexPath, expected, undefined, {
        onWorkerStatus: (status) => statuses.push(status),
      });
      expect(loaded, testCase.label).toBeNull();
      expect(statuses, testCase.label).toEqual(['corrupt']);
    }
  });

  it('returns null with status corrupt for a header of null or [] with a correct digest', async () => {
    const indexPath = indexPathIn(root);
    const index = makeIndex(3, 4);
    await saveIndexOffMainThread(indexPath, index);
    const full = await fs.readFile(indexPath);
    const expected = compatibilityFor(index);

    for (const headerBytes of [Buffer.from('null', 'utf8'), Buffer.from('[]', 'utf8')]) {
      await fs.writeFile(indexPath, rebuildWithHeader(full, headerBytes));
      const statuses: string[] = [];
      const loaded = await loadIndexOffMainThread(indexPath, expected, undefined, {
        onWorkerStatus: (status) => statuses.push(status),
      });
      expect(loaded, headerBytes.toString()).toBeNull();
      expect(statuses, headerBytes.toString()).toEqual(['corrupt']);
    }
  });

  it('returns null with a warning for a correct digest that fails the schema', async () => {
    const indexPath = indexPathIn(root);
    const index = makeIndex(3, 4);
    await saveIndexOffMainThread(indexPath, index);
    const full = await fs.readFile(indexPath);
    const expected = compatibilityFor(index);
    const warning = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);

    // Both files keep a correct digest: the worker accepts them and the
    // main-thread schema check is what rejects them, with a warning.
    const { headerLength, metadataLength } = readPrefixFields(full);
    const headerText = full.subarray(32, 32 + headerLength).toString('utf8');
    expect(headerText).toContain('"builtAt":1700000000000');
    const damagedHeader = headerText.replace(
      '"builtAt":1700000000000',
      '"builtAt":"1700000000000"',
    );
    await fs.writeFile(indexPath, rebuildWithHeader(full, Buffer.from(damagedHeader, 'utf8')));
    const headerStatuses: string[] = [];
    const headerLoaded = await loadIndexOffMainThread(indexPath, expected, undefined, {
      onWorkerStatus: (status) => headerStatuses.push(status),
    });
    expect(headerLoaded).toBeNull();
    expect(headerStatuses).toEqual(['loaded']);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('unreadable'));

    warning.mockClear();
    const metadata = full
      .subarray(32 + headerLength, 32 + headerLength + metadataLength)
      .toString('utf8');
    expect(metadata).toContain('"startLine":1');
    const damagedMetadata = metadata.replace('"startLine":1', '"startLine":"1"');
    await fs.writeFile(indexPath, rebuildWithMetadata(full, Buffer.from(damagedMetadata, 'utf8')));
    const metaStatuses: string[] = [];
    const metaLoaded = await loadIndexOffMainThread(indexPath, expected, undefined, {
      onWorkerStatus: (status) => metaStatuses.push(status),
    });
    expect(metaLoaded).toBeNull();
    expect(metaStatuses).toEqual(['loaded']);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('unreadable'));
  });

  it('returns null with status corrupt for a zero-filled vector block', async () => {
    const indexPath = indexPathIn(root);
    const index = makeIndex(6, 8);
    await saveIndexOffMainThread(indexPath, index);
    const full = await fs.readFile(indexPath);
    const { count, dims, headerLength, metadataLength } = readPrefixFields(full);
    const vectorStart = 32 + headerLength + metadataLength;
    const zeroed = Buffer.from(full);
    zeroed.fill(0, vectorStart, vectorStart + count * dims * 4);
    await fs.writeFile(indexPath, zeroed);

    const statuses: string[] = [];
    const loaded = await loadIndexOffMainThread(indexPath, compatibilityFor(index), undefined, {
      onWorkerStatus: (status) => statuses.push(status),
    });
    expect(loaded).toBeNull();
    expect(statuses).toEqual(['corrupt']);
  });

  it('returns without allocating when declared counts are huge in a small file', async () => {
    const indexPath = indexPathIn(root);
    const index = makeIndex(3, 4);
    await saveIndexOffMainThread(indexPath, index);
    const full = await fs.readFile(indexPath);
    const huge = Buffer.from(full);
    huge.writeUInt32LE(0xffffffff, 16);
    await fs.writeFile(indexPath, huge);

    const statuses: string[] = [];
    const loaded = await loadIndexOffMainThread(indexPath, compatibilityFor(index), undefined, {
      onWorkerStatus: (status, message) => statuses.push(`${status}: ${message ?? ''}`),
    });
    expect(loaded).toBeNull();
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toContain('corrupt');
    expect(statuses[0]).toContain('declared sizes do not match');
  });

  it('answers missing for a vanished file and read_error for a folder at the index path', async () => {
    const indexPath = indexPathIn(root);
    await fs.mkdir(path.dirname(indexPath), { recursive: true });

    const missingStatuses: string[] = [];
    const missing = await loadIndexOffMainThread(
      indexPath,
      compatibilityFor(makeIndex(0)),
      undefined,
      { onWorkerStatus: (status) => missingStatuses.push(status) },
    );
    expect(missing).toBeNull();
    expect(missingStatuses).toEqual(['missing']);

    // Open succeeds on a folder but every read through the handle fails, which
    // is a read failure, not corruption.
    await fs.mkdir(indexPath, { recursive: true });
    const folderStatuses: string[] = [];
    const folder = await loadIndexOffMainThread(
      indexPath,
      compatibilityFor(makeIndex(0)),
      undefined,
      { onWorkerStatus: (status) => folderStatuses.push(status) },
    );
    expect(folder).toBeNull();
    expect(folderStatuses).toEqual(['read_error']);
  });
});
