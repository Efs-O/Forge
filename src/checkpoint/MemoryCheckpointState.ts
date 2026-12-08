import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { assertCheckpointWithinLimits, type CheckpointLimits } from './CheckpointPolicy';
import { writeFileAtomicSync } from '../util/atomicWrite';
import { errorCode } from '../util/errorCode';

type MemorySymlinkState = {
  kind: 'symlink';
  target: string;
  /** The kind the link has to be created as to look like the one that was
   *  there. Windows needs it: a directory link is a junction there, and a link
   *  created without the type is a file link, which needs a privilege the
   *  extension host usually lacks. */
  linkType: 'file' | 'dir' | 'junction';
};

type MemoryLeafState =
  | { kind: 'file'; content: Buffer }
  | { kind: 'directory' }
  | MemorySymlinkState;

interface MemoryDirectoryEntry {
  relativePath: string;
  state: MemoryLeafState;
}

export type MemorySnapshotState =
  | { kind: 'missing' }
  | { kind: 'file'; content: Buffer }
  | { kind: 'directory'; entries: MemoryDirectoryEntry[] }
  | MemorySymlinkState;

/** The type a link must be recreated as. A link whose target cannot be
 *  resolved is treated as a file link, the same guess CheckpointInventory
 *  makes for a dangling one. */
function captureSymlinkState(link: string): MemorySymlinkState {
  let targetIsDirectory = false;
  try {
    targetIsDirectory = fs.statSync(link).isDirectory();
  } catch {
    targetIsDirectory = false;
  }
  return {
    kind: 'symlink',
    target: fs.readlinkSync(link),
    linkType: targetIsDirectory ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file',
  };
}

export function captureMemoryState(target: string, limits?: CheckpointLimits): MemorySnapshotState {
  // lstat, not existsSync: a link to a missing target still exists as a link,
  // and its snapshot has to restore the link instead of deleting it.
  const stat = lstatOrNull(target);
  if (!stat) return { kind: 'missing' };
  if (stat.isSymbolicLink()) return captureSymlinkState(target);
  if (stat.isFile()) {
    if (limits) assertCheckpointWithinLimits({ totalBytes: stat.size, fileCount: 1 }, limits);
    return { kind: 'file', content: fs.readFileSync(target) };
  }
  if (!stat.isDirectory()) throw new Error(`CheckpointStack: unsupported path type ${target}`);

  const entries: MemoryDirectoryEntry[] = [];
  let totalBytes = 0;
  let fileCount = 0;
  const assertWithinLimits = (): void => {
    if (limits) assertCheckpointWithinLimits({ totalBytes, fileCount }, limits);
  };
  const walk = (directory: string, relativeDirectory: string): void => {
    for (const name of fs.readdirSync(directory)) {
      const absolute = path.join(directory, name);
      const relativePath = path.join(relativeDirectory, name);
      const entryStat = fs.lstatSync(absolute);
      if (entryStat.isDirectory()) {
        entries.push({ relativePath, state: { kind: 'directory' } });
        walk(absolute, relativePath);
      } else if (entryStat.isSymbolicLink()) {
        entries.push({ relativePath, state: captureSymlinkState(absolute) });
      } else if (entryStat.isFile()) {
        totalBytes += entryStat.size;
        fileCount += 1;
        assertWithinLimits();
        entries.push({
          relativePath,
          state: { kind: 'file', content: fs.readFileSync(absolute) },
        });
      }
    }
  };
  walk(target, '');
  return { kind: 'directory', entries };
}

/** Stable content/type fingerprint used to reject stale destructive restores. */
export function fingerprintMemoryState(target: string): string {
  const hash = createHash('sha256');
  const visit = (absolute: string, relative: string): void => {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(absolute);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        hash.update(`missing:${relative}\0`);
        return;
      }
      throw error;
    }
    const mode = stat.mode & 0o7777;
    if (stat.isSymbolicLink()) {
      hash.update(`symlink:${relative}:${mode}:${fs.readlinkSync(absolute)}\0`);
      return;
    }
    if (stat.isFile()) {
      hash.update(`file:${relative}:${mode}:`);
      hash.update(fs.readFileSync(absolute));
      hash.update('\0');
      return;
    }
    if (!stat.isDirectory()) throw new Error(`CheckpointStack: unsupported path type ${absolute}`);
    hash.update(`directory:${relative}:${mode}\0`);
    for (const name of fs.readdirSync(absolute).sort()) {
      visit(path.join(absolute, name), relative ? `${relative}/${name}` : name);
    }
  };
  visit(path.resolve(target), '');
  return hash.digest('hex');
}

function lstatOrNull(target: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

function fileContentMatches(target: string, stat: fs.Stats, content: Buffer): boolean {
  return stat.isFile() && stat.size === content.length && fs.readFileSync(target).equals(content);
}

function leafStateMatchesDisk(target: string, state: MemoryLeafState): boolean {
  const stat = lstatOrNull(target);
  if (!stat) return false;
  if (state.kind === 'directory') return stat.isDirectory();
  if (state.kind === 'symlink') {
    return stat.isSymbolicLink() && fs.readlinkSync(target) === state.target;
  }
  return fileContentMatches(target, stat, state.content);
}

function collectRecordedPaths(directory: string, relativeDirectory: string, into: Set<string>) {
  for (const name of fs.readdirSync(directory)) {
    const relativePath = relativeDirectory ? `${relativeDirectory}${path.sep}${name}` : name;
    into.add(relativePath);
    if (lstatOrNull(path.join(directory, name))?.isDirectory()) {
      collectRecordedPaths(path.join(directory, name), relativePath, into);
    }
  }
}

/** Does the path on disk already hold exactly what this snapshot recorded?
 *  Undo needs it to tell "an earlier attempt already put this back" from a real
 *  conflict: a restored path no longer matches the post-turn fingerprint, so
 *  comparing that alone would refuse Undo for the checkpoint forever. */
export function memoryStateMatchesDisk(target: string, state: MemorySnapshotState): boolean {
  const stat = lstatOrNull(target);
  if (state.kind === 'missing') return stat === undefined;
  if (!stat) return false;
  if (state.kind === 'symlink') {
    return stat.isSymbolicLink() && fs.readlinkSync(target) === state.target;
  }
  if (state.kind === 'file') return fileContentMatches(target, stat, state.content);
  if (!stat.isDirectory()) return false;
  for (const entry of state.entries) {
    if (!leafStateMatchesDisk(path.join(target, entry.relativePath), entry.state)) return false;
  }
  // A path the turn created inside a snapshotted directory is only undone by
  // removing it, so an extra entry means the directory is not back yet.
  const recorded = new Set(state.entries.map((entry) => entry.relativePath));
  const onDisk = new Set<string>();
  collectRecordedPaths(target, '', onDisk);
  return [...onDisk].every((relativePath) => recorded.has(relativePath));
}

/** Remove whatever sits at the path, unliking a link first. fs.rmSync answers
 *  success and leaves a dangling junction in place on Windows, and without
 *  `recursive` it refuses any link at all with "Path is a directory", which
 *  would mask the error the caller is about to report. */
function removeExisting(target: string): void {
  const stat = lstatOrNull(target);
  if (!stat) return;
  if (stat.isSymbolicLink()) fs.unlinkSync(target);
  else fs.rmSync(target, { recursive: true, force: true });
}

export function restoreMemoryState(target: string, state: MemorySnapshotState): void {
  if (state.kind === 'missing') {
    removeExisting(target);
    return;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (state.kind === 'file') {
    writeFileAtomicSync(target, state.content);
    return;
  }
  if (state.kind === 'symlink') {
    const stagingLink = path.join(
      path.dirname(target),
      `.${path.basename(target)}.forge-link-${process.pid}-${Date.now()}`,
    );
    try {
      fs.symlinkSync(state.target, stagingLink, state.linkType);
      // Whatever the turn left at the target goes first: renaming a link onto a
      // non-empty directory fails on every platform, and onto an existing link
      // fails on Windows.
      removeExisting(target);
      fs.renameSync(stagingLink, target);
    } catch (error) {
      removeExisting(stagingLink);
      throw error;
    }
    return;
  }

  const staging = path.join(
    path.dirname(target),
    `.${path.basename(target)}.forge-restore-${process.pid}-${Date.now()}`,
  );
  fs.mkdirSync(staging, { recursive: true });
  try {
    for (const entry of state.entries) {
      const destination = path.join(staging, entry.relativePath);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      if (entry.state.kind === 'directory') fs.mkdirSync(destination, { recursive: true });
      else if (entry.state.kind === 'symlink')
        fs.symlinkSync(entry.state.target, destination, entry.state.linkType);
      else writeFileAtomicSync(destination, entry.state.content);
    }
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }

  const backup = `${staging}.previous`;
  // lstat, so a dangling link sitting at the target is moved aside instead of
  // colliding with the rename of the staged directory.
  const hadTarget = lstatOrNull(target) !== undefined;
  try {
    if (hadTarget) fs.renameSync(target, backup);
    fs.renameSync(staging, target);
  } catch (error) {
    try {
      // lstat again: the backup can be a link, and existsSync would call a
      // dangling one nothing and leave the moved-aside state behind.
      if (hadTarget && lstatOrNull(backup) && !lstatOrNull(target)) fs.renameSync(backup, target);
    } finally {
      if (lstatOrNull(staging)) fs.rmSync(staging, { recursive: true, force: true });
    }
    throw error;
  }
  if (hadTarget) fs.rmSync(backup, { recursive: true, force: true });
}
