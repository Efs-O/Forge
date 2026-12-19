import type { EmbeddingBackend } from '../backend/EmbeddingBackend';
import type { SearchResultSummary } from './types';

export interface ReindexProgress {
  completedFiles: number;
  totalFiles: number;
}

export interface ReindexOptions {
  signal?: AbortSignal;
  onProgress?: (progress: ReindexProgress) => void;
  startTimeoutMs?: number;
}

export interface ActiveBackgroundReindex {
  promise: Promise<SearchResultSummary>;
  controller: AbortController;
  progressListeners: Set<(progress: ReindexProgress) => void>;
  waiters: Set<symbol>;
  lastProgress: ReindexProgress | null;
}

/**
 * Joins an active single-flight background reindex run. Cancelling the caller's
 * signal stops only that caller's wait unless no other callers remain.
 */
export function joinBackgroundReindex(
  entry: ActiveBackgroundReindex,
  options?: ReindexOptions,
): Promise<SearchResultSummary> {
  const signal = options?.signal;
  const onProgress = options?.onProgress;
  if (onProgress) entry.progressListeners.add(onProgress);
  const waiter = Symbol('reindex-waiter');
  entry.waiters.add(waiter);

  return new Promise<SearchResultSummary>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      entry.waiters.delete(waiter);
      if (onProgress) entry.progressListeners.delete(onProgress);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      // Stop this caller's wait immediately; abort the shared background run only if no other caller is waiting on it.
      if (entry.waiters.size === 0) {
        entry.controller.abort(signal?.reason);
      }
      reject(
        signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'),
      );
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    entry.promise.then(
      (summary) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(summary);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * Starts the embedding backend with an optional wall-clock timeout so a
 * background reindex cannot hang indefinitely on a stuck server start.
 */
export async function startBackendWithTimeout(
  backend: EmbeddingBackend,
  signal?: AbortSignal,
  startTimeoutMs?: number,
): Promise<void> {
  if (startTimeoutMs === undefined) {
    await backend.start(signal);
    return;
  }
  const timeoutSignal = AbortSignal.timeout(startTimeoutMs);
  const startSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    await backend.start(startSignal);
  } catch (error) {
    if (timeoutSignal.aborted && !signal?.aborted) {
      throw new Error(`Embedding server start timed out after ${startTimeoutMs}ms.`);
    }
    throw error;
  }
}
