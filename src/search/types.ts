import { z } from 'zod';
import type { EmbeddingPromptStyle } from './embeddingPrompts';

/** The index format this build writes. Bump it together with `IndexManager`'s
 *  history comment; a file at any other version is rebuilt, not read. */
export const SEARCH_INDEX_VERSION = 7;

/** The semantic index file this build writes: little-endian binary holding
 *  raw float32 vectors, one JSON metadata line per chunk and a SHA-256 digest
 *  of every byte before it. A `.json` holding binary would mislead every
 *  reader, so the new format got its own name. */
export const SEARCH_INDEX_FILE_NAME = 'embeddings.index.bin';

/** The same index under version 6 and earlier: decimal-text JSON. The first
 *  successful save of the new index removes a file at this name, and the temp
 *  files of both names whose process has died (`src/search/indexCleanup.ts`). */
export const LEGACY_SEARCH_INDEX_FILE_NAME = 'embeddings.index.json';

/** The chunk metadata record, without the embedding vector. */
export const searchChunkMetaSchema = z.object({
  id: z.string(),
  path: z.string(),
  languageId: z.string(),
  startLine: z.number(),
  endLine: z.number(),
  hash: z.string(),
  text: z.string(),
  symbolName: z.string().optional(),
});

export type SearchChunkMeta = z.infer<typeof searchChunkMetaSchema>;

/** The chunk record in memory: metadata plus a Float32Array view into a packed buffer. */
export interface SearchChunk extends SearchChunkMeta {
  embedding: Float32Array;
}

/** The index header fields (everything except chunks). */
export const searchIndexHeaderSchema = z.object({
  version: z.literal(SEARCH_INDEX_VERSION),
  workspaceRoot: z.string(),
  modelPath: z.string(),
  includeGlobs: z.array(z.string()),
  excludeGlobs: z.array(z.string()),
  maxFileSizeKb: z.number(),
  /**
   * Prompt style the chunks were embedded with. Vectors are only comparable to
   * a query embedded under the same style, so a change here must invalidate the
   * index — see IndexManager.isCompatibleIndex.
   */
  promptStyle: z.enum(['gemma', 'none']) satisfies z.ZodType<EmbeddingPromptStyle>,
  builtAt: z.number(),
  files: z.record(z.string(), z.object({ mtimeMs: z.number(), size: z.number() })),
});

type SearchIndexHeader = z.infer<typeof searchIndexHeaderSchema>;

/** The whole index in memory, and the logical shape of `embeddings.index.bin`. */
export interface SearchIndexFile extends SearchIndexHeader {
  chunks: SearchChunk[];
}

export interface SearchHit {
  path: string;
  startLine: number;
  endLine: number;
  score: number;
  snippet: string;
  symbolName?: string;
}

export interface SearchResultSummary {
  filesIndexed: number;
  chunksIndexed: number;
}
