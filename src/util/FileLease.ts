import * as fs from 'fs/promises';
import { readFileSync, renameSync } from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { parseJsonValue } from './jsonInput';
import { getLogger } from './logger';
import { describeError, errorMessage } from './describeError';
import { errorCode } from './errorCode';
import { ownProcessStartMsEstimate } from './processLiveness';
import { removeOrphanHeartbeatTemps } from './leaseHeartbeatTemps';

/** Cooperative cross-process lease using an exclusive-create file and
 * heartbeat. Reclaim stale owners; callers that ignore the lease are not
 * controlled by it.
 */

const log = getLogger();

const LeaseSchema = z.object({
  version: z.literal(1),
  key: z.string(),
  token: z.string().uuid(),
  pid: z.number().int().positive(),
  processStartedAt: z.number().int().nonnegative(),
  instanceId: z.string(),
  workspaceId: z.string(),
  heartbeatAt: z.number().int().nonnegative(),
});
type LeaseRecord = z.infer<typeof LeaseSchema>;

export class FileLeaseError extends Error {}

/** Somebody else holds the lease right now. Two windows are a normal setup, so
 *  the caller that reports this to the owner says which window is serving
 *  rather than raising a failure; every other lease problem (a stale record
 *  that could not be reclaimed, a reload reservation) stays a plain
 *  `FileLeaseError`, which is what this is, so no `instanceof` check changes. */
export class FileLeaseHeldError extends FileLeaseError {}

/** The life of a lease sign: a record that has not written itself for this long
 *  is nobody's any more, and any window may reclaim it. `acquire` and `isHeld`
 *  read the same number, so a window that peeks before it tries is never looking
 *  at a different horizon than the attempt it is skipping. */
const DEFAULT_STALE_AFTER_MS = 20_000;
const DEFAULT_HEARTBEAT_MS = 5_000;

/**
 * Consecutive heartbeat failures before the lease is surrendered. A transient
 * EPERM/EBUSY/ENOENT from a busy directory or an antivirus scan must not cost a
 * window the lease it still holds; one failure is counted and the next heartbeat
 * tries again, and a success resets the count. A record showing another holder
 * is a different matter: that loses at once, without waiting.
 */
const HEARTBEAT_FAILURE_LIMIT = 3;

export class FileLease {
  private timer: ReturnType<typeof setInterval> | undefined;
  private heartbeatTask: Promise<void> | undefined;
  private lost = false;
  private consecutiveFailures = 0;

  private constructor(
    private readonly filePath: string,
    private readonly record: LeaseRecord,
    private readonly heartbeatMs: number,
    private readonly onLost: (message: string) => void,
  ) {}

  static async acquire(options: {
    directory: string;
    key: string;
    workspaceId: string;
    instanceId: string;
    heartbeatMs?: number;
    staleAfterMs?: number;
    onLost: (message: string) => void;
  }): Promise<FileLease> {
    const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    await fs.mkdir(options.directory, { recursive: true });
    const filePath = FileLease.leaseFilePath(options.directory, options.key);
    const record: LeaseRecord = {
      version: 1,
      key: options.key,
      token: randomUUID(),
      pid: process.pid,
      processStartedAt: ownProcessStartMsEstimate(),
      instanceId: options.instanceId,
      workspaceId: options.workspaceId,
      heartbeatAt: Date.now(),
    };

    try {
      await FileLease.createExclusive(filePath, record);
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') throw err;
      // An unreadable lease is either another window's create caught between
      // `wx` and its write, or garbage from a crash mid-write. Its mtime tells
      // them apart: fresh, it is live (reclaiming it would let both windows
      // hold the lease, U19-04); once stale, it is reclaimed like any other.
      const existing = await FileLease.readOrUndefined(filePath);
      if (Date.now() - (await FileLease.lastSignMs(filePath, existing)) <= staleAfterMs) {
        throw new FileLeaseHeldError(
          `Forge lease "${options.key}" is already owned by another window.`,
        );
      }
      const stalePath = `${filePath}.stale-${record.token}`;
      try {
        await fs.rename(filePath, stalePath);
        const moved = await FileLease.readOrUndefined(stalePath);
        if ((existing && moved?.token !== existing.token) || (!existing && moved !== undefined)) {
          await fs.rename(stalePath, filePath);
          throw new FileLeaseHeldError(
            `Forge lease "${options.key}" is already owned by another window.`,
          );
        }
        await FileLease.createExclusive(filePath, record);
        await fs.unlink(stalePath).catch((error: unknown) => {
          // Our own copy of the reclaimed lease: gone already means somebody else
          // swept it, which is the outcome we wanted anyway.
          if (errorCode(error) === 'ENOENT') return;
          log.warn(`[lease] could not remove stale lease ${stalePath}: ${describeError(error)}`);
        });
      } catch (recoveryError) {
        if (recoveryError instanceof FileLeaseError) throw recoveryError;
        throw new FileLeaseError(
          `Forge could not safely recover a stale lease: ${errorMessage(recoveryError)}`,
        );
      }
    }
    await removeOrphanHeartbeatTemps(filePath, staleAfterMs);
    const lease = new FileLease(filePath, record, heartbeatMs, options.onLost);
    lease.startHeartbeat();
    return lease;
  }

  /** True while some process is still signing this key's lease. Read-only: no
   *  directory is created, nothing is renamed and nothing is written, so a window
   *  that is only asking costs one read, and a missing file or a missing
   *  directory is `false`.
   *
   *  It is a gate, not a mutex: `false` means nobody proved alive just now, not
   *  that the lease is yours — two windows may both see `false`, and only
   *  `acquire`'s exclusive create decides who serves. It exists for the caller
   *  that would write shared state on the way to finding the lease out: a remote
   *  window that is not serving asks every five seconds forever, and
   *  `RemoteTransportManager.startTransport` reconciles dead claims in
   *  `remote-state-v2.json` **before** it tries the lease, so an attempt that was
   *  always going to be refused rewrites that file every tick and resets the
   *  modified time every other window's poll is gated on.
   *
   *  Same file name and the same freshness rule as `acquire`, because both call
   *  the same two helpers — a peek that disagreed with the attempt would be worse
   *  than no peek at all.
   */
  static async isHeld(options: {
    directory: string;
    key: string;
    staleAfterMs?: number;
  }): Promise<boolean> {
    const filePath = FileLease.leaseFilePath(options.directory, options.key);
    const existing = await FileLease.readOrUndefined(filePath);
    const lastSign = await FileLease.lastSignMs(filePath, existing);
    return Date.now() - lastSign <= (options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS);
  }

  isLost(): boolean {
    return this.lost;
  }

  /** Stable epoch used to fence durable work claimed by this transport. */
  claimIdentity(): { token: string; pid: number; startedAt: number } {
    return {
      token: this.record.token,
      pid: this.record.pid,
      startedAt: this.record.processStartedAt,
    };
  }

  /** Read the current epoch for crash recovery; an unreadable lease proves no owner. */
  static currentClaimIdentity(
    directory: string,
    key: string,
  ): { token: string; pid: number; startedAt: number } | 'unreadable' | undefined {
    const filePath = FileLease.leaseFilePath(directory, key);
    try {
      const checked = LeaseSchema.safeParse(parseJsonValue(readFileSync(filePath, 'utf8')));
      if (!checked.success) {
        log.warn(`[lease] lease file ${filePath} did not parse: ${describeError(checked.error)}`);
        return 'unreadable';
      }
      return {
        token: checked.data.token,
        pid: checked.data.pid,
        startedAt: checked.data.processStartedAt,
      };
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return undefined;
      log.warn(`[lease] could not read the lease file ${filePath}: ${describeError(err)}`);
      return 'unreadable';
    }
  }

  async verify(): Promise<boolean> {
    try {
      const current = await FileLease.read(this.filePath);
      return current.token === this.record.token;
    } catch {
      return false;
    }
  }

  async release(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    // Released is not held: isLost() callers read it as "this window no longer
    // holds the lease" (remoteFileDelivery.ts). It is set without calling onLost,
    // because giving the lease up is not a loss to report.
    this.lost = true;
    await this.heartbeatTask;
    if (!(await this.verify())) return;
    await fs.unlink(this.filePath).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
  }

  private startHeartbeat(): void {
    this.timer = setInterval(() => this.scheduleHeartbeat(), this.heartbeatMs);
  }

  private scheduleHeartbeat(): void {
    if (this.heartbeatTask || this.lost) return;
    const task = this.heartbeat();
    const tracked = task.finally(() => {
      if (this.heartbeatTask === tracked) this.heartbeatTask = undefined;
    });
    this.heartbeatTask = tracked;
  }

  private async heartbeat(): Promise<void> {
    let temporary: string | undefined;
    try {
      if (!(await this.stillHoldsOrRecreates())) return;
      this.record.heartbeatAt = Date.now();
      temporary = `${this.filePath}.${this.record.token}.heartbeat-${Date.now()}.tmp`;
      const handle = await fs.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(this.record), 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      // Replacement is atomic within the lease directory, so readers see either
      // complete JSON record rather than a mixed old/new buffer.
      // Node's async Windows rename can return EPERM when a concurrent reader
      // briefly still has the destination open. The synchronous call maps to
      // the same atomic replacement but avoids that transient sharing race;
      // the critical section is only the directory-entry swap.
      for (let attempt = 0; ; attempt += 1) {
        try {
          renameSync(temporary, this.filePath);
          break;
        } catch (err) {
          const code = errorCode(err);
          if (code !== 'EPERM' && code !== 'EBUSY') throw err;
          if (attempt >= 5) throw err;
          await new Promise<void>((resolve) => setTimeout(resolve, 5));
        }
      }
      temporary = undefined;
      const after = await FileLease.read(this.filePath);
      if (after.token !== this.record.token) {
        this.lose('Forge lease was lost; this window has stopped holding it.');
        return;
      }
      this.consecutiveFailures = 0;
    } catch (err) {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures < HEARTBEAT_FAILURE_LIMIT) {
        // One transient failure is not a verdict: the next heartbeat tries
        // again, and a success resets the count. A foreign record is caught
        // above and loses at once instead.
        log.warn(
          `[lease] ${this.record.key}: heartbeat failure ${String(this.consecutiveFailures)} of ${String(HEARTBEAT_FAILURE_LIMIT)}: ${errorMessage(err)}`,
        );
        return;
      }
      this.lose(`Forge lease heartbeat failed: ${errorMessage(err)}`);
    } finally {
      if (temporary)
        await fs.unlink(temporary).catch((error: unknown) => {
          // The rename already landed or the heartbeat already failed and reported
          // it; a temp left behind cannot change who holds the lease.
          if (errorCode(error) === 'ENOENT') return;
          log.warn(`[lease] could not remove heartbeat temp ${temporary}: ${describeError(error)}`);
        });
    }
  }

  /** False once another window's record holds the file (`lose` has said so). A
   *  missing file is re-created with this lease's own record: deleting it did not
   *  hand the lease to anybody, so this window keeps holding it. */
  private async stillHoldsOrRecreates(): Promise<boolean> {
    let current: LeaseRecord;
    try {
      current = await FileLease.read(this.filePath);
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') throw err;
      return this.recreateMissingFile();
    }
    if (current.token !== this.record.token) {
      this.lose('Forge lease was lost; this window has stopped holding it.');
      return false;
    }
    return true;
  }

  private async recreateMissingFile(): Promise<boolean> {
    this.record.heartbeatAt = Date.now();
    try {
      // The whole lease directory can be gone too; the exclusive create would then
      // fail with ENOENT and read as a lost lease.
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await FileLease.createExclusive(this.filePath, this.record);
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') throw err;
      // Another window created the file while this one was missing: it holds the lease now.
      this.lose('Forge lease was lost; this window has stopped holding it.');
      return false;
    }
    log.warn(`[lease] ${this.record.key} lease file was missing; re-created it`);
    return true;
  }

  private lose(message: string): void {
    if (this.lost) return;
    this.lost = true;
    log.warn(`[lease] ${this.record.key}: ${message}`);
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.onLost(message);
  }

  /** The lease file for a key, spelled one way by every reader and writer:
   *  characters a filesystem cannot take in a name are replaced, so a key with a
   *  colon in it still has exactly one file. */
  private static leaseFilePath(directory: string, key: string): string {
    const safeKey = key.replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.join(directory, `${safeKey}.lease.json`);
  }

  /** When this lease last proved alive: its own heartbeat; or, when the record
   *  cannot be read — another window's create caught between `wx` and its write,
   *  or garbage from a crash mid-write — the file's modified time; or 0 when
   *  there is no file to look at. U19-04: counting an unreadable lease as dead
   *  would let a second window reclaim one a live window is still holding, and
   *  then both would serve the same chat.
   */
  private static async lastSignMs(
    filePath: string,
    existing: LeaseRecord | undefined,
  ): Promise<number> {
    return (
      existing?.heartbeatAt ??
      (await fs.stat(filePath).then(
        (stat) => stat.mtimeMs,
        () => 0,
      ))
    );
  }

  private static async createExclusive(filePath: string, record: LeaseRecord): Promise<void> {
    const handle = await fs.open(filePath, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(record), 'utf8');
    } finally {
      await handle.close();
    }
  }

  private static async read(filePath: string): Promise<LeaseRecord> {
    const checked = LeaseSchema.safeParse(parseJsonValue(await fs.readFile(filePath, 'utf8')));
    if (!checked.success) throw checked.error;
    return checked.data;
  }

  /** The lease record, or undefined when there is nothing readable to look at.
   *  Absent is nobody's lease and stays quiet; a corrupt or unreadable record is
   *  logged before the same fallback, because an owner we cannot see is exactly
   *  the case that must not pass unnoticed. */
  private static async readOrUndefined(filePath: string): Promise<LeaseRecord | undefined> {
    try {
      return await FileLease.read(filePath);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return undefined;
      log.warn(`[lease] could not read the lease file ${filePath}: ${describeError(error)}`);
      return undefined;
    }
  }
}
