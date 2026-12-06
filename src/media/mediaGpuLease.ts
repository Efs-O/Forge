import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { lookupWindowsProcess } from '../backend/sdServerOwnerRecord';
import { errorMessage } from '../util/describeError';
import { isJsonObject, parseJsonValue } from '../util/jsonInput';
import { errorCode } from '../util/errorCode';

export interface MediaGpuLeaseRecord {
  pid: number;
  process_start_time: number;
  owner: string;
  gpu: number;
  started_at: string;
}

export interface MediaGpuLeaseHandle {
  /** The record this handle holds now; `transfer` replaces it and `release` compares against it. */
  readonly record: MediaGpuLeaseRecord;
  /** Atomically transfer this lease to another live process, changing only its
   * identity. Refuse without writing if this handle no longer owns the lease.
   */
  transfer(pid: number, processStartTime: number): Promise<void>;
  release(): Promise<void>;
}

export interface MediaGpuLeaseDeps {
  leasePath?: string;
  pid?: number;
  processStartTime?: number;
  lookupProcessStartTime?: (pid: number) => Promise<number | undefined>;
  now?: () => number;
  link?: typeof fs.link;
  unlink?: typeof fs.unlink;
  rename?: typeof fs.rename;
}

const DEFAULT_LEASE_PATH = path.join(os.homedir(), '.forge', 'media-gpu', 'lease.json');

/** Acquire the shared Forge/Python lease for one configured GPU. The lease and
 *  its release stay together in `makeHandle`; everything here is the one-time
 *  decision of whether the file on disk may become ours. */
export async function acquireMediaGpuLease(
  owner: string,
  gpu: number,
  deps: MediaGpuLeaseDeps = {},
): Promise<MediaGpuLeaseHandle> {
  if (!owner.trim()) throw new Error('Media GPU lease owner must not be empty.');
  if (!Number.isInteger(gpu) || gpu < 0)
    throw new Error('Media GPU lease GPU must be nonnegative.');
  const leasePath = deps.leasePath ?? DEFAULT_LEASE_PATH;
  const pid = deps.pid ?? process.pid;
  const processStartTime =
    deps.processStartTime ?? (await (deps.lookupProcessStartTime ?? lookupProcessStartTime)(pid));
  if (processStartTime === undefined) {
    throw new Error(
      `Could not determine process start time for pid ${pid}; media GPU lease refused.`,
    );
  }
  const record: MediaGpuLeaseRecord = {
    pid,
    process_start_time: processStartTime,
    owner,
    gpu,
    started_at: new Date((deps.now ?? Date.now)()).toISOString(),
  };
  await fs.mkdir(path.dirname(leasePath), { recursive: true });

  try {
    await createExclusive(leasePath, record, deps);
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
    await reclaimExistingLease(leasePath, record, owner, pid, processStartTime, deps);
  }

  return makeHandle(leasePath, record, deps);
}

/**
 * The lease file already exists. Either the holder is this same dead process —
 * then our own leaked file is reclaimed — or a live process holds it and the
 * lease is refused, or the holder is gone: the stale file is moved aside, the
 * slot is re-checked, and only then is our record written.
 */
async function reclaimExistingLease(
  leasePath: string,
  record: MediaGpuLeaseRecord,
  owner: string,
  pid: number,
  processStartTime: number,
  deps: MediaGpuLeaseDeps,
): Promise<void> {
  const existing = await readLease(leasePath);
  const holderStart = await (deps.lookupProcessStartTime ?? lookupProcessStartTime)(existing.pid);
  if (holderStart !== undefined && holderStart === existing.process_start_time) {
    if (
      existing.pid === pid &&
      existing.process_start_time === processStartTime &&
      existing.owner === owner
    ) {
      process.emitWarning(
        `[Forge] Reclaiming leaked media GPU lease for ${owner} at "${leasePath}".`,
      );
      await (deps.unlink ?? fs.unlink)(leasePath);
      await createExclusive(leasePath, record, deps);
      return;
    }
    throw new Error(
      `Media GPU lease (one lock for every media GPU) is held by ${existing.owner} (pid ${existing.pid}, GPU ${existing.gpu}) at "${leasePath}".`,
    );
  }
  await moveStaleLeaseAside(leasePath, existing, deps);
  try {
    await createExclusive(leasePath, record, deps);
  } catch (retryError) {
    if (errorCode(retryError) === 'EEXIST') {
      throw new Error(`Media GPU lease was claimed during stale-lease recovery at "${leasePath}".`);
    }
    throw retryError;
  }
  await pruneStaleLeases(path.dirname(leasePath));
}

/** Move a lease whose holder is gone out of the way under a unique name, and
 *  refuse if someone else's record turned up in the slot while we looked. */
async function moveStaleLeaseAside(
  leasePath: string,
  existing: MediaGpuLeaseRecord,
  deps: MediaGpuLeaseDeps,
): Promise<void> {
  const stalePath = path.join(
    path.dirname(leasePath),
    `lease.stale-${(deps.now ?? Date.now)()}-${randomBytes(6).toString('hex')}.json`,
  );
  try {
    await (deps.rename ?? fs.rename)(leasePath, stalePath);
  } catch (renameError) {
    if (errorCode(renameError) !== 'ENOENT') {
      throw new Error(
        `Could not atomically reclaim stale media GPU lease "${leasePath}": ${errorMessage(renameError)}`,
      );
    }
  }
  let moved: MediaGpuLeaseRecord | undefined;
  try {
    moved = await readLease(stalePath);
  } catch (readError) {
    if (errorCode(readError) !== 'ENOENT') throw readError;
  }
  if (
    moved &&
    (moved.pid !== existing.pid ||
      moved.process_start_time !== existing.process_start_time ||
      moved.started_at !== existing.started_at)
  ) {
    await restoreStaleLease(stalePath, leasePath, deps);
    throw new Error(
      `Media GPU lease at "${leasePath}" was claimed during stale-lease recovery; refusing to replace it.`,
    );
  }
}

/** Put a lease we moved aside back at its slot, because it turned out to be
 *  someone else's live record rather than ours to remove. */
async function restoreStaleLease(
  stalePath: string,
  leasePath: string,
  deps: MediaGpuLeaseDeps,
): Promise<void> {
  try {
    await (deps.link ?? fs.link)(stalePath, leasePath);
    await (deps.unlink ?? fs.unlink)(stalePath);
  } catch (restoreError) {
    if (errorCode(restoreError) === 'EEXIST') {
      throw new Error(
        `A live media GPU lease was claimed during stale-lease recovery; inspect both "${leasePath}" and "${stalePath}".`,
      );
    }
    throw restoreError;
  }
}

function makeHandle(
  leasePath: string,
  initialRecord: MediaGpuLeaseRecord,
  deps: MediaGpuLeaseDeps,
): MediaGpuLeaseHandle {
  let held = initialRecord;
  let released = false;
  return {
    get record() {
      return held;
    },
    async transfer(pid: number, processStartTime: number): Promise<void> {
      if (released) {
        throw new Error(
          `Media GPU lease for ${held.owner} (pid ${held.pid}) is already released; it cannot be transferred.`,
        );
      }
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        throw new Error(`Media GPU lease cannot transfer to pid ${pid}.`);
      }
      if (!Number.isSafeInteger(processStartTime) || processStartTime <= 0) {
        throw new Error(
          `Media GPU lease cannot transfer to process start time ${processStartTime}.`,
        );
      }
      const current = await readLease(leasePath);
      if (current.pid !== held.pid || current.process_start_time !== held.process_start_time) {
        throw new Error(
          `Could not transfer the media GPU lease: "${leasePath}" is no longer held by ` +
            `${held.owner} (pid ${held.pid}); it now names ${current.owner} (pid ${current.pid}), ` +
            'so this handle does not own it and the file was left alone.',
        );
      }
      const next: MediaGpuLeaseRecord = { ...held, pid, process_start_time: processStartTime };
      await replaceLease(leasePath, next, deps);
      held = next;
    },
    async release() {
      if (released) return;
      let current: MediaGpuLeaseRecord;
      try {
        current = await readLease(leasePath);
      } catch (error) {
        if (errorCode(error) === 'ENOENT') {
          released = true;
          return;
        }
        // A read that fails is not a release. Marking it done here was the old
        // bug: the retry became a silent no-op and the lease leaked.
        throw error;
      }
      if (current.pid !== held.pid || current.process_start_time !== held.process_start_time) {
        released = true;
        return;
      }
      await (deps.unlink ?? fs.unlink)(leasePath);
      released = true;
    },
  };
}

/** Read and validate the cross-language lease wire format. */
async function createExclusive(
  leasePath: string,
  record: MediaGpuLeaseRecord,
  deps: MediaGpuLeaseDeps,
): Promise<void> {
  const tempPath = path.join(
    path.dirname(leasePath),
    `lease.${process.pid}-${randomBytes(8).toString('hex')}.tmp`,
  );
  const handle = await fs.open(tempPath, 'wx');
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
    await handle.sync();
    await (deps.link ?? fs.link)(tempPath, leasePath);
  } finally {
    try {
      await handle.close();
    } finally {
      await (deps.unlink ?? fs.unlink)(tempPath).catch((error: unknown) => {
        if (errorCode(error) !== 'ENOENT') throw error;
      });
    }
  }
}

/**
 * Replace an existing lease file with `record` atomically: the same complete
 * temp file `createExclusive` writes, then renamed over the lease. A reader —
 * the Python media taker, or another Forge window — may hold `lease.json` open,
 * which on Windows answers `EPERM`/`EBUSY`, so the rename is retried a few
 * times. A failure leaves the old record in place and no temp file behind.
 */
async function replaceLease(
  leasePath: string,
  record: MediaGpuLeaseRecord,
  deps: MediaGpuLeaseDeps,
): Promise<void> {
  const tempPath = path.join(
    path.dirname(leasePath),
    `lease.${process.pid}-${randomBytes(8).toString('hex')}.tmp`,
  );
  try {
    await writeLeaseTemp(tempPath, record);
    await renameOver(tempPath, leasePath, deps);
  } finally {
    await (deps.unlink ?? fs.unlink)(tempPath).catch((error: unknown) => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
  }
}

const RENAME_ATTEMPTS = 5;
const RENAME_BACKOFF_MS = 25;

/** Writes the whole record and flushes it; the close must land before the rename. */
async function writeLeaseTemp(tempPath: string, record: MediaGpuLeaseRecord): Promise<void> {
  const handle = await fs.open(tempPath, 'wx');
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
    await handle.sync();
  } finally {
    // Our own handle holding the temp file open is a sharing violation on
    // Windows, so unlike `createExclusive`'s link this rename cannot overlap it.
    await handle.close();
  }
}

async function renameOver(from: string, to: string, deps: MediaGpuLeaseDeps): Promise<void> {
  const renameImpl = deps.rename ?? fs.rename;
  for (let attempt = 1; ; attempt++) {
    try {
      await renameImpl(from, to);
      return;
    } catch (error) {
      if (errorCode(error) !== 'EPERM' && errorCode(error) !== 'EBUSY') throw error;
      if (attempt >= RENAME_ATTEMPTS) {
        throw new Error(
          `Could not replace media GPU lease "${to}" after ${attempt} rename attempts: ` +
            `${errorMessage(error)}. Another reader may still have the file open.`,
        );
      }
      await new Promise<void>((resolve) => setTimeout(resolve, RENAME_BACKOFF_MS * attempt));
    }
  }
}

async function pruneStaleLeases(directory: string): Promise<void> {
  const stale = (await fs.readdir(directory))
    .filter((name) => /^lease\.stale-.*\.json$/.test(name))
    .sort()
    .reverse();
  for (const name of stale.slice(5)) await fs.unlink(path.join(directory, name));
}

async function readLease(leasePath: string): Promise<MediaGpuLeaseRecord> {
  let raw: string;
  try {
    raw = await fs.readFile(leasePath, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') throw error;
    throw new Error(`Could not read media GPU lease "${leasePath}": ${errorMessage(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = parseJsonValue(raw);
  } catch {
    throw new Error(`Malformed media GPU lease JSON at "${leasePath}"; inspect it manually.`);
  }
  if (!isLeaseRecord(parsed)) {
    throw new Error(`Malformed media GPU lease at "${leasePath}"; inspect it manually.`);
  }
  return parsed;
}

/** A safe integer at or above `floor`; `Number.isSafeInteger` alone narrows nothing. */
function intAtLeast(value: unknown, floor: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= floor;
}

/**
 * The lease shape, checked by hand rather than by a schema: it already rejects
 * a `started_at` the sweep cannot parse and a non-positive pid, which a field
 * schema would need refinements for. Reused as it stands rather than doubled.
 */
function isLeaseRecord(value: unknown): value is MediaGpuLeaseRecord {
  if (!isJsonObject(value)) return false;
  const row = value;
  return (
    intAtLeast(row['pid'], 1) &&
    intAtLeast(row['process_start_time'], 1) &&
    typeof row['owner'] === 'string' &&
    row['owner'].length > 0 &&
    intAtLeast(row['gpu'], 0) &&
    typeof row['started_at'] === 'string' &&
    !Number.isNaN(Date.parse(row['started_at']))
  );
}

async function lookupProcessStartTime(pid: number): Promise<number | undefined> {
  if (process.platform !== 'win32') {
    throw new Error('Media GPU process identity currently requires Windows Get-CimInstance.');
  }
  return (await lookupWindowsProcess(pid))?.createdAt;
}
