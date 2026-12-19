import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import {
  searchChunkSchema,
  searchIndexFileSchema,
  type SearchChunk,
  type SearchIndexFile,
} from './types';
import type { EmbeddingPromptStyle } from './embeddingPrompts';
import { describeError } from '../util/describeError';
import { getLogger } from '../util/logger';

export interface IndexCompatibility {
  version: number;
  workspaceRoot: string;
  modelPath: string;
  includeGlobs: string[];
  excludeGlobs: string[];
  maxFileSizeKb: number;
  promptStyle: EmbeddingPromptStyle;
}

const VALIDATE_BATCH_SIZE = 1000;
const searchIndexHeaderSchema = searchIndexFileSchema.omit({ chunks: true });

type WorkerLoadReply =
  | { ok: true; status: 'missing' | 'incompatible' }
  | { ok: true; status: 'read_error' | 'parse_error'; message: string }
  | { ok: true; status: 'loaded'; value: unknown }
  | { ok: false; message: string };

type WorkerSaveReply = { ok: true } | { ok: false; message: string };

const LOAD_WORKER_SCRIPT = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs/promises');

(async () => {
  const { indexPath, expected } = workerData;
  let raw;
  try {
    raw = await fs.readFile(indexPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      parentPort.postMessage({ ok: true, status: 'missing' });
      return;
    }
    parentPort.postMessage({ ok: true, status: 'read_error', message: err && err.message ? err.message : String(err) });
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    parentPort.postMessage({ ok: true, status: 'parse_error', message: err && err.message ? err.message : String(err) });
    return;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    parentPort.postMessage({ ok: true, status: 'incompatible' });
    return;
  }

  const compatible =
    parsed.version === expected.version &&
    parsed.workspaceRoot === expected.workspaceRoot &&
    parsed.modelPath === expected.modelPath &&
    JSON.stringify(parsed.includeGlobs) === JSON.stringify(expected.includeGlobs) &&
    JSON.stringify(parsed.excludeGlobs) === JSON.stringify(expected.excludeGlobs) &&
    parsed.maxFileSizeKb === expected.maxFileSizeKb &&
    parsed.promptStyle === expected.promptStyle;

  if (!compatible) {
    parentPort.postMessage({ ok: true, status: 'incompatible' });
    return;
  }

  parentPort.postMessage({ ok: true, status: 'loaded', value: parsed });
})().catch((err) => {
  parentPort.postMessage({ ok: false, message: err && err.message ? err.message : String(err) });
});
`;

const SAVE_WORKER_SCRIPT = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs/promises');
const path = require('node:path');

(async () => {
  const { indexPath, index } = workerData;
  const serialized = JSON.stringify(index, null, 2);
  await fs.mkdir(path.dirname(indexPath), { recursive: true });
  await fs.writeFile(indexPath, serialized, 'utf8');
  parentPort.postMessage({ ok: true });
})().catch((err) => {
  parentPort.postMessage({ ok: false, message: err && err.message ? err.message : String(err) });
});
`;

function runWorker<TReply>(
  script: string,
  workerData: unknown,
  signal?: AbortSignal,
): Promise<TReply> {
  signal?.throwIfAborted();
  return new Promise<TReply>((resolve, reject) => {
    const worker = new Worker(script, { eval: true, workerData });
    let settled = false;

    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate().catch(() => {});
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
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
  value: unknown,
  indexPath: string,
  signal?: AbortSignal,
): Promise<SearchIndexFile | null> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const headerResult = searchIndexHeaderSchema.safeParse(value);
  if (!headerResult.success) {
    getLogger().warn(
      `search: index ${indexPath} is unreadable and will be rebuilt: ${headerResult.error.message}`,
    );
    return null;
  }

  const rawChunks: unknown = Reflect.get(value, 'chunks');
  if (!Array.isArray(rawChunks)) {
    getLogger().warn(
      `search: index ${indexPath} is unreadable and will be rebuilt: missing chunks`,
    );
    return null;
  }

  const chunks: SearchChunk[] = [];
  for (let offset = 0; offset < rawChunks.length; offset += VALIDATE_BATCH_SIZE) {
    signal?.throwIfAborted();
    const batch = rawChunks.slice(offset, offset + VALIDATE_BATCH_SIZE);
    const parsed = z.array(searchChunkSchema).safeParse(batch);
    if (!parsed.success) {
      getLogger().warn(
        `search: index ${indexPath} is unreadable and will be rebuilt: ${parsed.error.message}`,
      );
      return null;
    }
    chunks.push(...parsed.data);
    if (offset + VALIDATE_BATCH_SIZE < rawChunks.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  return { ...headerResult.data, chunks };
}

/**
 * Read and parse the search index in a worker thread so a 300+ MB JSON file
 * never blocks the extension host event loop, then validate chunks in yielded
 * batches.
 */
export async function loadIndexOffMainThread(
  indexPath: string,
  expected: IndexCompatibility,
  signal?: AbortSignal,
): Promise<SearchIndexFile | null> {
  const reply = await runWorker<WorkerLoadReply>(
    LOAD_WORKER_SCRIPT,
    { indexPath, expected },
    signal,
  );
  if (!reply.ok) {
    throw new Error(`search: index load worker failed: ${reply.message}`);
  }
  if (reply.status === 'missing' || reply.status === 'incompatible') {
    return null;
  }
  if (reply.status === 'read_error') {
    getLogger().warn(`search: reading index ${indexPath} failed: ${reply.message}`);
    return null;
  }
  if (reply.status === 'parse_error') {
    getLogger().warn(
      `search: index ${indexPath} is not JSON and will be rebuilt: ${describeError(reply.message)}`,
    );
    return null;
  }
  if (reply.status === 'loaded') {
    return validateIndexInBatches(reply.value, indexPath, signal);
  }
  return null;
}

/**
 * Serialize and write the search index in a worker thread so JSON.stringify of
 * hundreds of megabytes never blocks the extension host event loop.
 */
export async function saveIndexOffMainThread(
  indexPath: string,
  index: SearchIndexFile,
  signal?: AbortSignal,
): Promise<void> {
  const reply = await runWorker<WorkerSaveReply>(SAVE_WORKER_SCRIPT, { indexPath, index }, signal);
  if (!reply.ok) {
    throw new Error(`search: saving index ${indexPath} failed: ${reply.message}`);
  }
}
