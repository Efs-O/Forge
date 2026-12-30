import { spawnSync } from 'child_process';

/**
 * Drive letters Windows maps to a network share, so path checks can leave them
 * lexical. Real-pathing anything on a mapped drive whose host is off waits out a
 * full SMB connect timeout (about 21 s) on the extension host thread, and Git
 * Bash reads a cmd switch such as `/t` (`timeout /t 5`, `shutdown /s /t 0`) as
 * drive T:, so one switch was enough to stall a shell classification
 * (2026-12-03, a disconnected `T:` mapping). Skipping the real path gives up
 * nothing: a share's links resolve on the server, and its real path is a UNC
 * path that no local owner-only root can match.
 *
 * `net use` lists persistent and session mappings without touching the hosts,
 * and the list hardly changes while the process runs, so a read is cached for
 * a short TTL instead of running a subprocess per check (about 87 ms measured
 * on the extension host). The set lives in the `NetworkDriveCache` object its
 * caller owns and passes in — nothing mutable at module scope.
 *
 * When the cache reads: the first lookup reads, and then only a lookup made
 * after the TTL has run out reads again. A lookup for a letter that is not in
 * the current set returns false without reading, so a drive mapped after the
 * last read is real-pathed as before until the TTL expires. A failed read
 * (empty set) also lasts one TTL and is retried after it, not for the whole
 * process.
 *
 * The cache is stale for up to one TTL (60 s) in each direction:
 * - A drive unmapped after a read still counts as a network drive, so its
 *   paths skip the real-path check for up to 60 s. The previous cache had no
 *   expiry, so this window is narrower than before; it is not a new exposure.
 * - A drive mapped after a read is real-pathed (the slow, fully checked path)
 *   until the next read, so it costs time, never a check.
 */

/** How long a read stays current before the next check re-reads `net use`. */
const DEFAULT_TTL_MS = 60_000;

/** The upper-case letters of every mapped drive in `net use` output, whatever its
 *  status column says (OK, Disconnected, Unavailable, or blank). */
export function parseNetUseDrives(output: string): Set<string> {
  const letters = new Set<string>();
  for (const line of output.split(/\r?\n/u)) {
    const match = /(?:^|\s)([A-Za-z]):\s+\\\\/u.exec(line);
    if (match?.[1]) letters.add(match[1].toUpperCase());
  }
  return letters;
}

function readNetworkDrives(): ReadonlySet<string> {
  const result = spawnSync('net', ['use'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5_000,
  });
  // A failed `net use` leaves the set empty, so every drive is real-pathed exactly
  // as before this module existed: slower on a dead share, never less checked.
  return result.status === 0 ? parseNetUseDrives(result.stdout) : new Set();
}

export interface NetworkDriveCacheOptions {
  /** How long a read stays current before the next check re-reads. */
  ttlMs?: number;
  /** The TTL clock; injectable so a test can expire a cache without waiting. */
  now?: () => number;
  /** The synchronous drive reader; injectable so a test never spawns `net use`. */
  readDrives?: () => ReadonlySet<string>;
}

/** One owner's mapped-drive set, re-read at most once per TTL. */
export class NetworkDriveCache {
  private drives: ReadonlySet<string> | undefined;
  /** When the current set was read; negative infinity so a miss always reads. */
  private readAtMs = Number.NEGATIVE_INFINITY;

  constructor(private readonly options: NetworkDriveCacheOptions = {}) {}

  /** Whether `letter` is mapped, reading `net use` on a miss or an expiry. */
  has(letter: string): boolean {
    const now = this.options.now?.() ?? Date.now();
    const ttlMs = this.options.ttlMs ?? DEFAULT_TTL_MS;
    if (this.drives === undefined || now - this.readAtMs >= ttlMs) {
      this.drives = (this.options.readDrives ?? readNetworkDrives)();
      this.readAtMs = now;
    }
    return this.drives.has(letter);
  }
}

/** True when `target` is a Windows drive path (`T:\…` or `T:/…`) on a mapped network drive. */
export function isOnWindowsNetworkDrive(target: string, cache: NetworkDriveCache): boolean {
  if (process.platform !== 'win32') return false;
  const drive = /^([A-Za-z]):/u.exec(target)?.[1];
  if (!drive) return false;
  return cache.has(drive.toUpperCase());
}
