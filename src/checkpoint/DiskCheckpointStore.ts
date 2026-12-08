import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  type CheckpointCoverage,
  type CheckpointInventory,
  type InventoryEntry,
  inventoryCheckpointCoverage,
} from './CheckpointInventory';
import {
  CHECKPOINT_MANIFEST_VERSION,
  type CommittedCheckpointManifest,
  type DiskCheckpointReference,
  type StoredCheckpointEntry,
  fromManifestPath,
} from './CheckpointManifest';
import {
  FREE_SPACE_RESERVE_BYTES,
  formatCheckpointBytes,
  readAndHashCheckpointFile,
  throwIfCheckpointAborted,
} from './CheckpointFileIO';
import { writeFileAtomic } from '../util/atomicWrite';
import { isPathInside } from '../util/pathContainment';
import {
  checkpointEntryChanged,
  checkpointInventoriesMatch,
  minimalCreatedCheckpointPaths,
} from './CheckpointDiff';
import {
  assertCheckpointWithinLimits,
  validateCheckpointLimits,
  type CheckpointLimits,
} from './CheckpointPolicy';
import { getLogger } from '../util/logger';
import {
  assertDiskCheckpointCurrent,
  discardDiskCheckpoint,
  restoreDiskCheckpoint,
  type DiskCheckpointConflictOptions,
} from './DiskCheckpointRestore';
import { reportExistingCheckpointRecoveryData } from './CheckpointRecovery';
import { fingerprintMemoryState } from './MemoryCheckpointState';

const log = getLogger();
const CHECKPOINT_IO_BATCH_SIZE = 8;

/** Bound open files while overlapping the small-file I/O in large workspaces. */
async function mapCheckpointEntries<T, R>(
  entries: readonly T[],
  signal: AbortSignal,
  visit: (entry: T) => Promise<R>,
  onComplete?: (entry: T, result: R) => void,
): Promise<R[]> {
  const results: R[] = [];
  for (let offset = 0; offset < entries.length; offset += CHECKPOINT_IO_BATCH_SIZE) {
    throwIfCheckpointAborted(signal);
    const batch = entries.slice(offset, offset + CHECKPOINT_IO_BATCH_SIZE);
    // Wait for every in-flight write before a failure can clean up the checkpoint directory.
    const settled = await Promise.allSettled(batch.map(visit));
    for (let index = 0; index < settled.length; index += 1) {
      const outcome = settled[index];
      if (outcome.status === 'rejected') throw outcome.reason;
      const entry = batch[index];
      results.push(outcome.value);
      onComplete?.(entry, outcome.value);
      throwIfCheckpointAborted(signal);
    }
  }
  return results;
}

export interface CheckpointProgress {
  phase: 'inventory' | 'capture' | 'finalize';
  completedFiles: number;
  totalFiles: number;
  completedBytes: number;
  totalBytes: number;
}

export interface PreparedDiskCheckpoint {
  finish(): Promise<DiskCheckpointReference | null>;
  discard(): Promise<void>;
}

interface PreparedState {
  checkpointDir: string;
  pendingManifestPath: string;
  turnId: string;
  workspaceRoot: string;
  coverage: CheckpointCoverage;
  baseline: StoredCheckpointEntry[];
  onProgress?: (progress: CheckpointProgress) => void;
}

function storedMetadata(entry: InventoryEntry): StoredCheckpointEntry {
  if (entry.kind === 'directory') {
    return { kind: 'directory', relativePath: entry.relativePath, mode: entry.mode };
  }
  if (entry.kind === 'symlink') {
    return {
      kind: 'symlink',
      relativePath: entry.relativePath,
      target: entry.target,
      linkType: entry.linkType,
    };
  }
  throw new Error('File checkpoint entry requires a stored blob');
}

/** Read every covered file once and store its bytes, in the order
 *  `mapCheckpointEntries` walks them, reporting progress per file. The read and
 *  the write of one file happen together, so a crash mid-prepare leaves a
 *  checkpoint directory with whole blobs in it, never a half-written one. */
async function captureBaseline(
  inventory: CheckpointInventory,
  blobsDir: string,
  signal: AbortSignal,
  onProgress: ((progress: CheckpointProgress) => void) | undefined,
): Promise<StoredCheckpointEntry[]> {
  let completedFiles = 0;
  let completedBytes = 0;
  return mapCheckpointEntries(
    inventory.entries,
    signal,
    async (entry): Promise<StoredCheckpointEntry> => {
      if (entry.kind !== 'file') return storedMetadata(entry);
      const blobName = `${crypto.createHash('sha256').update(entry.relativePath).digest('hex')}.bin`;
      const blobPath = `blobs/${blobName}`;
      const sha256 = await readAndHashCheckpointFile(
        entry.absolutePath,
        path.join(blobsDir, blobName),
        entry,
        signal,
      );
      return {
        kind: 'file',
        relativePath: entry.relativePath,
        blobPath,
        sha256,
        size: entry.size,
        mode: entry.mode,
      };
    },
    (entry) => {
      if (entry.kind !== 'file') return;
      completedFiles += 1;
      completedBytes += entry.size;
      onProgress?.({
        phase: 'capture',
        completedFiles,
        totalFiles: inventory.fileCount,
        completedBytes,
        totalBytes: inventory.totalBytes,
      });
    },
  );
}

/** Hash every covered file as it now stands, so finalize can tell which
 *  baseline entries the turn actually changed. */
async function hashCurrentFiles(
  current: CheckpointInventory,
  neverAborted: AbortSignal,
  onProgress: ((progress: CheckpointProgress) => void) | undefined,
): Promise<Map<string, string>> {
  const currentHashes = new Map<string, string>();
  let completedFiles = 0;
  let completedBytes = 0;
  await mapCheckpointEntries(
    current.entries.filter((entry) => entry.kind === 'file'),
    neverAborted,
    async (entry) => readAndHashCheckpointFile(entry.absolutePath, undefined, entry, neverAborted),
    (entry, sha256) => {
      currentHashes.set(entry.relativePath, sha256);
      completedFiles += 1;
      completedBytes += entry.size;
      onProgress?.({
        phase: 'finalize',
        completedFiles,
        totalFiles: current.fileCount,
        completedBytes,
        totalBytes: current.totalBytes,
      });
    },
  );
  return currentHashes;
}

/** Drop the stored bytes of every baseline entry the turn did not change: the
 *  committed manifest keeps only what a restore has to put back. */
async function removeUnchangedBlobs(
  checkpointDir: string,
  baseline: StoredCheckpointEntry[],
  changedSet: Set<string>,
): Promise<void> {
  for (const entry of baseline) {
    if (entry.kind === 'file' && !changedSet.has(entry.relativePath)) {
      await fs.promises.rm(path.join(checkpointDir, fromManifestPath(entry.blobPath)), {
        force: true,
      });
    }
  }
}

export class DiskCheckpointStore {
  constructor(
    private readonly storageRoot: string,
    private readonly limits: CheckpointLimits,
  ) {
    validateCheckpointLimits(limits);
    reportExistingCheckpointRecoveryData(storageRoot);
  }

  async prepare(
    turnId: string,
    workspaceRoot: string,
    coverage: CheckpointCoverage,
    signal: AbortSignal,
    onProgress?: (progress: CheckpointProgress) => void,
  ): Promise<PreparedDiskCheckpoint> {
    const startedAt = Date.now();
    const inventory = await inventoryCheckpointCoverage(
      workspaceRoot,
      coverage,
      signal,
      'inventory',
      (progress) =>
        onProgress?.({
          phase: 'inventory',
          completedFiles: progress.fileCount,
          totalFiles: progress.fileCount,
          completedBytes: progress.totalBytes,
          totalBytes: progress.totalBytes,
        }),
    );
    assertCheckpointWithinLimits(inventory, this.limits);
    await this.assertStorageCapacity(inventory);
    const checkpointDir = await fs.promises.mkdtemp(path.join(this.storageRoot, 'turn-'));
    try {
      const blobsDir = path.join(checkpointDir, 'blobs');
      await fs.promises.mkdir(blobsDir);
      const baseline = await captureBaseline(inventory, blobsDir, signal, onProgress);
      const verifiedInventory = await inventoryCheckpointCoverage(
        workspaceRoot,
        coverage,
        signal,
        'inventory',
      );
      if (!checkpointInventoriesMatch(inventory, verifiedInventory)) {
        throw new Error(
          'Workspace changed while Forge was preparing rollback coverage; retry the turn.',
        );
      }
      log.info(
        `[Checkpoint] prepared turn=${turnId} files=${inventory.fileCount} bytes=${inventory.totalBytes} durationMs=${Date.now() - startedAt}`,
      );
      const pendingManifestPath = path.join(checkpointDir, 'manifest.pending.json');
      await writeFileAtomic(
        pendingManifestPath,
        JSON.stringify({
          version: CHECKPOINT_MANIFEST_VERSION,
          status: 'pending',
          turnId,
          workspaceRoot: inventory.workspaceRoot,
          createdAt: Date.now(),
          coverage,
          baseline,
        }),
      );
      const state: PreparedState = {
        checkpointDir,
        pendingManifestPath,
        turnId,
        workspaceRoot: inventory.workspaceRoot,
        coverage,
        baseline,
        ...(onProgress ? { onProgress } : {}),
      };
      return this.preparedHandle(state);
    } catch (err) {
      await fs.promises.rm(checkpointDir, { recursive: true, force: true });
      throw err;
    }
  }

  restore(
    reference: DiskCheckpointReference,
    options: DiskCheckpointConflictOptions = {},
  ): Promise<string[]> {
    return restoreDiskCheckpoint(reference, options);
  }

  assertCurrent(
    reference: DiskCheckpointReference,
    options: DiskCheckpointConflictOptions = {},
  ): Promise<void> {
    return assertDiskCheckpointCurrent(reference, undefined, options);
  }

  discard(reference: DiskCheckpointReference): Promise<void> {
    return discardDiskCheckpoint(reference);
  }

  private preparedHandle(state: PreparedState): PreparedDiskCheckpoint {
    let settled = false;
    return {
      finish: async () => {
        if (settled) throw new Error('Checkpoint capture already finalized');
        settled = true;
        try {
          return await this.finalize(state);
        } catch (err) {
          throw new Error(
            `Forge could not finalize rollback coverage. Recovery data is retained at ${state.checkpointDir}. ${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          );
        }
      },
      discard: async () => {
        if (settled) return;
        settled = true;
        await fs.promises.rm(state.checkpointDir, { recursive: true, force: true });
      },
    };
  }

  private async finalize(state: PreparedState): Promise<DiskCheckpointReference | null> {
    const startedAt = Date.now();
    const neverAborted = new AbortController().signal;
    const current = await inventoryCheckpointCoverage(
      state.workspaceRoot,
      state.coverage,
      neverAborted,
      'finalize',
    );
    const currentByPath = new Map(current.entries.map((entry) => [entry.relativePath, entry]));
    const baselineByPath = new Map(state.baseline.map((entry) => [entry.relativePath, entry]));
    const currentHashes = await hashCurrentFiles(current, neverAborted, state.onProgress);
    const verifiedCurrent = await inventoryCheckpointCoverage(
      state.workspaceRoot,
      state.coverage,
      neverAborted,
      'finalize',
    );
    if (!checkpointInventoriesMatch(current, verifiedCurrent)) {
      throw new Error(
        `Workspace changed while Forge was finalizing rollback coverage. Recovery data is retained at ${state.checkpointDir}.`,
      );
    }
    const originalEntries = state.baseline.filter((entry) =>
      checkpointEntryChanged(
        entry,
        currentByPath.get(entry.relativePath),
        currentHashes.get(entry.relativePath),
      ),
    );
    const changedSet = new Set(originalEntries.map((entry) => entry.relativePath));
    const createdPaths = minimalCreatedCheckpointPaths(
      current.entries
        .filter((entry) => !baselineByPath.has(entry.relativePath))
        .map((entry) => entry.relativePath),
    );
    if (originalEntries.length === 0 && createdPaths.length === 0) {
      await fs.promises.rm(state.checkpointDir, { recursive: true, force: true });
      log.info(
        `[Checkpoint] finalized turn=${state.turnId} changed=0 durationMs=${Date.now() - startedAt}`,
      );
      return null;
    }
    await removeUnchangedBlobs(state.checkpointDir, state.baseline, changedSet);
    const manifest: CommittedCheckpointManifest = {
      version: CHECKPOINT_MANIFEST_VERSION,
      status: 'committed',
      turnId: state.turnId,
      workspaceRoot: state.workspaceRoot,
      createdAt: Date.now(),
      originalEntries,
      createdPaths,
      postconditions: [...new Set([...changedSet, ...createdPaths])].map((relativePath) => ({
        relativePath,
        fingerprint: fingerprintMemoryState(
          this.resolveWorkspaceTarget(state.workspaceRoot, relativePath),
        ),
      })),
    };
    const manifestPath = path.join(state.checkpointDir, 'manifest.committed.json');
    await writeFileAtomic(manifestPath, JSON.stringify(manifest));
    await fs.promises.rm(state.pendingManifestPath, { force: true });
    const changedPaths = [...new Set([...changedSet, ...createdPaths])].map((relativePath) =>
      this.resolveWorkspaceTarget(state.workspaceRoot, relativePath),
    );
    log.info(
      `[Checkpoint] finalized turn=${state.turnId} changed=${changedPaths.length} durationMs=${Date.now() - startedAt}`,
    );
    return {
      checkpointDir: state.checkpointDir,
      manifestPath,
      workspaceRoot: state.workspaceRoot,
      changedPaths,
    };
  }

  private async assertStorageCapacity(inventory: CheckpointInventory): Promise<void> {
    await fs.promises.mkdir(this.storageRoot, { recursive: true });
    if (isPathInside(inventory.workspaceRoot, path.resolve(this.storageRoot))) {
      throw new Error('Forge checkpoint storage must be outside the workspace');
    }
    const stats = await fs.promises.statfs(this.storageRoot);
    const availableBytes = stats.bavail * stats.bsize;
    if (availableBytes < inventory.totalBytes + FREE_SPACE_RESERVE_BYTES) {
      throw new Error(
        `Forge did not start the external CLI. Checkpoint storage has ${formatCheckpointBytes(availableBytes)} free but requires at least ${formatCheckpointBytes(inventory.totalBytes + FREE_SPACE_RESERVE_BYTES)}.`,
      );
    }
  }

  private resolveWorkspaceTarget(root: string, relativePath: string): string {
    const target = path.resolve(root, fromManifestPath(relativePath));
    if (target === root || !isPathInside(root, target))
      throw new Error('Checkpoint target escapes workspace');
    return target;
  }
}
