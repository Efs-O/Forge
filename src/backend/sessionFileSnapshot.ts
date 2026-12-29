/**
 * An in-memory listing of one sessions folder: each `.jsonl` file's path, size
 * and mtime. `controlStats` reads it on every `/stats` build, and statting every
 * log synchronously there cost about 190 ms of extension-host time per profile.
 *
 * `files()` is synchronous and answers at once from the snapshot. A snapshot
 * older than the max age starts one background refresh (`fs.promises`, in small
 * concurrent batches) and the caller gets the current snapshot meanwhile; at
 * most one refresh is in flight. The first read with no snapshot scans
 * synchronously, so the first answer is never empty.
 *
 * A session-log writer calls `noteSessionLogAppended` after each append, which
 * re-stats that one file in place, so a `/stats` build right after a write sees
 * it without waiting for the refresh. `revision` changes on every such change, so
 * a reader that caches its result can drop the cache at once.
 *
 * Failures: a folder that cannot be read keeps the previous listing (an error is
 * not an empty folder); a file that cannot be stat'ed keeps its previous entry.
 * Only ENOENT means "gone". Each failure is logged with its path.
 *
 * There are no timers: a refresh only starts when a read finds the snapshot
 * stale, so nothing is left running at dispose. `rescanSync` is for callers that
 * must see every file at once (see `ControlStatsBuilder.buildFresh`).
 */

import * as fs from 'fs';
import * as path from 'path';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import { errorCode } from '../util/errorCode';

const log = getLogger();

/** A snapshot older than this starts a background refresh on the next read. */
export const SESSION_FILE_SNAPSHOT_MAX_AGE_MS = 3_000;
/** Stats in flight per refresh batch: enough to overlap I/O, few enough not to flood the pool. */
const STAT_BATCH_SIZE = 16;

export interface SessionFileEntry {
  path: string;
  size: number;
  mtimeMs: number;
}

export interface SessionFileSnapshotOptions {
  sessionsDir: string;
  now: () => number;
  /** Sync stat reader; injectable so a disappearing or unreadable candidate can be tested. */
  statSync?: ((filePath: string) => fs.Stats) | undefined;
}

/** Every live listing, so a writer can reach the one that covers its folder. Weak: a dropped listing is not kept alive here. */
const liveListings = new Set<WeakRef<SessionFileSnapshot>>();

export class SessionFileSnapshot {
  private entries: SessionFileEntry[] | undefined;
  /** When the current entries' scan started. */
  private takenAt = 0;
  /** Sequence of the newest scan started; a scan only lands if it is newer than the entries. */
  private scanSeq = 0;
  private appliedSeq = 0;
  private refreshing: Promise<void> | undefined;
  private revisionCount = 0;

  constructor(private readonly options: SessionFileSnapshotOptions) {
    liveListings.add(new WeakRef(this));
  }

  /** Bumped on every change to the listing, so a reader that caches a result can tell it is stale. */
  get revision(): number {
    return this.revisionCount;
  }

  /** The listing now. Cold → a synchronous scan; stale → one background refresh, and the old listing. */
  files(): readonly SessionFileEntry[] {
    if (this.entries === undefined) {
      this.applySync();
    } else if (isStale(this.options.now() - this.takenAt)) {
      this.startRefresh();
    }
    return this.entries ?? [];
  }

  /** A fresh synchronous scan that replaces the snapshot at once. */
  rescanSync(): readonly SessionFileEntry[] {
    this.applySync();
    return this.entries ?? [];
  }

  /** `filePath` was appended to: re-stat that one entry now. No-op before the first scan or for another folder. */
  noteAppended(filePath: string): void {
    if (this.entries === undefined) return;
    if (path.resolve(path.dirname(filePath)) !== path.resolve(this.options.sessionsDir)) return;
    let fresh = this.previousEntry(filePath);
    try {
      const stat = this.statSyncOne(filePath);
      fresh = stat.isFile()
        ? { path: filePath, size: stat.size, mtimeMs: stat.mtimeMs }
        : undefined;
    } catch (err) {
      if (errorCode(err) === 'ENOENT') fresh = undefined;
      else warnStat(filePath, err);
    }
    this.entries = [
      ...this.entries.filter((entry) => entry.path !== filePath),
      ...(fresh ? [fresh] : []),
    ];
    this.revisionCount++;
  }

  private previousEntry(filePath: string): SessionFileEntry | undefined {
    return this.entries?.find((entry) => entry.path === filePath);
  }

  private applySync(): void {
    const seq = ++this.scanSeq;
    const started = this.options.now();
    const entries = this.scanSync();
    if (entries) this.land(seq, started, entries);
  }

  private startRefresh(): void {
    if (this.refreshing) return;
    const seq = ++this.scanSeq;
    const started = this.options.now();
    this.refreshing = this.scanAsync()
      .then((entries) => this.land(seq, started, entries))
      .catch((error: unknown) => {
        // The previous listing stays: a failed scan is not an empty folder.
        log.error(`[controlStats] session listing refresh failed: ${describeError(error)}`);
      })
      .finally(() => {
        this.refreshing = undefined;
      });
  }

  /** Install `entries` only if no newer scan has already landed. */
  private land(seq: number, started: number, entries: SessionFileEntry[]): void {
    if (seq < this.appliedSeq) return;
    this.appliedSeq = seq;
    this.entries = entries;
    this.takenAt = started;
    this.revisionCount++;
  }

  /** undefined = the folder could not be read (logged): the caller keeps the previous listing. */
  private scanSync(): SessionFileEntry[] | undefined {
    let names: string[];
    try {
      names = fs.readdirSync(this.options.sessionsDir);
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return [];
      warnListing(this.options.sessionsDir, err);
      return undefined;
    }
    const entries: SessionFileEntry[] = [];
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const filePath = path.join(this.options.sessionsDir, name);
      try {
        const stat = this.statSyncOne(filePath);
        if (stat.isFile()) entries.push({ path: filePath, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch (err) {
        if (errorCode(err) === 'ENOENT') continue;
        warnStat(filePath, err);
        const kept = this.previousEntry(filePath);
        if (kept) entries.push(kept);
      }
    }
    return entries;
  }

  private async scanAsync(): Promise<SessionFileEntry[]> {
    let names: string[];
    try {
      names = await fs.promises.readdir(this.options.sessionsDir);
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return [];
      throw new Error(`read ${this.options.sessionsDir}: ${describeError(err)}`);
    }
    const logs = names.filter((name) => name.endsWith('.jsonl'));
    const entries: SessionFileEntry[] = [];
    for (let i = 0; i < logs.length; i += STAT_BATCH_SIZE) {
      const batch = logs.slice(i, i + STAT_BATCH_SIZE);
      const found = await Promise.all(
        batch.map((name) => this.statAsync(path.join(this.options.sessionsDir, name))),
      );
      for (const entry of found) if (entry) entries.push(entry);
    }
    return entries;
  }

  /** A candidate that vanished is no longer counted; another failure keeps its previous entry. */
  private async statAsync(filePath: string): Promise<SessionFileEntry | undefined> {
    try {
      const stat = await fs.promises.stat(filePath);
      return stat.isFile() ? { path: filePath, size: stat.size, mtimeMs: stat.mtimeMs } : undefined;
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return undefined;
      warnStat(filePath, err);
      return this.previousEntry(filePath);
    }
  }

  private statSyncOne(filePath: string): fs.Stats {
    return this.options.statSync?.(filePath) ?? fs.statSync(filePath);
  }
}

/** Tell every live listing of this folder that `filePath` was appended to. Called by the session-log writer. */
export function noteSessionLogAppended(filePath: string): void {
  for (const ref of liveListings) {
    const listing = ref.deref();
    if (listing === undefined) liveListings.delete(ref);
    else listing.noteAppended(filePath);
  }
}

/** A clock that went backwards counts as stale too, so the listing cannot freeze. */
function isStale(ageMs: number): boolean {
  return ageMs < 0 || ageMs >= SESSION_FILE_SNAPSHOT_MAX_AGE_MS;
}

function warnStat(filePath: string, err: unknown): void {
  log.warn(`[controlStats] could not stat session log ${filePath}: ${describeError(err)}`);
}

function warnListing(dir: string, err: unknown): void {
  log.warn(`[controlStats] could not read session folder ${dir}: ${describeError(err)}`);
}
