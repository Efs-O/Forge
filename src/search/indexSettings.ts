import * as path from 'path';
import * as vscode from 'vscode';
import type { ForgeConfig } from '../config/types';
import { DEFAULT_PROMPT_STYLE, type EmbeddingPromptStyle } from './embeddingPrompts';
import { DEFAULT_EMBEDDING_WINDOW } from './embeddingBudget';
import { SEARCH_INDEX_FILE_NAME } from './types';

const DEFAULT_INCLUDE_GLOBS = ['**/*'];
const DEFAULT_EXCLUDE_GLOBS = [
  '**/node_modules/**',
  '**/dist/**',
  '**/out/**',
  '**/.git/**',
  '**/.forge/**',
];
const DEFAULT_MAX_FILE_SIZE_KB = 256;

/**
 * Every search-index setting the config can change, and the two paths derived
 * from it. They live apart from `IndexManager` so the manager holds state and
 * orchestration only: each of these is a pure read of `ForgeConfig`, and none
 * of them touches a field the manager owns.
 */

/** Throws unless embeddings are switched on and point at a model file. */
export function ensureEmbeddingsEnabled(config: ForgeConfig): void {
  if (!config.embeddings?.enabled)
    throw new Error(
      'Forge: embeddings are disabled. Enable the embeddings block in config.yaml first.',
    );
  if (!config.embeddings.model_path) throw new Error('Forge: embeddings.model_path is required.');
}

/**
 * The embedding server's physical batch, in tokens. composeEmbeddingServerArgs
 * pins --ubatch-size to embeddings.n_ctx, and llama.cpp requires the whole
 * combined request to fit it — so the client must never pack more than this
 * many tokens into one /v1/embeddings call.
 */
export function embeddingTokenBudget(config: ForgeConfig): number {
  return config.embeddings?.n_ctx ?? DEFAULT_EMBEDDING_WINDOW;
}

export function promptStyle(config: ForgeConfig): EmbeddingPromptStyle {
  return config.embeddings?.prompt_style ?? DEFAULT_PROMPT_STYLE;
}

export function includeGlobs(config: ForgeConfig): string[] {
  const configured = config.embeddings?.include_globs;
  return configured && configured.length > 0 ? configured : DEFAULT_INCLUDE_GLOBS;
}

export function excludeGlobs(config: ForgeConfig): string[] {
  const configured = config.embeddings?.exclude_globs;
  return configured && configured.length > 0 ? configured : DEFAULT_EXCLUDE_GLOBS;
}

export function excludePattern(config: ForgeConfig): string | undefined {
  const exclude = excludeGlobs(config);
  return exclude.length === 0 ? undefined : `{${exclude.join(',')}}`;
}

export function maxFileSizeKb(config: ForgeConfig): number {
  return config.embeddings?.max_file_size_kb ?? DEFAULT_MAX_FILE_SIZE_KB;
}

export function modelPath(config: ForgeConfig): string {
  return path.resolve(config.embeddings?.model_path ?? '');
}

export function indexPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.forge', SEARCH_INDEX_FILE_NAME);
}

export function workspaceRoot(): string {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) throw new Error('Forge: no workspace folder open.');
  return root;
}
