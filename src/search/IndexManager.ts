import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ForgeConfig } from '../config/types';
import { EmbeddingBackend } from '../backend/EmbeddingBackend';
import { EmbeddingClient } from './EmbeddingClient';
import { ServerTokenCounter } from './TokenCounter';
import { buildChunkSeeds } from './chunking';
import { cosineSimilarity } from './semanticMath';
import { DEFAULT_PROMPT_STYLE, type EmbeddingPromptStyle } from './embeddingPrompts';
import { DEFAULT_EMBEDDING_WINDOW } from './embeddingBudget';
import { SEARCH_INDEX_VERSION, searchIndexFileSchema } from './types';
import type { SearchChunk, SearchHit, SearchIndexFile, SearchResultSummary } from './types';
import { parseJson } from '../util/jsonInput';
import { describeError } from '../util/describeError';
import { getLogger } from '../util/logger';
import { errorCode } from '../util/errorCode';

// Bump to 6: file metadata enables searches to detect edits made outside VS Code.
// Bump to 5: the fit pass now measures the FORMATTED text with the server's
// EXACT tokenizer (via /tokenize), not a chars-per-token estimate. The estimate
// undercounted dense content (minified JS, base64, CJK via byte fallback), so a
// chunk estimated to fit overflowed the physical batch once the real tokenizer
// ran — the recurring "input too large" 500. Chunk boundaries change and a
// one-time rebuild is required. (v4 measured the formatted text with the
// estimate; v3 added the char-split fallback for over-long single lines.)
const INDEX_VERSION = SEARCH_INDEX_VERSION;
const DEFAULT_INCLUDE_GLOBS = ['**/*'];
const DEFAULT_EXCLUDE_GLOBS = [
  '**/node_modules/**',
  '**/dist/**',
  '**/out/**',
  '**/.git/**',
  '**/.forge/**',
];
const DEFAULT_MAX_FILE_SIZE_KB = 256;
const EMBEDDING_BATCH_SIZE = 24;
/** Maximum dirty files updated inline during search_codebase; beyond this, a
 *  background reindex runs so one search call never blocks on a whole-repo build. */
const MAX_INCREMENTAL_DIRTY_FILES = 20;
/** How many files one `fs.stat` wave covers: a large workspace in one
 *  `Promise.all` would open every handle at once. */
const STAT_BATCH = 64;

interface ReindexProgress {
  completedFiles: number;
  totalFiles: number;
}

export interface ReindexOptions {
  signal?: AbortSignal;
  onProgress?: (progress: ReindexProgress) => void;
}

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
    };

export class IndexManager {
  private readonly client: EmbeddingClient;
  private readonly tokenCounter: ServerTokenCounter;
  private index: SearchIndexFile | null = null;
  private indexLoaded = false;
  private readonly dirtyPaths = new Set<string>();
  private pendingSave = false;
  private backgroundReindex: Promise<SearchResultSummary> | null = null;

  constructor(
    private config: ForgeConfig,
    private readonly backend: EmbeddingBackend,
  ) {
    // One counter, shared by the chunker (fit pass) and the request layer
    // (packing): the same texts are measured by both, so the sha1 cache absorbs
    // the repeat lookups. It measures via the server's own tokenizer, which is
    // what makes the fit pass exact rather than another estimate.
    this.tokenCounter = new ServerTokenCounter(() => this.backend.baseUrl());
    this.client = new EmbeddingClient(
      () => this.backend.baseUrl(),
      () => this.promptStyle(),
      () => this.embeddingTokenBudget(),
      () => this.tokenCounter,
    );
  }

  applyForgeConfig(next: ForgeConfig): void {
    this.config = next;
    this.backend.applyForgeConfig(next);
    this.indexLoaded = false;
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
    const normalized = this.toWorkspaceRelative(fsPath);
    if (!normalized) return;
    this.dirtyPaths.add(normalized);
  }

  removePath(fsPath: string): void {
    const normalized = this.toWorkspaceRelative(fsPath);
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
    if (this.backgroundReindex) return false;
    const promise = this.reindex()
      .catch((error) => {
        getLogger().warn(`search: background reindex failed: ${describeError(error)}`);
        return { filesIndexed: 0, chunksIndexed: 0 };
      })
      .finally(() => {
        if (this.backgroundReindex === promise) this.backgroundReindex = null;
      });
    this.backgroundReindex = promise;
    return true;
  }

  async reindex(options?: ReindexOptions): Promise<SearchResultSummary> {
    if (this.backgroundReindex) return this.backgroundReindex;
    const signal = options?.signal;
    signal?.throwIfAborted();
    this.ensureEmbeddingsEnabled();
    await this.backend.start(signal);
    return this.backend.withActivity(async () => {
      // Every file is rebuilt, but one saved during the build may have been
      // read before the save: only the marks made before it starts are covered.
      const covered = this.takeDirtyPaths();
      let chunks: SearchChunk[];
      let files: SearchIndexFile['files'];
      try {
        const paths = await this.findWorkspaceFiles(signal);
        files = await this.statFiles(paths, signal);
        chunks = await this.buildChunksForPaths(paths, ...(options ? [options] : []));
      } catch (error) {
        this.restoreDirtyPaths(covered);
        throw error;
      }
      this.index = {
        version: INDEX_VERSION,
        workspaceRoot: this.workspaceRoot(),
        modelPath: this.modelPath(),
        includeGlobs: this.includeGlobs(),
        excludeGlobs: this.excludeGlobs(),
        maxFileSizeKb: this.maxFileSizeKb(),
        promptStyle: this.promptStyle(),
        builtAt: Date.now(),
        files,
        chunks,
      };
      this.indexLoaded = true;
      this.pendingSave = false;
      await this.saveIndex();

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
    const signal = options?.signal;
    signal?.throwIfAborted();
    this.ensureEmbeddingsEnabled();
    if (!this.indexLoaded) {
      this.index = await this.loadIndex();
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
      if (this.pendingSave) await this.saveIndex();

      const queryEmbedding = await this.client.embedQuery(query, signal);
      const scopedPaths = scopeGlob ? await this.findScopedPaths(scopeGlob, signal) : null;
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
    const startedBackground = autoIndexEnabled ? this.startBackgroundReindex() : false;
    return { status: 'indexing', reason, startedBackground, autoIndexEnabled };
  }

  private async refreshDirtyPaths(signal?: AbortSignal): Promise<void> {
    if (!this.index) return;
    signal?.throwIfAborted();
    const dirty = this.takeDirtyPaths();
    if (dirty.length === 0) return;

    let replacements: SearchChunk[];
    let fileMetadata: SearchIndexFile['files'];
    try {
      fileMetadata = await this.statFiles(dirty, signal);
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
      if (!listed.has(relPath)) this.removePath(path.join(this.workspaceRoot(), relPath));
    }

    const metadata = await this.statFiles(paths, signal);
    for (const relPath of paths) {
      const current = metadata[relPath];
      if (!current) {
        this.removePath(path.join(this.workspaceRoot(), relPath));
        continue;
      }
      const previous = files[relPath];
      if (!previous || previous.mtimeMs !== current.mtimeMs || previous.size !== current.size) {
        this.markDirty(path.join(this.workspaceRoot(), relPath));
      }
    }
  }

  private async statFiles(
    relativePaths: string[],
    signal?: AbortSignal,
  ): Promise<SearchIndexFile['files']> {
    const found: SearchIndexFile['files'] = {};
    for (let index = 0; index < relativePaths.length; index += STAT_BATCH) {
      signal?.throwIfAborted();
      const wave = await Promise.all(
        relativePaths.slice(index, index + STAT_BATCH).map(async (relPath) => {
          try {
            const stat = await fs.stat(path.join(this.workspaceRoot(), relPath));
            return [relPath, { mtimeMs: stat.mtimeMs, size: stat.size }] as const;
          } catch {
            return null;
          }
        }),
      );
      for (const entry of wave) {
        if (entry) found[entry[0]] = entry[1];
      }
    }
    return found;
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

  private async buildChunksForPaths(
    relativePaths: string[],
    options?: ReindexOptions,
  ): Promise<SearchChunk[]> {
    const signal = options?.signal;
    const onProgress = options?.onProgress;
    const chunks: SearchChunk[] = [];
    for (let fileIndex = 0; fileIndex < relativePaths.length; fileIndex++) {
      signal?.throwIfAborted();
      const relPath = relativePaths[fileIndex];
      if (!relPath) continue;
      const doc = await this.openEligibleDocument(relPath);
      if (doc) {
        const seeds = await buildChunkSeeds(
          doc,
          relPath,
          this.embeddingTokenBudget(),
          this.promptStyle(),
          this.tokenCounter,
          ...(signal ? [signal] : []),
        );
        for (let offset = 0; offset < seeds.length; offset += EMBEDDING_BATCH_SIZE) {
          signal?.throwIfAborted();
          const batch = seeds.slice(offset, offset + EMBEDDING_BATCH_SIZE);
          const embeddings = await this.client.embedDocuments(
            batch.map((seed) => seed.text),
            signal,
          );
          batch.forEach((seed, index) => {
            const embedding = embeddings[index];
            if (!embedding) return;
            chunks.push({
              id: seed.id,
              path: seed.path,
              languageId: seed.languageId,
              startLine: seed.startLine,
              endLine: seed.endLine,
              hash: seed.hash,
              text: seed.text,
              embedding,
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

  private async openEligibleDocument(relativePath: string): Promise<vscode.TextDocument | null> {
    const uri = vscode.Uri.file(path.join(this.workspaceRoot(), relativePath));
    try {
      const stat = await fs.stat(uri.fsPath);
      if (stat.size > this.maxFileSizeKb() * 1024) return null;
      if (await this.hasBinaryPrefix(uri.fsPath, stat.size)) return null;
      return await vscode.workspace.openTextDocument(uri);
    } catch {
      return null;
    }
  }

  private async hasBinaryPrefix(filePath: string, size: number): Promise<boolean> {
    const handle = await fs.open(filePath, 'r');
    try {
      const prefix = Buffer.alloc(Math.min(size, 8_000));
      if (prefix.length === 0) return false;
      const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
      // Lab 23B PDFs reached the index as raw text. Git's binary heuristic treats
      // NUL as binary; this checks only the first 8000 bytes. UTF-16 has NULs and
      // is skipped too, while valid UTF-8 (including Greek and emoji) is kept.
      return prefix.subarray(0, bytesRead).includes(0);
    } finally {
      await handle.close();
    }
  }

  private async findWorkspaceFiles(signal?: AbortSignal): Promise<string[]> {
    const found = new Set<string>();
    const exclude = this.excludePattern();
    for (const include of this.includeGlobs()) {
      signal?.throwIfAborted();
      const matches = await vscode.workspace.findFiles(include, exclude);
      for (const match of matches) {
        const relative = this.toWorkspaceRelative(match.fsPath);
        if (relative) found.add(relative);
      }
    }
    return [...found].sort();
  }

  private async findScopedPaths(scopeGlob: string, signal?: AbortSignal): Promise<Set<string>> {
    signal?.throwIfAborted();
    const found = await vscode.workspace.findFiles(scopeGlob, this.excludePattern());
    const scoped = new Set<string>();
    for (const match of found) {
      const relative = this.toWorkspaceRelative(match.fsPath);
      if (relative) scoped.add(relative);
    }
    return scoped;
  }

  private async loadIndex(): Promise<SearchIndexFile | null> {
    let raw: string;
    try {
      raw = await fs.readFile(this.indexPath(), 'utf8');
    } catch (error) {
      // No index file yet is the normal first-run case; anything else means the
      // file is there and unreadable, which is worth seeing before rebuilding.
      if (errorCode(error) !== 'ENOENT')
        getLogger().warn(
          `search: reading index ${this.indexPath()} failed: ${describeError(error)}`,
        );
      return null;
    }
    const parsed = parseJson(raw);
    if (!parsed.ok) {
      getLogger().warn(
        `search: index ${this.indexPath()} is not JSON and will be rebuilt: ${describeError(parsed.error)}`,
      );
      return null;
    }
    const checked = searchIndexFileSchema.safeParse(parsed.value);
    if (!checked.success) {
      getLogger().warn(
        `search: index ${this.indexPath()} is unreadable and will be rebuilt: ${checked.error.message}`,
      );
      return null;
    }
    if (!this.isCompatibleIndex(checked.data)) return null;
    return checked.data;
  }

  private async saveIndex(): Promise<void> {
    if (!this.index) return;
    await fs.mkdir(path.dirname(this.indexPath()), { recursive: true });
    await fs.writeFile(this.indexPath(), JSON.stringify(this.index, null, 2), 'utf8');
    this.pendingSave = false;
  }

  private isCompatibleIndex(index: SearchIndexFile): boolean {
    return (
      index.version === INDEX_VERSION &&
      index.workspaceRoot === this.workspaceRoot() &&
      index.modelPath === this.modelPath() &&
      JSON.stringify(index.includeGlobs) === JSON.stringify(this.includeGlobs()) &&
      JSON.stringify(index.excludeGlobs) === JSON.stringify(this.excludeGlobs()) &&
      index.maxFileSizeKb === this.maxFileSizeKb() &&
      // Vectors are only comparable within one prompt style. An index written
      // before prompt_style existed has `undefined` here and correctly rebuilds.
      index.promptStyle === this.promptStyle()
    );
  }

  /**
   * The embedding server's physical batch, in tokens. composeEmbeddingServerArgs
   * pins --ubatch-size to embeddings.n_ctx, and llama.cpp requires the whole
   * combined request to fit it — so the client must never pack more than this
   * many tokens into one /v1/embeddings call.
   */
  private embeddingTokenBudget(): number {
    return this.config.embeddings?.n_ctx ?? DEFAULT_EMBEDDING_WINDOW;
  }

  private promptStyle(): EmbeddingPromptStyle {
    return this.config.embeddings?.prompt_style ?? DEFAULT_PROMPT_STYLE;
  }

  private ensureEmbeddingsEnabled(): void {
    if (!this.config.embeddings?.enabled) {
      throw new Error(
        'Forge: embeddings are disabled. Enable the embeddings block in config.yaml first.',
      );
    }
    if (!this.config.embeddings.model_path) {
      throw new Error('Forge: embeddings.model_path is required.');
    }
  }

  private includeGlobs(): string[] {
    const configured = this.config.embeddings?.include_globs;
    return configured && configured.length > 0 ? configured : DEFAULT_INCLUDE_GLOBS;
  }

  private excludeGlobs(): string[] {
    const configured = this.config.embeddings?.exclude_globs;
    return configured && configured.length > 0 ? configured : DEFAULT_EXCLUDE_GLOBS;
  }

  private excludePattern(): string | undefined {
    const exclude = this.excludeGlobs();
    if (exclude.length === 0) return undefined;
    return `{${exclude.join(',')}}`;
  }

  private maxFileSizeKb(): number {
    return this.config.embeddings?.max_file_size_kb ?? DEFAULT_MAX_FILE_SIZE_KB;
  }

  private modelPath(): string {
    return path.resolve(this.config.embeddings?.model_path ?? '');
  }

  private indexPath(): string {
    return path.join(this.workspaceRoot(), '.forge', 'embeddings.index.json');
  }

  private workspaceRoot(): string {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) throw new Error('Forge: no workspace folder open.');
    return root;
  }

  private toWorkspaceRelative(fsPath: string): string | null {
    const root = this.workspaceRoot();
    const relative = path.relative(root, fsPath);
    if (!relative || relative.startsWith('..')) return null;
    return relative.replace(/\\/g, '/');
  }
}
