import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import type { SearchIndexFile } from './types';

/** How many files one `fs.stat` wave covers: a large workspace in one
 *  `Promise.all` would open every handle at once. */
const STAT_BATCH = 64;

/** Converts an absolute path to a forward-slashed workspace-relative path, or null if outside root. */
export function toWorkspaceRelative(root: string, fsPath: string): string | null {
  const relative = path.relative(root, fsPath);
  if (!relative || relative.startsWith('..')) return null;
  return relative.replace(/\\/g, '/');
}

async function hasBinaryPrefix(filePath: string, size: number): Promise<boolean> {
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

/** Opens a workspace file for indexing unless it exceeds maxFileSizeKb or has a binary prefix. */
export async function openEligibleDocument(
  workspaceRoot: string,
  relativePath: string,
  maxFileSizeKb: number,
): Promise<vscode.TextDocument | null> {
  const uri = vscode.Uri.file(path.join(workspaceRoot, relativePath));
  try {
    const stat = await fs.stat(uri.fsPath);
    if (stat.size > maxFileSizeKb * 1024) return null;
    if (await hasBinaryPrefix(uri.fsPath, stat.size)) return null;
    return await vscode.workspace.openTextDocument(uri);
  } catch {
    return null;
  }
}

/** Discovers all workspace-relative file paths matching includeGlobs and not excludePattern. */
export async function findWorkspaceFiles(
  workspaceRoot: string,
  includeGlobs: readonly string[],
  excludePattern: string | undefined,
  signal?: AbortSignal,
): Promise<string[]> {
  const found = new Set<string>();
  for (const include of includeGlobs) {
    signal?.throwIfAborted();
    const matches = await vscode.workspace.findFiles(include, excludePattern);
    for (const match of matches) {
      const relative = toWorkspaceRelative(workspaceRoot, match.fsPath);
      if (relative) found.add(relative);
    }
  }
  return [...found].sort();
}

/** Discovers workspace-relative file paths matching a single scopeGlob. */
export async function findScopedPaths(
  workspaceRoot: string,
  scopeGlob: string,
  excludePattern: string | undefined,
  signal?: AbortSignal,
): Promise<Set<string>> {
  signal?.throwIfAborted();
  const found = await vscode.workspace.findFiles(scopeGlob, excludePattern);
  const scoped = new Set<string>();
  for (const match of found) {
    const relative = toWorkspaceRelative(workspaceRoot, match.fsPath);
    if (relative) scoped.add(relative);
  }
  return scoped;
}

/** Stats workspace files in bounded waves so a large repo does not open every handle at once. */
export async function statWorkspaceFiles(
  workspaceRoot: string,
  relativePaths: string[],
  signal?: AbortSignal,
): Promise<SearchIndexFile['files']> {
  const found: SearchIndexFile['files'] = {};
  for (let index = 0; index < relativePaths.length; index += STAT_BATCH) {
    signal?.throwIfAborted();
    const wave = await Promise.all(
      relativePaths.slice(index, index + STAT_BATCH).map(async (relPath) => {
        try {
          const stat = await fs.stat(path.join(workspaceRoot, relPath));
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
