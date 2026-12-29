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
 * There are no timers: a refresh only starts when a read finds the snapshot
 * stale, so nothing is left running at dispose. `rescanSync` is for callers that
 * must see a file written a moment ago (see `ControlStatsBuilder.buildFresh`).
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
  /** Sync stat reader for the synchronous scan; injectable so a disappearing candidate can be tested. */
  statSync?: ((filePath: string) => fs.Stats) | undefined;
}

export class SessionFileSnapshot {
  private entries: SessionFileEntry[] | undefined;
  /** When the current entries' scan started. */
  private takenAt = 0;
  /** Sequence of the newest scan started; a scan only lands if it is newer than the entries. */
  private scanSeq = 0;
  private appliedSeq = 0;
  private refreshing: Promise<void> | undefined;

  constructor(private readonly options: SessionFileSnapshotOptions) {}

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

  private applySync(): void {
    const seq = ++this.scanSeq;
    const started = this.options.now();
    this.land(seq, started, this.scanSync());
  }

  private startRefresh(): void {
    if (this.refreshing) return;
    const seq = ++this.scanSeq;
    const started = this.options.now();
    this.refreshing = this.scanAsync()
      .then((entries) => this.land(seq, started, entries))
      .catch((error: unknown) => {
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
  }

  private scanSync(): SessionFileEntry[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.options.sessionsDir);
    } catch {
      return [];
    }
    const entries: SessionFileEntry[] = [];
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const filePath = path.join(this.options.sessionsDir, name);
      try {
        const stat = this.options.statSync?.(filePath) ?? fs.statSync(filePath);
        if (stat.isFile()) entries.push({ path: filePath, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch (err) {
        warnStat(filePath, err);
      }
    }
    return entries;
  }

  private async scanAsync(): Promise<SessionFileEntry[]> {
    let names: string[];
    try {
      names = await fs.promises.readdir(this.options.sessionsDir);
    } catch {
      return [];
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

  private async statAsync(filePath: string): Promise<SessionFileEntry | undefined> {
    try {
      const stat = await fs.promises.stat(filePath);
      return stat.isFile() ? { path: filePath, size: stat.size, mtimeMs: stat.mtimeMs } : undefined;
    } catch (err) {
      warnStat(filePath, err);
      return undefined;
    }
  }
}

/** A clock that went backwards counts as stale too, so the listing cannot freeze. */
function isStale(ageMs: number): boolean {
  return ageMs < 0 || ageMs >= SESSION_FILE_SNAPSHOT_MAX_AGE_MS;
}

function warnStat(filePath: string, err: unknown): void {
  // ENOENT means the candidate disappeared before it could be read; it is no longer counted.
  if (errorCode(err) !== 'ENOENT') {
    log.warn(`[controlStats] could not stat session log ${filePath}: ${describeError(err)}`);
  }
}
