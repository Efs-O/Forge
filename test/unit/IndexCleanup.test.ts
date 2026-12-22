import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeSupersededIndexFiles } from '../../src/search/indexCleanup';
import { saveIndexOffMainThread } from '../../src/search/indexStorage';
import {
  LEGACY_SEARCH_INDEX_FILE_NAME,
  SEARCH_INDEX_FILE_NAME,
  SEARCH_INDEX_VERSION,
  type SearchIndexFile,
} from '../../src/search/types';
import * as atomicWrite from '../../src/util/atomicWrite';

const cleanupState = vi.hoisted(() => ({ failUnlinkSuffix: '', missingOnSuffix: '' }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    unlink: async (...args: Parameters<typeof actual.unlink>) => {
      const target = String(args[0]);
      if (cleanupState.missingOnSuffix && target.endsWith(cleanupState.missingOnSuffix)) {
        // The file "vanished" in the nick of time: remove it for real, then
        // answer the way a vanished file answers.
        await actual.unlink(target).catch(() => {});
        const err = new Error(`ENOENT: no such file or directory, unlink '${target}'`);
        (err as NodeJS.ErrnoException).code = 'ENOENT';
        throw err;
      }
      if (cleanupState.failUnlinkSuffix && target.endsWith(cleanupState.failUnlinkSuffix)) {
        throw new Error('Injected unlink failure');
      }
      return actual.unlink(...args);
    },
  };
});

const UUID = '123e4567-e12b-12d3-a456-426614174000';

async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
  await new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
  });
  if (child.pid === undefined) throw new Error('spawned process reported no pid');
  return child.pid;
}

function makeSmallIndex(): SearchIndexFile {
  return {
    version: SEARCH_INDEX_VERSION,
    workspaceRoot: '/ws',
    modelPath: '/models/embed.gguf',
    includeGlobs: ['**/*'],
    excludeGlobs: [],
    maxFileSizeKb: 256,
    promptStyle: 'gemma',
    builtAt: 1_700_000_000_000,
    files: {},
    chunks: [
      {
        id: 'file-0.ts:1-2:hash',
        path: 'file-0.ts',
        languageId: 'typescript',
        startLine: 1,
        endLine: 2,
        hash: 'hash',
        text: 'export const v0 = 0;',
        embedding: new Float32Array([0.1, 0.2, 0.3, 0.4]),
      },
    ],
  };
}

describe('indexCleanup removeSupersededIndexFiles', () => {
  let root: string;

  beforeEach(async () => {
    cleanupState.failUnlinkSuffix = '';
    cleanupState.missingOnSuffix = '';
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'index-cleanup-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('removes the legacy JSON and dead-pid temp files, keeps everything else', async () => {
    const forgeDir = path.join(root, '.forge');
    await fs.mkdir(forgeDir, { recursive: true });
    const deadPid = await exitedPid();
    const legacyJson = path.join(forgeDir, LEGACY_SEARCH_INDEX_FILE_NAME);
    const deadTemp = path.join(forgeDir, `${SEARCH_INDEX_FILE_NAME}.tmp-${deadPid}-${UUID}`);
    const liveTemp = path.join(forgeDir, `${SEARCH_INDEX_FILE_NAME}.tmp-${process.pid}-${UUID}`);
    const nearMisses = [
      path.join(forgeDir, 'embeddings.index.bin.tmp-not-a-uuid'),
      path.join(forgeDir, `embeddings.index.txt.tmp-${deadPid}-${UUID}`),
      path.join(forgeDir, `other.index.json.tmp-${deadPid}-${UUID}`),
    ];
    // A folder matching the temp-file pattern is not a regular file: it stays.
    const matchingFolder = path.join(
      forgeDir,
      `${SEARCH_INDEX_FILE_NAME}.tmp-${deadPid}-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee`,
    );
    await fs.writeFile(legacyJson, '{}', 'utf8');
    await fs.writeFile(deadTemp, 'x', 'utf8');
    await fs.writeFile(liveTemp, 'x', 'utf8');
    for (const nearMiss of nearMisses) await fs.writeFile(nearMiss, 'x', 'utf8');
    await fs.mkdir(matchingFolder, { recursive: true });
    await fs.writeFile(path.join(forgeDir, 'config.yaml'), 'models: []', 'utf8');
    await fs.mkdir(path.join(forgeDir, 'sessions'), { recursive: true });

    await removeSupersededIndexFiles(path.join(forgeDir, SEARCH_INDEX_FILE_NAME));

    const remaining = (await fs.readdir(forgeDir)).sort();
    expect(remaining).toEqual(
      [
        'config.yaml',
        'sessions',
        path.basename(liveTemp),
        ...nearMisses.map((nearMiss) => path.basename(nearMiss)),
        path.basename(matchingFolder),
      ].sort(),
    );
  });

  it('leaves a folder that carries the legacy index name alone', async () => {
    const forgeDir = path.join(root, '.forge');
    await fs.mkdir(forgeDir, { recursive: true });
    await fs.mkdir(path.join(forgeDir, LEGACY_SEARCH_INDEX_FILE_NAME), { recursive: true });

    await removeSupersededIndexFiles(path.join(forgeDir, SEARCH_INDEX_FILE_NAME));

    const stats = await fs.lstat(path.join(forgeDir, LEGACY_SEARCH_INDEX_FILE_NAME));
    expect(stats.isDirectory()).toBe(true);
  });

  it('a failed save removes nothing', async () => {
    const forgeDir = path.join(root, '.forge');
    await fs.mkdir(forgeDir, { recursive: true });
    const deadPid = await exitedPid();
    await fs.writeFile(path.join(forgeDir, LEGACY_SEARCH_INDEX_FILE_NAME), '{}', 'utf8');
    const deadTempName = `${SEARCH_INDEX_FILE_NAME}.tmp-${deadPid}-${UUID}`;
    await fs.writeFile(path.join(forgeDir, deadTempName), 'x', 'utf8');

    vi.spyOn(atomicWrite, 'renameContended').mockRejectedValue(
      new Error('Injected rename failure'),
    );
    const indexPath = path.join(forgeDir, SEARCH_INDEX_FILE_NAME);
    await expect(saveIndexOffMainThread(indexPath, makeSmallIndex())).rejects.toThrow(
      /Injected rename failure/,
    );

    // The publish failed, so cleanup never ran and the save's own temp file was
    // removed by the save's failure path.
    const remaining = (await fs.readdir(forgeDir)).sort();
    expect(remaining).toEqual([LEGACY_SEARCH_INDEX_FILE_NAME, deadTempName].sort());
  });

  it('a failed removal does not fail the save', async () => {
    const forgeDir = path.join(root, '.forge');
    await fs.mkdir(forgeDir, { recursive: true });
    await fs.writeFile(path.join(forgeDir, LEGACY_SEARCH_INDEX_FILE_NAME), '{}', 'utf8');
    cleanupState.failUnlinkSuffix = LEGACY_SEARCH_INDEX_FILE_NAME;

    const indexPath = path.join(forgeDir, SEARCH_INDEX_FILE_NAME);
    await saveIndexOffMainThread(indexPath, makeSmallIndex());

    expect((await fs.stat(indexPath)).isFile()).toBe(true);
    expect((await fs.lstat(path.join(forgeDir, LEGACY_SEARCH_INDEX_FILE_NAME))).isFile()).toBe(
      true,
    );
  });

  it('treats a file that vanished before removal as success', async () => {
    const forgeDir = path.join(root, '.forge');
    await fs.mkdir(forgeDir, { recursive: true });
    const deadPid = await exitedPid();
    await fs.writeFile(path.join(forgeDir, LEGACY_SEARCH_INDEX_FILE_NAME), '{}', 'utf8');
    const deadTempName = `${SEARCH_INDEX_FILE_NAME}.tmp-${deadPid}-${UUID}`;
    await fs.writeFile(path.join(forgeDir, deadTempName), 'x', 'utf8');

    // Another window removed the legacy file between readdir and unlink:
    // ENOENT is success, not a warning, and the rest of the folder still gets
    // cleaned.
    cleanupState.missingOnSuffix = LEGACY_SEARCH_INDEX_FILE_NAME;
    await expect(
      removeSupersededIndexFiles(path.join(forgeDir, SEARCH_INDEX_FILE_NAME)),
    ).resolves.toBeUndefined();

    expect(await fs.readdir(forgeDir)).toEqual([]);
  });
});
