/**
 * Lock and atomic replacement of the shared remote-state document.
 *
 * Every window watches this file for arriving workspace handoffs, so a rename
 * over it while another process reads it (EPERM on Windows) is ordinary; the
 * shared atomic writer retries that briefly and still surfaces a real
 * permission problem.
 */

import { randomUUID } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { writeFileAtomic } from '../util/atomicWrite';
import { reclaim, UNREADABLE_LOCK_GRACE_MS } from '../agentMesh/state/lock';
import { isProcessAlive } from '../util/processLiveness';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import { parseJsonValue } from '../tools/jsonInput';
import {
  dropRetiredChannelRows,
  EMPTY_REMOTE_STATE,
  LegacyRemoteStateSchema,
  migrateLegacyState,
  RemoteStateSchema,
  type RemoteStoreState,
} from './RemoteStoreSchemas';

const LOCK_WAIT_MS = 25;
const LOCK_TIMEOUT_MS = 15_000;
const LOCK_STALE_MS = 60_000;
const ORPHAN_TEMP_TTL_MS = 10 * 60_000;
const log = getLogger();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Classify Windows lock-contention errnos; unrelated failures still surface after the bounded wait. */
const CONTENTIOUS_ERRNOS = new Set(['EEXIST', 'EPERM', 'EBUSY', 'EACCES']);

export function isLockContention(code: string | undefined): boolean {
  return CONTENTIOUS_ERRNOS.has(code ?? '');
}

/**
 * Publish a complete owner record at the lock path in one filesystem operation.
 * Creating the lock path and writing it afterward leaves an empty interval that
 * can outlast UNREADABLE_LOCK_GRACE_MS when the writer is descheduled; a
 * contender can then reclaim a lock whose owner is alive.
 */
async function tryPublishRemoteStateLock(lockPath: string, record: string): Promise<fs.FileHandle> {
  const temporaryPath = `${lockPath}.${process.pid}.${randomUUID()}.tmp`;
  let candidate: fs.FileHandle | undefined;
  let published = false;
  let keepHandle = false;
  try {
    candidate = await fs.open(temporaryPath, 'wx', 0o600);
    await candidate.writeFile(record, 'utf8');
    await fs.link(temporaryPath, lockPath);
    published = true;
    // Keep the descriptor open through the critical section, as with the prior
    // direct-create path. The hard link makes the record visible before then.
    await fs.unlink(temporaryPath);
    keepHandle = true;
    return candidate;
  } catch (error) {
    if (published) await fs.unlink(lockPath);
    throw error;
  } finally {
    // The publish failed and this call is throwing that error; a failed close of
    // the temp descriptor adds nothing to report.
    if (!keepHandle) await candidate?.close().catch(() => undefined);
    await fs.unlink(temporaryPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

/**
 * Run `operation` holding `<file>.lock` (record `pid:ms`). A lock whose holder
 * process is gone is reclaimed at once: a `/workspace` switch kills the source
 * window mid-write, and its successor starts within a second, far inside the
 * old 60 s age rule. A live holder (or this process) keeps the 60 s rule; an
 * unreadable record gets the agent-mesh lock's grace.
 */
export async function withRemoteStateLock<T>(
  filePath: string,
  operation: () => Promise<T>,
  options: { isAlive?: (pid: number) => boolean; timeoutMs?: number; now?: () => number } = {},
): Promise<T> {
  const lockPath = `${filePath}.lock`;
  const now = options.now ?? Date.now;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const started = now();
  let handle: fs.FileHandle | undefined;
  let record = '';
  while (!handle) {
    try {
      record = `${process.pid}:${now()}\n`;
      handle = await tryPublishRemoteStateLock(lockPath, record);
    } catch (err) {
      // Nothing was published, so there is no descriptor of ours to leak, and the
      // loop is about to try again; the real error is classified two lines down.
      await handle?.close().catch(() => undefined);
      handle = undefined;
      if (!isLockContention((err as NodeJS.ErrnoException).code)) throw err;
      try {
        const [raw, stat] = await Promise.all([fs.readFile(lockPath, 'utf8'), fs.stat(lockPath)]);
        const match = /^(\d+):(\d+)\s*$/.exec(raw);
        const ageMs = now() - stat.mtimeMs;
        const pid = match ? Number(match[1]) : undefined;
        const alive =
          pid === process.pid || (pid !== undefined && (options.isAlive ?? isProcessAlive)(pid));
        const stale =
          pid === undefined ? ageMs >= UNREADABLE_LOCK_GRACE_MS : !alive || ageMs >= LOCK_STALE_MS;
        if (stale) reclaim(lockPath, raw);
      } catch (inspectError) {
        // A lock being deleted or renamed opens with EPERM/EBUSY on Windows,
        // not ENOENT; it is the same "going away" state, so poll again.
        const code = (inspectError as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && !isLockContention(code)) throw inspectError;
      }
      if (now() - started >= (options.timeoutMs ?? LOCK_TIMEOUT_MS)) {
        throw new Error(`Forge remote state lock timed out: ${lockPath}`);
      }
      await sleep(LOCK_WAIT_MS);
    }
  }
  try {
    return await operation();
  } finally {
    await handle.close();
    await releaseOwnLock(lockPath, record);
  }
}

/**
 * Release the lock only when it is still the record this call wrote. A holder
 * whose lock was reclaimed as stale — a live holder past the 60 s age rule, or
 * a clock jump that makes the age cross it — must not unlink the lock the
 * reclaimer then created, which is how two windows end up writing the state
 * document at once. The agent-mesh lock's `releaseLock` has the same rule.
 * A lock that cannot be read is left alone: it is either gone already or
 * mid-delete on Windows, and in both cases it is not this call's to remove.
 */
async function releaseOwnLock(lockPath: string, record: string): Promise<void> {
  let current: string | undefined;
  try {
    current = await fs.readFile(lockPath, 'utf8');
  } catch {
    return;
  }
  if (current !== record) return;
  await fs.unlink(lockPath).catch((error: unknown) => {
    // A contender or a reclaim already removed it: releasing is done either way.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    log.warn(`[remote] could not release the state lock ${lockPath}: ${describeError(error)}`);
  });
}

export async function writeRemoteStateFile(filePath: string, contents: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await writeFileAtomic(filePath, contents, { mode: 0o600 });
}

/** Removes aged atomic-write and reclaim artifacts belonging to this state file. */
export async function sweepRemoteStateTemps(filePath: string): Promise<void> {
  const directory = path.dirname(filePath);
  const base = path.basename(filePath).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const patterns = [
    new RegExp(`^\\.${base}\\.forge-[0-9a-f-]+\\.tmp$`, 'iu'),
    new RegExp(`^${base}\\.[0-9a-f-]+\\.tmp$`, 'iu'),
    new RegExp(`^${base}\\.lock\\.stale-[0-9a-f-]+$`, 'iu'),
  ];
  let removed = 0;
  const names = await fs.readdir(directory).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  for (const name of names) {
    if (!patterns.some((pattern) => pattern.test(name))) continue;
    const candidate = path.join(directory, name);
    const stat = await fs.stat(candidate).catch((error: unknown) => {
      // A temp a writer is finishing may vanish between listing and stat.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      log.warn(`[remote] could not stat orphaned state temp ${candidate}: ${describeError(error)}`);
      return undefined;
    });
    if (!stat || Date.now() - stat.mtimeMs <= ORPHAN_TEMP_TTL_MS) continue;
    await fs
      .unlink(candidate)
      .then(() => removed++)
      .catch((error: unknown) => {
        // Gone already, or Windows has it open: the next sweep tries again.
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || isLockContention(code)) return;
        log.warn(
          `[remote] could not remove orphaned state temp ${candidate}: ${describeError(error)}`,
        );
      });
  }
  if (removed) log.info(`[remote] removed ${removed} orphaned state temp file(s)`);
}

/**
 * First read of the state file: the file itself, else the migrated legacy
 * file, else an empty state. Creation runs under the lock and rereads first,
 * so two windows starting together agree on one document. Orphaned temps
 * from killed writers are swept before anything is read.
 */
export async function openRemoteState(
  filePath: string,
  legacyFilePath: string | undefined,
): Promise<RemoteStoreState> {
  await sweepRemoteStateTemps(filePath);
  const existing = await readRemoteState(filePath);
  if (existing) return existing;
  return withRemoteStateLock(filePath, async () => {
    const raced = await readRemoteState(filePath);
    if (raced) return raced;
    let state = structuredClone(EMPTY_REMOTE_STATE);
    if (legacyFilePath) {
      try {
        const value = parseJsonValue(await fs.readFile(legacyFilePath, 'utf8'));
        const checked = LegacyRemoteStateSchema.safeParse(dropRetiredChannelRows(value));
        if (!checked.success) {
          log.warn(
            `[remote] legacy state file ${legacyFilePath} did not parse: ${describeError(checked.error)}`,
          );
          throw checked.error;
        }
        state = migrateLegacyState(checked.data);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    await writeRemoteStateFile(filePath, JSON.stringify(state));
    return state;
  });
}

/** The parsed state file, or undefined when it does not exist yet. */
export async function readRemoteState(filePath: string): Promise<RemoteStoreState | undefined> {
  try {
    const value = parseJsonValue(await fs.readFile(filePath, 'utf8'));
    const checked = RemoteStateSchema.safeParse(dropRetiredChannelRows(value));
    if (!checked.success) {
      log.warn(`[remote] state file ${filePath} did not parse: ${describeError(checked.error)}`);
      throw checked.error;
    }
    return checked.data;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return undefined;
  }
}
