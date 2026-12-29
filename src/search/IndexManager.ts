import * as path from 'path';
import type { ForgeConfig } from '../config/types';
import { EmbeddingBackend } from '../backend/EmbeddingBackend';
import { EmbeddingClient } from './EmbeddingClient';
import { ServerTokenCounter } from './TokenCounter';
import { cosineSimilarity } from './semanticMath';
import { SEARCH_INDEX_VERSION } from './types';
import type { SearchChunk, SearchHit, SearchIndexFile, SearchResultSummary } from './types';
import { loadIndexOffMainThread, saveIndexOffMainThread } from './indexStorage';
import {
  findScopedPaths,
  findWorkspaceFiles,
  statWorkspaceFiles,
  toWorkspaceRelative,
} from './workspaceFiles';
import { buildChunksForPaths, type ChunkBuildContext } from './chunkBuilder';
import {
  embeddingTokenBudget,
  ensureEmbeddingsEnabled,
  excludeGlobs,
  excludePattern,
  includeGlobs,
  indexPath,
  maxFileSizeKb,
  modelPath,
  promptStyle,
  workspaceRoot,
} from './indexSettings';
import { describeError } from '../util/describeError';
import { getLogger } from '../util/logger';

// Bump to 7: the index is stored as a little-endian binary file
// (embeddings.index.bin): raw float32 vectors, one JSON metadata line per
// chunk and a SHA-256 digest. A version-6 JSON index is rebuilt once in the
// background and removed after the first successful save of the new file.
// Bump to 6: file metadata enables searches to detect edits made outside VS Code.
// Bump to 5: the fit pass now measures the FORMATTED text with the server's
// EXACT tokenizer (via /tokenize), not a chars-per-token estimate. The estimate
// undercounted dense content (minified JS, base64, CJK via byte fallback), so a
// chunk estimated to fit overflowed the physical batch once the real tokenizer
// ran — the recurring "input too large" 500. Chunk boundaries change and a
// one-time rebuild is required. (v4 measured the formatted text with the
// estimate; v3 added the char-split fallback for over-long single lines.)
const INDEX_VERSION = SEARCH_INDEX_VERSION;
/** Maximum dirty files updated inline during search_codebase; beyond this, a
 *  background reindex runs so one search call never blocks on a whole-repo build. */
const MAX_INCREMENTAL_DIRTY_FILES = 20;
const DEFAULT_BACKGROUND_START_TIMEOUT_MS = 130_000;
const DEFAULT_TOKENIZE_TIMEOUT_MS = 30_000;

import {
  joinBackgroundReindex,
  startBackendWithTimeout,
  type ActiveBackgroundReindex,
  type ReindexOptions,
  type ReindexProgress,
} from './backgroundReindex';

export type { ReindexOptions };

interface SearchOptions {
  signal?: AbortSignal;
}

export type SearchOutcome =
  | { status: 'ready'; hits: SearchHit[] }
  | {
      status: 'indexing';
      reason: string;
      startedBackground: boolean;
      autoIndexEnabled: boolean;
      error?: string;
      progress?: ReindexProgress;
    };

export class IndexManager {
  private readonly client: EmbeddingClient;
  private readonly tokenCounter: ServerTokenCounter;
  private readonly backgroundStartTimeoutMs: number;
  private index: SearchIndexFile | null = null;
  private indexLoaded = false;
  private readonly dirtyPaths = new Set<string>();
  private pendingSave = false;
  private disposed = false;
  private activeBackground: ActiveBackgroundReindex | null = null;
  private lastBackgroundError: string | null = null;

  constructor(
    private config: ForgeConfig,
    private readonly backend: EmbeddingBackend,
    options?: { backgroundStartTimeoutMs?: number },
  ) {
    this.backgroundStartTimeoutMs =
      options?.backgroundStartTimeoutMs ?? DEFAULT_BACKGROUND_START_TIMEOUT_MS;
    // One counter, shared by the chunker (fit pass) and the request layer
    // (packing): the same texts are measured by both, so the sha1 cache absorbs
    // the repeat lookups. It measures via the server's own tokenizer, which is
    // what makes the fit pass exact rather than another estimate.
    this.tokenCounter = new ServerTokenCounter(() => this.backend.baseUrl(), {
      timeoutMs: DEFAULT_TOKENIZE_TIMEOUT_MS,
    });
    this.client = new EmbeddingClient(
      () => this.backend.baseUrl(),
      () => promptStyle(this.config),
      () => embeddingTokenBudget(this.config),
      () => this.tokenCounter,
    );
  }

  applyForgeConfig(next: ForgeConfig): void {
    this.config = next;
    this.backend.applyForgeConfig(next);
    this.indexLoaded = false;
    this.lastBackgroundError = null;
  }

  startApproval(): { detail: string } | undefined {
    return this.backend.startApproval();
  }

  /**
   * Whether embeddings are switched on in the config this manager holds. The
   * `search_codebase` advertisement reads it, so it must be the same
   * `this.config` that `applyForgeConfig` replaces: a config reload then takes
   * effect with no restart. Only `enabled` is judged — a missing `model_path`
   * still advertises, because the call-time check names that field exactly.
   */
  isEnabled(): boolean {
    return this.config.embeddings?.enabled === true;
  }

  markDirty(fsPath: string): void {
    const normalized = toWorkspaceRelative(workspaceRoot(), fsPath);
    if (!normalized) return;
    this.dirtyPaths.add(normalized);
  }

  removePath(fsPath: string): void {
    const normalized = toWorkspaceRelative(workspaceRoot(), fsPath);
    if (!normalized) return;
    this.dirtyPaths.delete(normalized);
    if (!this.index) return;
    if (this.index.files && normalized in this.index.files) {
      delete this.index.files[normalized];
      this.pendingSave = true;
    }
    const before = this.index.chunks.length;
    this.index.chunks = this.index.chunks.filter((chunk) => chunk.path !== normalized);
    if (this.index.chunks.length !== before) this.pendingSave = true;
  }

  startBackgroundReindex(): boolean {
    if (this.disposed || this.activeBackground) return false;
    this.lastBackgroundError = null;
    getLogger().info('search: background reindex started');
    const controller = new AbortController();
    const progressListeners = new Set<(progress: ReindexProgress) => void>();
    const waiters = new Set<symbol>();
    const entry: ActiveBackgroundReindex = {
      promise: Promise.resolve({ filesIndexed: 0, chunksIndexed: 0 }),
      controller,
      progressListeners,
      waiters,
      lastProgress: null,
    };
    const promise = this.runReindex({
      signal: controller.signal,
      startTimeoutMs: this.backgroundStartTimeoutMs,
      onProgress: (progress) => {
        entry.lastProgress = progress;
        for (const listener of progressListeners) listener(progress);
      },
    });
    entry.promise = promise;
    this.activeBackground = entry;
    void promise
      .then(
        (summary) => {
          this.lastBackgroundError = null;
          getLogger().info(
            `search: background reindex finished (${summary.filesIndexed} files, ${summary.chunksIndexed} chunks)`,
          );
        },
        (error) => {
          const message = describeError(error);
          this.lastBackgroundError = message;
          getLogger().warn(`search: background reindex failed: ${message}`);
        },
      )
      .finally(() => {
        if (this.activeBackground === entry) this.activeBackground = null;
      });
    return true;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const active = this.activeBackground;
    if (!active) return;
    active.controller.abort(new DOMException('IndexManager disposed', 'AbortError'));
    try {
      await active.promise;
    } catch {
      // Background reindex failure or abort is already logged by startBackgroundReindex.
    } finally {
      if (this.activeBackground === active) this.activeBackground = null;
    }
  }

  async reindex(options?: ReindexOptions): Promise<SearchResultSummary> {
    this.ensureNotDisposed();
    options?.signal?.throwIfAborted();
    if (this.activeBackground) {
      return joinBackgroundReindex(this.activeBackground, options);
    }
    this.lastBackgroundError = null;
    return this.runReindex(options);
  }

  private async runReindex(options?: ReindexOptions): Promise<SearchResultSummary> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    ensureEmbeddingsEnabled(this.config);
    await startBackendWithTimeout(this.backend, signal, options?.startTimeoutMs);
    return this.backend.withActivity(async () => {
      // Every file is rebuilt, but one saved during the build may have been
      // read before the save: only the marks made before it starts are covered.
      const covered = this.takeDirtyPaths();
      let chunks: SearchChunk[];
      let files: SearchIndexFile['files'];
      try {
        const paths = await this.findWorkspaceFiles(signal);
        files = await statWorkspaceFiles(workspaceRoot(), paths, signal);
        chunks = await this.buildChunksForPaths(paths, ...(options ? [options] : []));
      } catch (error) {
        this.restoreDirtyPaths(covered);
        throw error;
      }
      this.index = {
        version: INDEX_VERSION,
        workspaceRoot: workspaceRoot(),
        modelPath: modelPath(this.config),
        includeGlobs: includeGlobs(this.config),
        excludeGlobs: excludeGlobs(this.config),
        maxFileSizeKb: maxFileSizeKb(this.config),
        promptStyle: promptStyle(this.config),
        builtAt: Date.now(),
        files,
        chunks,
      };
      this.indexLoaded = true;
      this.pendingSave = false;
      await this.saveIndex(signal);

      return {
        filesIndexed: new Set(chunks.map((chunk) => chunk.path)).size,
        chunksIndexed: chunks.length,
      };
    });
  }

  async search(
    query: string,
    topK = 5,
    scopeGlob?: string,
    options?: SearchOptions,
  ): Promise<SearchHit[]> {
    const outcome = await this.searchWithStatus(query, topK, scopeGlob, options);
    return outcome.status === 'ready' ? outcome.hits : [];
  }

  async searchWithStatus(
    query: string,
    topK = 5,
    scopeGlob?: string,
    options?: SearchOptions,
  ): Promise<SearchOutcome> {
    this.ensureNotDisposed();
    const signal = options?.signal;
    signal?.throwIfAborted();
    ensureEmbeddingsEnabled(this.config);
    if (!this.indexLoaded) {
      this.index = await this.loadIndex(signal);
      this.indexLoaded = true;
    }
    signal?.throwIfAborted();
    if (!this.index) {
      return this.deferToBackgroundReindex('Semantic index is missing or outdated.');
    }

    await this.refreshFileFreshness(signal);
    if (this.dirtyPaths.size > MAX_INCREMENTAL_DIRTY_FILES) {
      return this.deferToBackgroundReindex(
        `Semantic index is stale (${this.dirtyPaths.size} files changed).`,
      );
    }

    await this.backend.start(signal);
    return this.backend.withActivity(async () => {
      if (!this.index) return { status: 'ready', hits: [] };

      if (this.dirtyPaths.size > 0) {
        await this.refreshDirtyPaths(signal);
      }
      if (this.pendingSave) await this.saveIndex(signal);

      const queryEmbedding = await this.client.embedQuery(query, signal);
      const scopedPaths = scopeGlob
        ? await findScopedPaths(workspaceRoot(), scopeGlob, excludePattern(this.config), signal)
        : null;
      const hits = this.index.chunks
        .filter((chunk) => scopedPaths === null || scopedPaths.has(chunk.path))
        .map((chunk) => ({
          path: chunk.path,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          score: cosineSimilarity(queryEmbedding, chunk.embedding),
          snippet: chunk.text,
          ...(chunk.symbolName ? { symbolName: chunk.symbolName } : {}),
        }))
        .sort((left, right) => right.score - left.score)
        .slice(0, topK);
      return { status: 'ready', hits };
    });
  }

  private deferToBackgroundReindex(reason: string): SearchOutcome {
    const autoIndexEnabled = this.config.embeddings?.auto_index_on_search !== false;
    if (autoIndexEnabled && this.lastBackgroundError) {
      return {
        status: 'indexing',
        reason,
        startedBackground: false,
        autoIndexEnabled,
        error: this.lastBackgroundError,
      };
    }
    const startedBackground = autoIndexEnabled ? this.startBackgroundReindex() : false;
    const progress = !startedBackground
      ? (this.activeBackground?.lastProgress ?? undefined)
      : undefined;
    return {
      status: 'indexing',
      reason,
      startedBackground,
      autoIndexEnabled,
      ...(progress ? { progress } : {}),
    };
  }

  private async refreshDirtyPaths(signal?: AbortSignal): Promise<void> {
    if (!this.index) return;
    signal?.throwIfAborted();
    const dirty = this.takeDirtyPaths();
    if (dirty.length === 0) return;

    let replacements: SearchChunk[];
    let fileMetadata: SearchIndexFile['files'];
    try {
      fileMetadata = await statWorkspaceFiles(workspaceRoot(), dirty, signal);
      replacements = await this.buildChunksForPaths(dirty, ...(signal ? [{ signal }] : []));
    } catch (error) {
      this.restoreDirtyPaths(dirty);
      throw error;
    }
    const replacementMap = new Map<string, SearchChunk[]>();
    for (const chunk of replacements) {
      const current = replacementMap.get(chunk.path) ?? [];
      current.push(chunk);
      replacementMap.set(chunk.path, current);
    }

    const dirtySet = new Set(dirty);
    const nextChunks = this.index.chunks.filter((chunk) => !dirtySet.has(chunk.path));
    for (const relPath of dirty) {
      const chunks = replacementMap.get(relPath);
      if (chunks) nextChunks.push(...chunks);
    }

    this.index.chunks = nextChunks;
    this.index.files ??= {};
    for (const relPath of dirty) {
      const metadata = fileMetadata[relPath];
      if (metadata) this.index.files[relPath] = metadata;
      else delete this.index.files[relPath];
    }
    this.index.builtAt = Date.now();
    this.pendingSave = true;
  }

  private async refreshFileFreshness(signal?: AbortSignal): Promise<void> {
    if (!this.index) return;
    const paths = await this.findWorkspaceFiles(signal);
    const listed = new Set(paths);
    const files = this.index.files ?? {};
    const tracked = new Set([
      ...Object.keys(files),
      ...this.index.chunks.map((chunk) => chunk.path),
    ]);

    for (const relPath of tracked) {
      if (!listed.has(relPath)) this.removePath(path.join(workspaceRoot(), relPath));
    }

    const metadata = await statWorkspaceFiles(workspaceRoot(), paths, signal);
    for (const relPath of paths) {
      const current = metadata[relPath];
      if (!current) {
        this.removePath(path.join(workspaceRoot(), relPath));
        continue;
      }
      const previous = files[relPath];
      if (!previous || previous.mtimeMs !== current.mtimeMs || previous.size !== current.size) {
        this.markDirty(path.join(workspaceRoot(), relPath));
      }
    }
  }

  /** Empties the set BEFORE the embedding await, so a file saved during it is
   *  marked again rather than cleared with the batch that read its old text. */
  private takeDirtyPaths(): string[] {
    const paths = [...this.dirtyPaths];
    this.dirtyPaths.clear();
    return paths;
  }

  private restoreDirtyPaths(paths: string[]): void {
    for (const relPath of paths) this.dirtyPaths.add(relPath);
  }

  /** Hands the chunk builder exactly the state it reads, so no private field widens. */
  private async buildChunksForPaths(
    relativePaths: string[],
    options?: ReindexOptions,
  ): Promise<SearchChunk[]> {
    const context: ChunkBuildContext = {
      workspaceRoot: workspaceRoot(),
      maxFileSizeKb: maxFileSizeKb(this.config),
      tokenBudget: embeddingTokenBudget(this.config),
      promptStyle: promptStyle(this.config),
      tokenCounter: this.tokenCounter,
      embedDocuments: (texts, signal) => this.client.embedDocuments(texts, signal),
    };
    return buildChunksForPaths(relativePaths, context, options);
  }

  private async findWorkspaceFiles(signal?: AbortSignal): Promise<string[]> {
    return findWorkspaceFiles(
      workspaceRoot(),
      includeGlobs(this.config),
      excludePattern(this.config),
      signal,
    );
  }

  private async loadIndex(signal?: AbortSignal): Promise<SearchIndexFile | null> {
    return loadIndexOffMainThread(
      indexPath(workspaceRoot()),
      {
        version: INDEX_VERSION,
        workspaceRoot: workspaceRoot(),
        modelPath: modelPath(this.config),
        includeGlobs: includeGlobs(this.config),
        excludeGlobs: excludeGlobs(this.config),
        maxFileSizeKb: maxFileSizeKb(this.config),
        promptStyle: promptStyle(this.config),
      },
      signal,
    );
  }

  private async saveIndex(signal?: AbortSignal): Promise<void> {
    this.ensureNotDisposed();
    if (!this.index) return;
    await saveIndexOffMainThread(indexPath(workspaceRoot()), this.index, signal);
    this.pendingSave = false;
  }

  private ensureNotDisposed(): void {
    if (this.disposed) throw new Error('Forge: IndexManager has been disposed.');
  }
}
