import { execFile, execFileSync } from 'child_process';
import * as fs from 'fs';
import { promisify } from 'util';
import { isProcessAlive, ownProcessStartMsEstimate } from '../../util/processLiveness';

const execFileAsync = promisify(execFile);

/** Identify a host by pid and OS process start time to detect pid reuse across windows.
 * A durable record is stale only when the process is proven dead; age alone never expires it.
 */

export interface HostId {
  pid: number;
  /** OS process start time, epoch ms. The PID-reuse guard. */
  startedAt: number;
}

/**
 * How close two OS start-time readings of the SAME live process may be and
 * still count as that process. Windows reports start times with ~15 ms jitter
 * between reads; a recycled pid is a brand-new process whose start time is
 * seconds to hours later, so a few seconds of tolerance separates the two
 * cleanly without ever mistaking a live process for a dead one.
 */
export const START_TIME_TOLERANCE_MS = 2_000;

/** Injectable for tests; production reads the OS. */
export interface HostLivenessDeps {
  /** Is this pid a live process? (process.kill(pid,0) semantics.) */
  isAlive?: (pid: number) => boolean;
  /** The OS start time (epoch ms) of a live pid, or undefined if unknown. */
  processStartMs?: (pid: number) => number | undefined;
  /** The pid of the calling host. */
  selfPid?: number;
  /**
   * Is the host named by `recorded` still the one that wrote it? Defaults to
   * {@link isHostAlive}. Injectable so tests can model "another window alive"
   * without real pids.
   */
  isHostAlive?: (recorded: HostId) => boolean;
}

/**
 * The OS start time of `pid` in epoch milliseconds, or undefined if it cannot
 * be determined. Linux reads /proc; macOS has no /proc and asks `ps`; Windows
 * asks PowerShell, which is slow enough to stall the host, so a Windows reading
 * is kept per pid (see {@link PROCESS_START_CACHE_TTL_MS}). Synchronous callers
 * are the ones that cannot await: lock acquisition, reply-cohort claims and
 * startup recovery.
 */
export function osProcessStartMs(pid: number): number | undefined {
  if (process.platform === 'win32') return windowsProcessStartMs(pid);
  if (process.platform === 'darwin') return darwinProcessStartMs(pid);
  return posixProcessStartMs(pid);
}

/** The sync reader runs on the extension host at lock/startup, so its timeout stays 5 s. */
const WINDOWS_START_TIMEOUT_SYNC_MS = 5_000;
/** The async reader runs off the host hot path; 15 s lets PowerShell + WMI finish under full-CI load. */
const WINDOWS_START_TIMEOUT_ASYNC_MS = 15_000;

/**
 * How long a Windows start-time reading is trusted. A process's start time never
 * changes, but its pid can be reused by a new process once the first one exits,
 * so a reading is re-taken after this long; a mismatch against a recorded
 * identity is re-read at once (see `isHostAlive`). Without the TTL a reused pid
 * could read as the old process for as long as the cache lived.
 */
export const PROCESS_START_CACHE_TTL_MS = 60_000;

interface CachedStart {
  startMs: number;
  readAt: number;
}
/** Successful Windows readings only: a failed read is retried on the next call. */
const startMsByPid = new Map<number, CachedStart>();

function cachedStartMs(pid: number): number | undefined {
  const hit = startMsByPid.get(pid);
  if (hit === undefined) return undefined;
  if (Date.now() - hit.readAt >= PROCESS_START_CACHE_TTL_MS) {
    startMsByPid.delete(pid);
    return undefined;
  }
  return hit.startMs;
}

function rememberStartMs(pid: number, startMs: number): void {
  startMsByPid.set(pid, { startMs, readAt: Date.now() });
}

/** Drop the cached start time of `pid`, so its next reading is taken from the OS. */
export function forgetProcessStartMs(pid: number): void {
  startMsByPid.delete(pid);
}

/** Nonblocking identity lookup for background execution registration and reaping. */
export async function osProcessStartMsAsync(pid: number): Promise<number | undefined> {
  if (process.platform === 'darwin') return darwinProcessStartMsAsync(pid);
  if (process.platform !== 'win32') return posixProcessStartMs(pid);
  const known = cachedStartMs(pid);
  if (known !== undefined) return known;
  try {
    const { stdout } = await execFileAsync('powershell', windowsProcessStartArgs(pid), {
      timeout: WINDOWS_START_TIMEOUT_ASYNC_MS,
      encoding: 'utf8',
      windowsHide: true,
    });
    return rememberedParse(pid, stdout);
  } catch {
    return undefined;
  }
}

function posixProcessStartMs(pid: number): number | undefined {
  let stat: string;
  let btime = 0;
  try {
    stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return undefined;
  }
  try {
    const btimeLine = fs
      .readFileSync('/proc/stat', 'utf8')
      .split('\n')
      .find((l) => l.startsWith('btime '));
    if (btimeLine) btime = Number(btimeLine.split(/\s+/)[1]) || 0;
  } catch {
    // Without btime we cannot anchor ticks to epoch; report unknown.
    return undefined;
  }
  // Field 2 (comm) is parenthesised and may contain spaces/parens, so split
  // after the last ')'. starttime is field 22 → index 19 after the ')' split.
  const close = stat.lastIndexOf(')');
  if (close < 0) return undefined;
  const fields = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  const starttimeTicks = Number(fields[19]);
  if (!Number.isFinite(starttimeTicks)) return undefined;
  const HZ = 100; // sysconf(_SC_CLK_TCK) on Linux
  return btime * 1000 + (starttimeTicks * 1000) / HZ;
}

function windowsProcessStartMs(pid: number): number | undefined {
  const known = cachedStartMs(pid);
  if (known !== undefined) return known;
  try {
    const out = execFileSync('powershell', windowsProcessStartArgs(pid), {
      timeout: WINDOWS_START_TIMEOUT_SYNC_MS,
      encoding: 'utf8',
      windowsHide: true,
    });
    return rememberedParse(pid, out);
  } catch {
    return undefined;
  }
}

/** Parse a PowerShell reading, keeping it for `pid` when it is a real start time. */
function rememberedParse(pid: number, output: string): number | undefined {
  const startMs = parseProcessStartMs(output);
  if (startMs !== undefined) rememberStartMs(pid, startMs);
  return startMs;
}

function windowsProcessStartArgs(pid: number): string[] {
  return [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    // Epoch ms, not the DateTime's locale-dependent string form.
    `([DateTimeOffset](Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate).ToUnixTimeMilliseconds()`,
  ];
}

function parseProcessStartMs(output: string): number | undefined {
  const text = output.trim();
  const ms = Number(text);
  return text !== '' && Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** `ps -o lstart=` prints the start time as a date line, and nothing at all for
 * a pid that is gone. LC_ALL=C pins the wording to the English form so the parse
 * does not depend on the machine's locale. */
function darwinProcessStartArgs(pid: number): string[] {
  return ['-p', String(pid), '-o', 'lstart='];
}

function darwinProcessStartOptions() {
  return { timeout: 5_000, encoding: 'utf8' as const, env: { ...process.env, LC_ALL: 'C' } };
}

function darwinProcessStartMs(pid: number): number | undefined {
  try {
    const out = execFileSync('ps', darwinProcessStartArgs(pid), darwinProcessStartOptions());
    return parseDarwinProcessStartMs(out);
  } catch {
    return undefined;
  }
}

async function darwinProcessStartMsAsync(pid: number): Promise<number | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'ps',
      darwinProcessStartArgs(pid),
      darwinProcessStartOptions(),
    );
    return parseDarwinProcessStartMs(stdout);
  } catch {
    return undefined;
  }
}

/**
 * The epoch ms of a `ps -o lstart=` line, or undefined when there is nothing to
 * read. `ps` prints local time and `Date.parse` reads a bare date line as local
 * time, so the two agree on any machine. Exported because the parse, not the
 * spawn, is where a wrong answer would hide, and a Windows or Linux test can
 * hand it the exact bytes `ps` writes.
 */
export function parseDarwinProcessStartMs(output: string): number | undefined {
  const text = output.trim();
  const ms = Date.parse(text);
  return text !== '' && Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/**
 * This process's OS start time, once read. It cannot change while the process
 * lives, and on Windows each read spawns PowerShell — once per lock taken,
 * before this cache. A failed read caches the uptime estimate rather than the
 * call time, so the identity this host writes never changes underneath it.
 */
// machine-fact cache: this host's own start time, read once because each read spawns PowerShell.
let ownStartMs: number | undefined;

/** Recorded when the OS start time cannot be read for ANOTHER pid, which has no
 * estimate of its own to fall back on. `isHostAlive` reads it as unknown — alive,
 * never "recycled". A real OS reading is always positive (`parseProcessStartMs`). */
export const START_TIME_UNKNOWN = 0;

/**
 * The calling host's own identity. `startedAt` is its OS start time.
 *
 * A failed read must never fall back to `Date.now()`. That number is the moment
 * of the call, hours away from the real start, so a later reader that CAN read
 * the OS time sees `|live - recorded| > START_TIME_TOLERANCE_MS` and calls this
 * live process a recycled pid: that is how `src/agentMesh/state/lock.ts:175-187`
 * reclaimed a live window's lock, and `windowIdFor` in
 * `src/remote/RemoteWindowRegistry.ts:71` gave one window a new id on every call.
 * This process has a stable estimate, so it is cached; another pid does not, so
 * its record says {@link START_TIME_UNKNOWN} and is waited on rather than stolen.
 */
export function getHostIdentity(deps: HostLivenessDeps = {}): HostId {
  const pid = deps.selfPid ?? process.pid;
  if (pid === process.pid) {
    ownStartMs ??= (deps.processStartMs ?? osProcessStartMs)(pid) ?? ownProcessStartMsEstimate();
    return { pid, startedAt: ownStartMs };
  }
  return { pid, startedAt: (deps.processStartMs ?? osProcessStartMs)(pid) ?? START_TIME_UNKNOWN };
}

/**
 * Is the host named by `recorded` still the one that wrote it?
 *
 * - pid dead → false (definitive).
 * - pid is this host → true (it is us, by definition alive).
 * - pid alive, start time known and within tolerance → true.
 * - pid alive, start time recorded as unknown (`START_TIME_UNKNOWN`) → true.
 * - pid alive, start time unknown → true (unprovable death is treated as
 *   alive: safe for ownership, and a lock holder we cannot prove dead is
 *   waited on rather than stolen — M1).
 */
export function isHostAlive(recorded: HostId, deps: HostLivenessDeps = {}): boolean {
  const isAlive = deps.isAlive ?? isProcessAlive;
  const startMs = deps.processStartMs ?? osProcessStartMs;
  const selfPid = deps.selfPid ?? process.pid;
  if (!isAlive(recorded.pid)) {
    forgetProcessStartMs(recorded.pid);
    return false;
  }
  if (recorded.pid === selfPid) return true;
  let live = startMs(recorded.pid);
  if (live === undefined) return true;
  if (recorded.startedAt <= 0) return true; // recorded as START_TIME_UNKNOWN: unprovable
  if (!sameStart(live, recorded)) {
    // A cached reading may belong to an earlier process that held this pid:
    // read the OS again before calling this host recycled.
    forgetProcessStartMs(recorded.pid);
    live = startMs(recorded.pid);
    if (live === undefined) return true;
  }
  return sameStart(live, recorded);
}

function sameStart(live: number, recorded: HostId): boolean {
  return Math.abs(live - recorded.startedAt) <= START_TIME_TOLERANCE_MS;
}

/**
 * {@link isHostAlive} for a caller that must not block: on Windows the start-time
 * read spawns PowerShell, and a tool call that lists another window's jobs cannot
 * sit on it. Same rules, same tolerance — only the read is awaited.
 */
export async function isHostAliveAsync(
  recorded: HostId,
  deps: {
    isAlive?: (pid: number) => boolean;
    processStartMsAsync?: (pid: number) => Promise<number | undefined>;
    selfPid?: number;
  } = {},
): Promise<boolean> {
  const isAlive = deps.isAlive ?? isProcessAlive;
  const startMs = deps.processStartMsAsync ?? osProcessStartMsAsync;
  const selfPid = deps.selfPid ?? process.pid;
  if (!isAlive(recorded.pid)) {
    forgetProcessStartMs(recorded.pid);
    return false;
  }
  if (recorded.pid === selfPid) return true;
  let live = await startMs(recorded.pid);
  if (live === undefined) return true;
  if (recorded.startedAt <= 0) return true; // recorded as START_TIME_UNKNOWN: unprovable
  if (!sameStart(live, recorded)) {
    forgetProcessStartMs(recorded.pid); // as in isHostAlive: never condemn on a cached reading
    live = await startMs(recorded.pid);
    if (live === undefined) return true;
  }
  return sameStart(live, recorded);
}
