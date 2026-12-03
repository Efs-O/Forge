import type { EmbeddingPromptStyle } from './embeddingPrompts';

export interface SearchChunk {
  id: string;
  path: string;
  languageId: string;
  startLine: number;
  endLine: number;
  hash: string;
  text: string;
  symbolName?: string;
  embedding: number[];
}

export interface SearchIndexFile {
  /** Increment when chunking or stored fields change incompatibly. */
  version: 6;
  workspaceRoot: string;
  modelPath: string;
  includeGlobs: string[];
  excludeGlobs: string[];
  maxFileSizeKb: number;
  /**
   * Prompt style the chunks were embedded with. Vectors are only comparable to
   * a query embedded under the same style, so a change here must invalidate the
   * index — see IndexManager.isCompatibleIndex.
   */
  promptStyle: EmbeddingPromptStyle;
  builtAt: number;
  files: Record<string, { mtimeMs: number; size: number }>;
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
