/**
 * An in-memory listing of one sessions folder: each `.jsonl` file's path, size,
 * mtime and local day. `controlStats` reads it on every `/stats` build, and
 * statting every log synchronously there cost about 190 ms of extension-host
 * time per profile.
 *
 * `files()` is synchronous and answers at once from the snapshot. A snapshot
 * older than the max age starts one background refresh (`fs.promises`, in small
 * concurrent batches) and the caller gets the current snapshot meanwhile; at
 * most one refresh is in flight. The first read with no snapshot scans
 * synchronously, so the first answer is never empty.
 *
 * A session-log writer in this process calls `noteSessionLogAppended` after each
 * append. That re-stats the one file at once, so a `/stats` build right after a
 * write sees it without waiting for the refresh. `revision` changes on every
 * such change, so a reader that caches its result can drop the cache at once.
 * Appends noted while a refresh is in flight win over that refresh's result.
 *
 * Writers in other processes (another Forge window) are not announced: their
 * rows reach the listing on the next refresh, so the refresh stats every file.
 * It runs off the host thread, and the day of an entry is computed only when its
 * mtime or size changes.
 *
 * Failures: a folder that cannot be read keeps the previous listing (a cold read
 * stores an empty one), is retried once per max age, and is logged once per
 * distinct error, plus once on recovery. A file that cannot be stat'ed keeps its
 * previous entry. Only ENOENT means "gone".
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
  /** The local day of `mtimeMs`, computed once when the entry was made. */
  day: string;
}

export interface SessionFileSnapshotOptions {
  sessionsDir: string;
  now: () => number;
  /** The local day of a timestamp (the same function the reader compares days with). */
  dayOf: (mtimeMs: number) => string;
  /** Sync stat reader; injectable so a disappearing or unreadable candidate can be tested. */
  statSync?: ((filePath: string) => fs.Stats) | undefined;
}

/** An append the writer announced: the file's entry after it (undefined = gone), and when. */
interface NotedAppend {
  entry: SessionFileEntry | undefined;
  at: number;
}

/** Every live listing, so a writer can reach the one that covers its folder. Weak: a dropped listing is not kept alive here. */
const liveListings = new Set<WeakRef<SessionFileSnapshot>>();

export class SessionFileSnapshot {
  private entries: SessionFileEntry[] | undefined;
  /** When the current entries' scan started (or when the last failed read was tried). */
  private takenAt = 0;
  /** Sequence of the newest scan started; a scan only lands if it is newer than the entries. */
  private scanSeq = 0;
  private appliedSeq = 0;
  private refreshing: Promise<void> | undefined;
  private revisionCount = 0;
  /** Appends the writer announced, keyed by resolved path. Kept until a scan that started after them lands. */
  private readonly noted = new Map<string, NotedAppend>();
  /** The error text of the folder read that is failing; undefined while the folder reads. */
  private folderFailure: string | undefined;

  /** The sessions folder, resolved once: every entry path is built under it, so paths compare raw. */
  private readonly root: string;

  constructor(private readonly options: SessionFileSnapshotOptions) {
    this.root = path.resolve(options.sessionsDir);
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

  /** A fresh synchronous scan that replaces the snapshot at once. A folder that is failing is not re-read before its max age. */
  rescanSync(): readonly SessionFileEntry[] {
    if (
      this.entries !== undefined &&
      this.folderFailure !== undefined &&
      !isStale(this.options.now() - this.takenAt)
    ) {
      return this.entries;
    }
    this.applySync();
    return this.entries ?? [];
  }

  /** `filePath` was appended to: re-stat that one entry now. No-op before the first scan or for another folder. */
  noteAppended(filePath: string): void {
    if (this.entries === undefined) return;
    const target = path.resolve(filePath);
    if (path.dirname(target) !== this.root) return;
    // One pass: finds the file's previous entry and keeps the rest.
    const kept: SessionFileEntry[] = [];
    let previous: SessionFileEntry | undefined;
    for (const existing of this.entries) {
      if (existing.path === target) previous = existing;
      else kept.push(existing);
    }
    const entry = this.statOne(target, previous);
    this.noted.set(target, { entry, at: this.options.now() });
    this.entries = entry ? [...kept, entry] : kept;
    this.revisionCount++;
  }

  private applySync(): void {
    const seq = ++this.scanSeq;
    const started = this.options.now();
    try {
      this.land(seq, started, this.scanSync());
    } catch (error) {
      this.folderFailed(seq, started, error);
    }
  }

  private startRefresh(): void {
    if (this.refreshing) return;
    const seq = ++this.scanSeq;
    const started = this.options.now();
    this.refreshing = this.scanAsync()
      .then(
        (entries) => this.land(seq, started, entries),
        (error: unknown) => this.folderFailed(seq, started, error),
      )
      .finally(() => {
        this.refreshing = undefined;
      });
  }

  /**
   * Install a scan. An append noted at or after the scan started is newer than
   * the scan's read of the folder, so it replaces what the scan says about that
   * file. Appends noted before the scan started are in the scan already.
   */
  private land(seq: number, started: number, scanned: SessionFileEntry[]): void {
    if (seq < this.appliedSeq) return;
    this.appliedSeq = seq;
    const newer = new Map<string, SessionFileEntry | undefined>();
    for (const [target, note] of this.noted) {
      if (note.at >= started) newer.set(target, note.entry);
      else this.noted.delete(target);
    }
    const merged = newer.size === 0 ? scanned : scanned.filter((entry) => !newer.has(entry.path));
    for (const entry of newer.values()) if (entry) merged.push(entry);
    this.entries = merged;
    this.takenAt = started;
    this.revisionCount++;
    if (this.folderFailure !== undefined) {
      log.info(`[controlStats] session folder readable again: ${this.options.sessionsDir}`);
      this.folderFailure = undefined;
    }
  }

  /**
   * A folder read that failed keeps the previous listing (a cold read stores an
   * empty one, so the synchronous scan is not repeated), backs off one max age,
   * and logs only when the error text changes.
   */
  private folderFailed(seq: number, started: number, error: unknown): void {
    if (seq < this.appliedSeq) return;
    this.appliedSeq = seq;
    const text = describeError(error);
    if (text !== this.folderFailure) {
      this.folderFailure = text;
      log.warn(`[controlStats] could not read session folder ${this.options.sessionsDir}: ${text}`);
    }
    this.entries ??= [];
    this.takenAt = started;
  }

  /** Throws on a folder read error other than a missing folder; the caller decides what that means. */
  private scanSync(): SessionFileEntry[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.options.sessionsDir);
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return [];
      throw err;
    }
    const previous = this.previousByPath();
    const entries: SessionFileEntry[] = [];
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const filePath = path.join(this.root, name);
      try {
        const stat = this.statSyncOne(filePath);
        if (stat.isFile()) {
          entries.push(toEntry(filePath, stat, previous.get(filePath), this.options.dayOf));
        }
      } catch (err) {
        if (errorCode(err) === 'ENOENT') continue;
        warnStat(filePath, err);
        const kept = previous.get(filePath);
        if (kept) entries.push(kept);
      }
    }
    return entries;
  }

  /** Throws on a folder read error other than a missing folder. */
  private async scanAsync(): Promise<SessionFileEntry[]> {
    let names: string[];
    try {
      names = await fs.promises.readdir(this.options.sessionsDir);
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return [];
      throw err;
    }
    const previous = this.previousByPath();
    const logs = names.filter((name) => name.endsWith('.jsonl'));
    const entries: SessionFileEntry[] = [];
    for (let i = 0; i < logs.length; i += STAT_BATCH_SIZE) {
      const batch = logs.slice(i, i + STAT_BATCH_SIZE);
      const found = await Promise.all(
        batch.map((name) => this.statAsync(path.join(this.root, name), previous)),
      );
      for (const entry of found) if (entry) entries.push(entry);
    }
    return entries;
  }

  /** A candidate that vanished is no longer counted; another failure keeps its previous entry. */
  private async statAsync(
    filePath: string,
    previous: Map<string, SessionFileEntry>,
  ): Promise<SessionFileEntry | undefined> {
    try {
      const stat = await fs.promises.stat(filePath);
      return stat.isFile()
        ? toEntry(filePath, stat, previous.get(filePath), this.options.dayOf)
        : undefined;
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return undefined;
      warnStat(filePath, err);
      return previous.get(filePath);
    }
  }

  /** One file's entry now, for a noted append. A failure other than a missing file keeps the previous entry. */
  private statOne(
    filePath: string,
    previous: SessionFileEntry | undefined,
  ): SessionFileEntry | undefined {
    try {
      const stat = this.statSyncOne(filePath);
      return stat.isFile() ? toEntry(filePath, stat, previous, this.options.dayOf) : undefined;
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return undefined;
      warnStat(filePath, err);
      return previous;
    }
  }

  private previousByPath(): Map<string, SessionFileEntry> {
    return new Map(
      (this.entries ?? []).map((entry): [string, SessionFileEntry] => [entry.path, entry]),
    );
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

/** An entry for a stat result. The previous entry is kept when size and mtime are unchanged, so its day is not recomputed. */
function toEntry(
  filePath: string,
  stat: { size: number; mtimeMs: number },
  previous: SessionFileEntry | undefined,
  dayOf: (mtimeMs: number) => string,
): SessionFileEntry {
  if (previous && previous.size === stat.size && previous.mtimeMs === stat.mtimeMs) return previous;
  return { path: filePath, size: stat.size, mtimeMs: stat.mtimeMs, day: dayOf(stat.mtimeMs) };
}

/** A clock that went backwards counts as stale too, so the listing cannot freeze. */
function isStale(ageMs: number): boolean {
  return ageMs < 0 || ageMs >= SESSION_FILE_SNAPSHOT_MAX_AGE_MS;
}

function warnStat(filePath: string, err: unknown): void {
  log.warn(`[controlStats] could not stat session log ${filePath}: ${describeError(err)}`);
}
