import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadIndexOffMainThread,
  saveIndexOffMainThread,
  type IndexCompatibility,
} from '../../src/search/indexStorage';
import { SEARCH_INDEX_VERSION, type SearchIndexFile } from '../../src/search/types';

function makeIndex(chunkCount: number): SearchIndexFile {
  const chunks = Array.from({ length: chunkCount }, (_, i) => ({
    id: `file-${i}.ts:1-2:hash`,
    path: `file-${i}.ts`,
    languageId: 'typescript',
    startLine: 1,
    endLine: 2,
    hash: 'hash',
    text: `export const v${i} = ${i};`,
    embedding: [0.1, 0.2, 0.3, 0.4],
  }));
  return {
    version: SEARCH_INDEX_VERSION,
    workspaceRoot: '/ws',
    modelPath: '/models/embed.gguf',
    includeGlobs: ['**/*'],
    excludeGlobs: ['**/node_modules/**'],
    maxFileSizeKb: 256,
    promptStyle: 'gemma',
    builtAt: 1_700_000_000_000,
    files: { 'file-0.ts': { mtimeMs: 1000, size: 24 } },
    chunks,
  };
}

function compatibilityFor(index: SearchIndexFile): IndexCompatibility {
  return {
    version: index.version,
    workspaceRoot: index.workspaceRoot,
    modelPath: index.modelPath,
    includeGlobs: index.includeGlobs,
    excludeGlobs: index.excludeGlobs,
    maxFileSizeKb: index.maxFileSizeKb,
    promptStyle: index.promptStyle,
  };
}

describe('indexStorage off-main-thread load/save', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(process.cwd(), 'index-storage-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('saves and loads an index without synchronous fs calls while keeping the event loop ticking', async () => {
    const source = await fs.readFile(path.resolve('src/search/indexStorage.ts'), 'utf8');
    expect(source).not.toMatch(/Sync\(/);

    const indexPath = path.join(root, '.forge', 'embeddings.index.json');
    const index = makeIndex(2500);
    const expected = compatibilityFor(index);

    let ticks = 0;
    const ticker = setInterval(() => {
      ticks++;
    }, 1);

    try {
      await saveIndexOffMainThread(indexPath, index);
      const loaded = await loadIndexOffMainThread(indexPath, expected);
      expect(loaded).not.toBeNull();
      expect(loaded?.chunks).toHaveLength(2500);
      expect(loaded?.files['file-0.ts']).toEqual({ mtimeMs: 1000, size: 24 });
      expect(ticks).toBeGreaterThan(0);
    } finally {
      clearInterval(ticker);
    }
  });

  it('returns null for an incompatible version-5 index without throwing', async () => {
    const indexPath = path.join(root, '.forge', 'embeddings.index.json');
    await fs.mkdir(path.dirname(indexPath), { recursive: true });
    await fs.writeFile(indexPath, JSON.stringify({ version: 5, chunks: [] }), 'utf8');

    const loaded = await loadIndexOffMainThread(indexPath, compatibilityFor(makeIndex(0)));
    expect(loaded).toBeNull();
  });

  it('rejects promptly when aborted before or during load', async () => {
    const indexPath = path.join(root, '.forge', 'embeddings.index.json');
    const index = makeIndex(100);
    await saveIndexOffMainThread(indexPath, index);

    const controller = new AbortController();
    const pending = loadIndexOffMainThread(indexPath, compatibilityFor(index), controller.signal);
    controller.abort(new DOMException('Cancelled', 'AbortError'));

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});
