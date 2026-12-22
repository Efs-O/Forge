import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import { Worker, type TransferListItem } from 'node:worker_threads';
import { z } from 'zod';
import {
  searchChunkMetaSchema,
  searchIndexHeaderSchema,
  type SearchChunk,
  type SearchChunkMeta,
  type SearchIndexFile,
} from './types';
import type { EmbeddingPromptStyle } from './embeddingPrompts';
import { renameContended } from '../util/atomicWrite';
import { describeError } from '../util/describeError';
import { getLogger } from '../util/logger';
import { removeSupersededIndexFiles } from './indexCleanup';
import { LOAD_WORKER_SCRIPT, SAVE_WORKER_SCRIPT } from './indexStorageWorkers';

export interface IndexCompatibility {
  version: number;
  workspaceRoot: string;
  modelPath: string;
  includeGlobs: string[];
  excludeGlobs: string[];
  maxFileSizeKb: number;
  promptStyle: EmbeddingPromptStyle;
}

export interface LoadIndexOptions {
  /** Test-only: observe the raw worker reply status. */
  onWorkerStatus?: (status: string, message?: string) => void;
}
const VALIDATE_BATCH_SIZE = 1000;
const PACK_BATCH_SIZE = 5000;

type WorkerLoadReply =
  | { ok: true; status: 'missing' | 'incompatible' }
  | { ok: true; status: 'read_error' | 'corrupt'; message: string }
  | {
      ok: true;
      status: 'loaded';
      header: unknown;
      chunksMeta: unknown[];
      vectorBuffer: ArrayBuffer;
      dims: number;
    }
  | { ok: false; message: string };

type WorkerSaveReply = { ok: true } | { ok: false; message: string };

function runWorker<TReply>(
  script: string,
  workerData: unknown,
  signal?: AbortSignal,
  transferList?: TransferListItem[],
): Promise<TReply> {
  signal?.throwIfAborted();
  return new Promise<TReply>((resolve, reject) => {
    const worker = new Worker(script, {
      eval: true,
      workerData,
      ...(transferList ? { transferList } : {}),
    });
    let settled = false;

    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const reason = signal?.reason instanceof Error ? signal.reason : new Error('Aborted');
      void worker
        .terminate()
        .catch(() => {})
        .finally(() => reject(reason));
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    worker.once('message', (msg: TReply) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(msg);
    });

    worker.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    worker.once('exit', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Index storage worker exited unexpectedly with code ${code}.`));
    });
  });
}

async function validateIndexInBatches(
  header: unknown,
  chunksMeta: unknown[],
  vectorBuffer: ArrayBuffer,
  dims: number,
  indexPath: string,
  signal?: AbortSignal,
): Promise<SearchIndexFile | null> {
  const headerResult = searchIndexHeaderSchema.safeParse(header);
  if (!headerResult.success) {
    getLogger().warn(
      `search: index ${indexPath} is unreadable and was not loaded; the next reindex replaces it: ${headerResult.error.message}`,
    );
    return null;
  }

  const expectedBytes = chunksMeta.length * dims * Float32Array.BYTES_PER_ELEMENT;
  if (vectorBuffer.byteLength < expectedBytes) {
    getLogger().warn(
      `search: index ${indexPath} is unreadable and was not loaded; the next reindex replaces it: truncated vector buffer`,
    );
    return null;
  }

  const chunks: SearchChunk[] = [];
  for (let offset = 0; offset < chunksMeta.length; offset += VALIDATE_BATCH_SIZE) {
    signal?.throwIfAborted();
    const batch = chunksMeta.slice(offset, offset + VALIDATE_BATCH_SIZE);
    const parsed = z.array(searchChunkMetaSchema).safeParse(batch);
    if (!parsed.success) {
      getLogger().warn(
        `search: index ${indexPath} is unreadable and was not loaded; the next reindex replaces it: ${parsed.error.message}`,
      );
      return null;
    }
    for (let i = 0; i < parsed.data.length; i++) {
      const meta = parsed.data[i];
      if (!meta) continue;
      const byteOffset = (offset + i) * dims * Float32Array.BYTES_PER_ELEMENT;
      chunks.push({
        ...meta,
        embedding: new Float32Array(vectorBuffer, byteOffset, dims),
      });
    }
    if (offset + VALIDATE_BATCH_SIZE < chunksMeta.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  return { ...headerResult.data, chunks };
}

/**
 * Read the binary search index in a worker thread into one packed vector
 * buffer, transfer that buffer back to the main thread, and validate chunk
 * metadata in yielded batches. A damaged file returns null with a warning
 * instead of throwing, so a rebuild can follow when the settings allow one.
 */
export async function loadIndexOffMainThread(
  indexPath: string,
  expected: IndexCompatibility,
  signal?: AbortSignal,
  options?: LoadIndexOptions,
): Promise<SearchIndexFile | null> {
  const reply = await runWorker<WorkerLoadReply>(
    LOAD_WORKER_SCRIPT,
    { indexPath, expected },
    signal,
  );
  if (!reply.ok) {
    throw new Error(`search: index load worker failed: ${reply.message}`);
  }
  options?.onWorkerStatus?.(reply.status, 'message' in reply ? reply.message : undefined);
  if (reply.status === 'missing' || reply.status === 'incompatible') return null;
  if (reply.status === 'read_error') {
    getLogger().warn(`search: reading index ${indexPath} failed: ${reply.message}`);
    return null;
  }
  if (reply.status === 'corrupt') {
    getLogger().warn(
      `search: index ${indexPath} is damaged and was not loaded; the next reindex replaces it: ${describeError(reply.message)}`,
    );
    return null;
  }
  if (reply.status === 'loaded') {
    return validateIndexInBatches(
      reply.header,
      reply.chunksMeta,
      reply.vectorBuffer,
      reply.dims,
      indexPath,
      signal,
    );
  }
  return null;
}

/**
 * Pack chunk vectors into a contiguous Float32Array buffer, transfer it to a
 * worker thread alongside small chunk metadata, and write the binary index on
 * the worker thread so the extension host event loop never blocks. The worker
 * only writes a temp file; this thread publishes it with a rename, behind a
 * final abort check — an aborted save rejects before the rename runs, so a
 * cancelled run never overwrites the index file on disk. Once the rename has
 * published the file, superseded index files are removed.
 */
export async function saveIndexOffMainThread(
  indexPath: string,
  index: SearchIndexFile,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const { chunks, ...header } = index;
  const chunkCount = chunks.length;
  const dims = chunkCount > 0 ? (chunks[0]?.embedding.length ?? 0) : 0;
  const packed = new Float32Array(chunkCount * dims);
  const chunksMeta = new Array<SearchChunkMeta>(chunkCount);

  for (let i = 0; i < chunkCount; i++) {
    if (i > 0 && i % PACK_BATCH_SIZE === 0) {
      signal?.throwIfAborted();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const chunk = chunks[i];
    if (!chunk) continue;
    if (chunk.embedding.length !== dims) {
      throw new Error(
        `search: inconsistent embedding dimension at chunk ${i}: expected ${dims}, got ${chunk.embedding.length}`,
      );
    }
    packed.set(chunk.embedding, i * dims);
    chunksMeta[i] = {
      id: chunk.id,
      path: chunk.path,
      languageId: chunk.languageId,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      hash: chunk.hash,
      text: chunk.text,
      ...(chunk.symbolName !== undefined ? { symbolName: chunk.symbolName } : {}),
    };
  }

  const tempPath = `${indexPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    const reply = await runWorker<WorkerSaveReply>(
      SAVE_WORKER_SCRIPT,
      {
        indexPath,
        tempPath,
        header,
        chunksMeta,
        vectorBuffer: packed.buffer,
        dims,
      },
      signal,
      [packed.buffer],
    );
    if (!reply.ok) {
      throw new Error(`search: saving index ${indexPath} failed: ${reply.message}`);
    }
    // The rename is the only step that publishes the file, and it runs here on
    // the main thread only when the reply arrived un-aborted: an abort during
    // the worker's write rejects in runWorker, so this point is never reached.
    // A reader still holding the old index open makes Windows answer EPERM or
    // EBUSY, so the shared contention retry runs the publish; the save's signal
    // stops the retries when the run is cancelled.
    signal?.throwIfAborted();
    await renameContended(tempPath, indexPath, { signal });
    // The index is published, so cleanup runs without the save's signal: the
    // old JSON file and dead-pid temp files are removed, and a failed removal
    // is logged by the cleanup itself and retried by the next save.
    await removeSupersededIndexFiles(indexPath);
  } catch (err) {
    await fs.rm(tempPath, { force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
    throw err;
  }
}
