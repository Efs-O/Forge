import { buildChunkSeeds } from './chunking';
import { openEligibleDocument } from './workspaceFiles';
import type { ServerTokenCounter } from './TokenCounter';
import type { EmbeddingPromptStyle } from './embeddingPrompts';
import type { ReindexOptions } from './backgroundReindex';
import type { SearchChunk } from './types';

const EMBEDDING_BATCH_SIZE = 24;

/**
 * Exactly the state `buildChunksForPaths` reads off an IndexManager — nothing
 * more. An IndexManager method cannot move on its own because it reaches into
 * private fields, so the caller hands over a narrow context instead of the
 * manager, and no `private` member has to widen.
 */
export interface ChunkBuildContext {
  workspaceRoot: string;
  maxFileSizeKb: number;
  tokenBudget: number;
  promptStyle: EmbeddingPromptStyle;
  tokenCounter: ServerTokenCounter;
  /** Bound by the caller so `EmbeddingClient`'s own `this` survives the call. */
  embedDocuments: (texts: string[], signal?: AbortSignal) => Promise<number[][]>;
}

/** Chunks every listed file into embedded, batch-sized pieces. */
export async function buildChunksForPaths(
  relativePaths: string[],
  context: ChunkBuildContext,
  options?: ReindexOptions,
): Promise<SearchChunk[]> {
  const signal = options?.signal;
  const onProgress = options?.onProgress;
  const chunks: SearchChunk[] = [];
  for (let fileIndex = 0; fileIndex < relativePaths.length; fileIndex++) {
    signal?.throwIfAborted();
    const relPath = relativePaths[fileIndex];
    if (!relPath) continue;
    const doc = await openEligibleDocument(context.workspaceRoot, relPath, context.maxFileSizeKb);
    if (doc) {
      const seeds = await buildChunkSeeds(
        doc,
        relPath,
        context.tokenBudget,
        context.promptStyle,
        context.tokenCounter,
        ...(signal ? [signal] : []),
      );
      for (let offset = 0; offset < seeds.length; offset += EMBEDDING_BATCH_SIZE) {
        signal?.throwIfAborted();
        const batch = seeds.slice(offset, offset + EMBEDDING_BATCH_SIZE);
        const embeddings = await context.embedDocuments(
          batch.map((seed) => seed.text),
          signal,
        );
        const dims = embeddings[0]?.length ?? 0;
        const packed = new Float32Array(batch.length * dims);
        batch.forEach((seed, index) => {
          const raw = embeddings[index];
          if (!raw) return;
          const target = packed.subarray(index * dims, (index + 1) * dims);
          target.set(raw);
          chunks.push({
            id: seed.id,
            path: seed.path,
            languageId: seed.languageId,
            startLine: seed.startLine,
            endLine: seed.endLine,
            hash: seed.hash,
            text: seed.text,
            embedding: target,
            ...(seed.symbolName ? { symbolName: seed.symbolName } : {}),
          });
        });
      }
    }
    onProgress?.({ completedFiles: fileIndex + 1, totalFiles: relativePaths.length });
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return chunks;
}
