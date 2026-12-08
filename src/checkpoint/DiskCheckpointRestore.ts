import * as fs from 'fs';
import * as path from 'path';
import { hashCheckpointFile } from './CheckpointFileIO';
import { isPathInside } from '../util/pathContainment';
import {
  type CommittedCheckpointManifest,
  type DiskCheckpointReference,
  fromManifestPath,
  parseCommittedManifest,
} from './CheckpointManifest';
import { fingerprintMemoryState } from './MemoryCheckpointState';
import { errorCode } from '../util/errorCode';

/** Refuse a target whose path text sits inside the workspace but whose real
 *  route does not: a folder the turn replaced with a link to somewhere else
 *  would take the restore's writes with it. Every ancestor below the root is
 *  checked, and a link is allowed only when where it really leads is still
 *  inside the workspace. */
async function assertNoEscapingLink(root: string, target: string): Promise<void> {
  const resolvedRoot = path.resolve(root);
  let ancestor = path.dirname(target);
  while (path.resolve(ancestor) !== resolvedRoot) {
    const stat = await lstatOrNull(ancestor);
    if (stat?.isSymbolicLink()) {
      const realRoot = await fs.promises.realpath(resolvedRoot);
      const resolved = await fs.promises.realpath(ancestor).catch(() => undefined);
      if (resolved === undefined || !isPathInside(realRoot, resolved)) {
        throw new Error(
          `Checkpoint target ${path.basename(target)} passes through ${path.basename(ancestor)}, a link out of the workspace`,
        );
      }
    }
    ancestor = path.dirname(ancestor);
  }
}

async function resolveWorkspaceTarget(root: string, relativePath: string): Promise<string> {
  const target = path.resolve(root, fromManifestPath(relativePath));
  if (target === root || !isPathInside(root, target)) {
    throw new Error('Checkpoint target escapes workspace');
  }
  await assertNoEscapingLink(root, target);
  return target;
}

async function removeCheckpointTarget(target: string): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(target);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return;
    throw err;
  }
  if (stat.isSymbolicLink()) await fs.promises.unlink(target);
  else await fs.promises.rm(target, { recursive: true, force: true });
}

async function isExistingDirectory(target: string): Promise<boolean> {
  try {
    const stat = await fs.promises.lstat(target);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return false;
    throw err;
  }
}

async function lstatOrNull(target: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.lstat(target);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return undefined;
    throw err;
  }
}

/** Options for the two operations that compare the workspace against a
 *  checkpoint. `tolerateOwnRestoreState` is set only when retrying a restore
 *  this checkpoint already started, so its own half-finished work is not read
 *  as a user edit. */
export interface DiskCheckpointConflictOptions {
  tolerateOwnRestoreState?: boolean;
}

/** Could this checkpoint's own restore have produced the current state of the
 *  path? Deleting it is the first step of restoring a created path or a file,
 *  and writing the stored bytes back is the last one, so either is where an
 *  interrupted restore sits. Anything else is somebody else's change. */
async function restoreCouldHaveProducedState(
  manifest: CommittedCheckpointManifest,
  relativePath: string,
  target: string,
): Promise<boolean> {
  const stat = await lstatOrNull(target);
  if (!stat) {
    return (
      manifest.createdPaths.includes(relativePath) ||
      manifest.originalEntries.some(
        (entry) => entry.relativePath === relativePath && entry.kind === 'file',
      )
    );
  }
  const entry = manifest.originalEntries.find(
    (candidate) => candidate.relativePath === relativePath,
  );
  if (!entry || entry.kind !== 'file' || !stat.isFile()) return false;
  return stat.size === entry.size && (await hashCheckpointFile(target)) === entry.sha256;
}

interface StagedCheckpointBlobs {
  directory: string;
  byPath: Map<string, string>;
}

async function stageCheckpointBlobs(
  reference: DiskCheckpointReference,
  root: string,
  entries: CommittedCheckpointManifest['originalEntries'],
): Promise<StagedCheckpointBlobs> {
  const directory = await fs.promises.mkdtemp(
    path.join(path.dirname(root), `.${path.basename(root)}.forge-restore-`),
  );
  const byPath = new Map<string, string>();
  try {
    let index = 0;
    for (const entry of entries.filter((candidate) => candidate.kind === 'file')) {
      const blob = path.resolve(reference.checkpointDir, fromManifestPath(entry.blobPath));
      if (!isPathInside(reference.checkpointDir, blob))
        throw new Error('Checkpoint blob escapes storage');
      const stat = await fs.promises.stat(blob);
      if (stat.size !== entry.size)
        throw new Error(`Checkpoint blob size mismatch: ${entry.relativePath}`);
      if ((await hashCheckpointFile(blob)) !== entry.sha256) {
        throw new Error(`Checkpoint blob hash mismatch: ${entry.relativePath}`);
      }

      const stagedBlob = path.join(directory, `${index++}.bin`);
      await fs.promises.copyFile(blob, stagedBlob);
      const stagedStat = await fs.promises.stat(stagedBlob);
      if (
        stagedStat.size !== entry.size ||
        (await hashCheckpointFile(stagedBlob)) !== entry.sha256
      ) {
        throw new Error(`Checkpoint staging verification failed: ${entry.relativePath}`);
      }
      byPath.set(entry.relativePath, stagedBlob);
    }
    return { directory, byPath };
  } catch (error) {
    await fs.promises.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function restoreDiskCheckpoint(
  reference: DiskCheckpointReference,
  options: DiskCheckpointConflictOptions = {},
): Promise<string[]> {
  const manifest = parseCommittedManifest(
    await fs.promises.readFile(reference.manifestPath, 'utf8'),
  );
  const root = path.resolve(reference.workspaceRoot);
  await assertDiskCheckpointCurrent(reference, manifest, options);
  if (path.resolve(manifest.workspaceRoot) !== root)
    throw new Error('Checkpoint workspace mismatch');
  const staged = await stageCheckpointBlobs(reference, root, manifest.originalEntries);
  try {
    for (const relativePath of [...manifest.createdPaths].sort((a, b) => b.length - a.length)) {
      await removeCheckpointTarget(await resolveWorkspaceTarget(root, relativePath));
    }
    // Folders are created first, but without their recorded modes: a folder
    // stored read-only would refuse the files this same restore still has to
    // write inside it. Shortest path first, because the manifest promises no
    // order: a parent has to exist - and any file that took its place be
    // removed - before a folder under it can be made.
    const directories = manifest.originalEntries.filter((entry) => entry.kind === 'directory');
    for (const entry of [...directories].sort(
      (a, b) => a.relativePath.length - b.relativePath.length,
    )) {
      const target = await resolveWorkspaceTarget(root, entry.relativePath);
      if (!(await isExistingDirectory(target))) await removeCheckpointTarget(target);
      await fs.promises.mkdir(target, { recursive: true });
    }
    for (const entry of manifest.originalEntries.filter(
      (candidate) => candidate.kind !== 'directory',
    )) {
      const target = await resolveWorkspaceTarget(root, entry.relativePath);
      await removeCheckpointTarget(target);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      if (entry.kind === 'symlink') {
        await fs.promises.symlink(entry.target, target, entry.linkType);
        continue;
      }
      const blob = staged.byPath.get(entry.relativePath);
      if (!blob) throw new Error(`Checkpoint blob missing for ${entry.relativePath}`);
      await fs.promises.copyFile(blob, target);
      await fs.promises.chmod(target, entry.mode);
    }
    // Directory modes go on last, deepest first, so a folder is made read-only
    // only once everything it has to hold is already in place.
    directories.sort((a, b) => b.relativePath.length - a.relativePath.length);
    for (const entry of directories) {
      await fs.promises.chmod(await resolveWorkspaceTarget(root, entry.relativePath), entry.mode);
    }
  } finally {
    await fs.promises.rm(staged.directory, { recursive: true, force: true });
  }
  return [...reference.changedPaths];
}

export async function assertDiskCheckpointCurrent(
  reference: DiskCheckpointReference,
  parsedManifest?: ReturnType<typeof parseCommittedManifest>,
  options: DiskCheckpointConflictOptions = {},
): Promise<void> {
  const manifest =
    parsedManifest ??
    parseCommittedManifest(await fs.promises.readFile(reference.manifestPath, 'utf8'));
  if (!manifest.postconditions) {
    throw new Error('Checkpoint has no conflict metadata; Undo refused for safety.');
  }
  const root = path.resolve(reference.workspaceRoot);
  if (path.resolve(manifest.workspaceRoot) !== root)
    throw new Error('Checkpoint workspace mismatch');
  for (const postcondition of manifest.postconditions) {
    const target = await resolveWorkspaceTarget(root, postcondition.relativePath);
    if (fingerprintMemoryState(target) === postcondition.fingerprint) continue;
    if (
      options.tolerateOwnRestoreState &&
      (await restoreCouldHaveProducedState(manifest, postcondition.relativePath, target))
    ) {
      continue;
    }
    throw new Error(
      `Workspace changed after checkpoint ${manifest.turnId}: ${postcondition.relativePath}. Undo refused.`,
    );
  }
}

export async function discardDiskCheckpoint(reference: DiskCheckpointReference): Promise<void> {
  await fs.promises.rm(reference.checkpointDir, { recursive: true, force: true });
}
