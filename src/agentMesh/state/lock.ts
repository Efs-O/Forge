import { randomUUID } from 'crypto';
import * as fs from 'fs';
import { z } from 'zod';
import type { HostId, HostLivenessDeps } from './hostIdentity';
import { isHostAlive } from './hostIdentity';

/**
 * The M1 interprocess lock, shared by every durable bus artifact that does a
 * read-modify-write (the exchanges log). Two extension hosts share
 * `~/.forge/agent-bus/`, so a whole-file rename must be serialized the same
 * way a log append is: hold a lock file whose
 * name is the host that holds it, and reclaim it only when that host is proven
 * dead (pid gone, or the pid was recycled — its start time no longer matches).
 * Age alone never makes a readable holder stale, so a slow-but-live holder is
 * waited on, never raced into a duplicate.
 */

/**
 * The holder record a lock file carries: who holds it and when that host
 * started, so a recycled pid is caught rather than waited on forever. A record
 * that parses but is not this shape is read as an unreadable lock — waited on
 * until the grace passes, then reclaimed — exactly like a torn one, because a
 * holder this window cannot identify is a holder it cannot prove alive.
 */
const LockRecordSchema = z.object({
  host_pid: z.number(),
  host_started_at: z.number(),
});

/** The record `tryPublish` writes, in the shape the schema above defines. */
type LockRecord = z.infer<typeof LockRecordSchema>;

/**
 * How long an unreadable lock must sit untouched before it counts as an orphan.
 * A lock is published whole (below), so a live acquirer never leaves one
 * unreadable; the grace only covers a build that still creates then writes.
 */
export const UNREADABLE_LOCK_GRACE_MS = 2_000;

const sleeper = new Int32Array(new SharedArrayBuffer(4));

/**
 * A short blocking pause while a live holder finishes. The callers are
 * synchronous, so this still blocks the thread, but it sleeps rather than
 * spinning a core for the whole wait (audit A5).
 */
function sleepSync(ms: number): void {
  Atomics.wait(sleeper, 0, 0, ms);
}

function unlinkQuiet(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (!isTransient(err)) throw err;
  }
}

/**
 * Publish the lock with its owner record already inside: write a private
 * temporary, then hard-link it into place. The link either fails (EEXIST) or
 * makes a complete record appear at once, so no crash can leave an empty lock
 * behind — creating the file and writing it separately could (audit A5).
 */
function tryPublish(lockPath: string, holder: HostId): boolean {
  const tmp = `${lockPath}.${holder.pid}.${randomUUID()}.tmp`;
  const record: LockRecord = { host_pid: holder.pid, host_started_at: holder.startedAt };
  fs.writeFileSync(tmp, JSON.stringify(record));
  try {
    fs.linkSync(tmp, lockPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST' || isTransient(err)) return false;
    throw err;
  } finally {
    unlinkQuiet(tmp);
  }
}

/**
 * Remove a lock judged stale from the bytes in `seen`. The lock is first
 * renamed aside, so of two recoverers only one gets it; if what was renamed
 * is no longer what was judged (a new holder published in between), it is
 * linked back rather than deleted.
 */
export function reclaim(lockPath: string, seen: string): void {
  const aside = `${lockPath}.stale-${randomUUID()}`;
  try {
    fs.renameSync(lockPath, aside);
  } catch (err) {
    if (isTransient(err)) return; // another recoverer won, or is mid-delete
    throw err;
  }
  try {
    // Gone already: what was moved was mid-delete (its holder released it
    // while another process had it open), so there is nothing to restore.
    const moved = readIfPresent(aside);
    if (moved !== undefined && moved !== seen) {
      try {
        fs.linkSync(aside, lockPath);
      } catch (err) {
        // A live publisher took the path while we were moving the record
        // aside, so the path is that holder's now and we leave it to it: the
        // alternative was throwing EEXIST out of a caller that has no catch,
        // failing the read-modify-write the lock was protecting. `tryPublish`
        // above already reads EEXIST this way; only this half of the recovery
        // was missing it.
        //
        // Accepted residual race, and it is not nothing: reaching here needs a
        // third process to take the empty path between the rename-aside and
        // this link-back. The `finally` then unlinks `aside`, so the holder
        // whose record we moved loses the lock without knowing it, while the
        // publisher holds it - two holders, not a spurious failure. Looping
        // back onto the live record is the right recovery for the caller that
        // came to reclaim; the loser's read-modify-write is the damage left
        // for later, and it needs three-way contention in a few milliseconds.
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
  } finally {
    unlinkQuiet(aside);
  }
}

/**
 * The lock's raw content and its age, or undefined if it is going away. On
 * Windows a file another process is deleting or renaming is "delete pending"
 * for a moment and opens with EPERM rather than ENOENT; that is the same
 * transient state, and the caller simply retries.
 */
function inspect(lockPath: string): { raw: string; ageMs: number } | undefined {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    return { raw, ageMs: Date.now() - fs.statSync(lockPath).mtimeMs };
  } catch (err) {
    if (isTransient(err)) return undefined;
    throw err;
  }
}

function isTransient(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return (
    code === 'ENOENT' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY'))
  );
}

function readIfPresent(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (isTransient(err)) return undefined;
    throw err;
  }
}

function parseHolder(raw: string): HostId | undefined {
  let candidate: unknown;
  try {
    candidate = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const parsed = LockRecordSchema.safeParse(candidate);
  return parsed.success
    ? { pid: parsed.data.host_pid, startedAt: parsed.data.host_started_at }
    : undefined;
}

/**
 * Acquire `lockPath` for `holder`, waiting up to `deadline` (epoch ms) for a
 * live holder to release. A dead holder's lock is reclaimed; a lock whose
 * holder is this host is reclaimed (never deadlock on ourselves); an
 * unreadable lock is reclaimed once it is older than the grace. Throws when a
 * live holder still holds it at the deadline.
 */
export function acquireLock(
  lockPath: string,
  holder: HostId,
  deps: HostLivenessDeps,
  deadline: number,
): void {
  const alive = deps.isHostAlive ?? ((h: HostId) => isHostAlive(h, deps));
  for (;;) {
    if (tryPublish(lockPath, holder)) return;
    const seen = inspect(lockPath);
    const holderId = seen && parseHolder(seen.raw);
    if (seen) {
      const orphan = holderId
        ? holderId.pid === holder.pid || !alive(holderId)
        : seen.ageMs >= UNREADABLE_LOCK_GRACE_MS;
      if (orphan) {
        reclaim(lockPath, seen.raw);
        continue;
      }
    }
    if (Date.now() >= deadline) {
      const who = holderId
        ? `live host pid ${holderId.pid}`
        : seen
          ? 'an unreadable record'
          : 'a lock that never finished going away';
      throw new Error(`lock ${lockPath} held by ${who}; giving up after deadline`);
    }
    // A lock mid-delete clears in moments; a live holder takes one write.
    sleepSync(seen ? 20 : 2);
  }
}

/** Release `lockPath` only if we still hold it (never unlink someone else's). */
export function releaseLock(lockPath: string, holder: HostId): void {
  try {
    const parsed = LockRecordSchema.safeParse(JSON.parse(fs.readFileSync(lockPath, 'utf8')));
    // A body this window cannot identify is not a record of this holder, so it
    // is left alone exactly as a torn one is.
    if (!parsed.success) return;
    const rec = parsed.data;
    if (rec.host_pid === holder.pid && rec.host_started_at === holder.startedAt) {
      unlinkQuiet(lockPath);
    }
  } catch {
    // Not ours or unreadable: leave it.
  }
}
