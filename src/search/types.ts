import { z } from 'zod';
import type { EmbeddingPromptStyle } from './embeddingPrompts';

/** The index format this build writes. Bump it together with `IndexManager`'s
 *  history comment; a file at any other version is rebuilt, not read. */
export const SEARCH_INDEX_VERSION = 6;

/** The chunk record, as `index.json` stores it. */
export const searchChunkSchema = z.object({
  id: z.string(),
  path: z.string(),
  languageId: z.string(),
  startLine: z.number(),
  endLine: z.number(),
  hash: z.string(),
  text: z.string(),
  symbolName: z.string().optional(),
  embedding: z.array(z.number()),
});

export type SearchChunk = z.infer<typeof searchChunkSchema>;

/** The whole index file, as `saveIndex` writes it, and the type its readers use. */
export const searchIndexFileSchema = z.object({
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
  chunks: z.array(searchChunkSchema),
});

export type SearchIndexFile = z.infer<typeof searchIndexFileSchema>;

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
