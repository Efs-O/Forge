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
  return readStartSync(pid).startMs;
}

/** A start-time reading, and whether the Windows cache answered it rather than the OS. */
interface StartReading {
  startMs: number | undefined;
  cached: boolean;
}

function readStartSync(pid: number): StartReading {
  if (process.platform === 'win32') return windowsProcessStartMs(pid);
  if (process.platform === 'darwin') return { startMs: darwinProcessStartMs(pid), cached: false };
  return { startMs: posixProcessStartMs(pid), cached: false };
}

/** The sync reader runs on the extension host at lock/startup, so its timeout stays 5 s. */
const WINDOWS_START_TIMEOUT_SYNC_MS = 5_000;
/** The async reader runs off the host hot path; 15 s lets PowerShell + WMI finish under full-CI load. */
const WINDOWS_START_TIMEOUT_ASYNC_MS = 15_000;

/**
 * How long a Windows start-time reading is trusted. A process's start time never
 * changes, but its pid can be reused once the first process exits. A reading
 * that mismatches a recorded identity is re-read once before it condemns the
 * host (see {@link processStartMatches}), so a reused pid is seen as recycled
 * on the next check. The residual window is this TTL, counted from when the read
 * started (not when it finished): a pid recycled within 5 s of that point can still
 * read as its old owner.
 * Kept short so the window stays small; the cache still stops the PowerShell
 * spawn from repeating on every lock poll.
 */
export const PROCESS_START_CACHE_TTL_MS = 5_000;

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

function rememberStartMs(pid: number, startMs: number, readAt: number): void {
  startMsByPid.set(pid, { startMs, readAt });
}

/** Drop the cached start time of `pid`, so its next reading is taken from the OS. */
export function forgetProcessStartMs(pid: number): void {
  startMsByPid.delete(pid);
}

/** Nonblocking identity lookup for background execution registration and reaping. */
export async function osProcessStartMsAsync(pid: number): Promise<number | undefined> {
  return (await readStartAsync(pid)).startMs;
}

async function readStartAsync(pid: number): Promise<StartReading> {
  if (process.platform === 'darwin') {
    return { startMs: await darwinProcessStartMsAsync(pid), cached: false };
  }
  if (process.platform !== 'win32') return { startMs: posixProcessStartMs(pid), cached: false };
  const known = cachedStartMs(pid);
  if (known !== undefined) return { startMs: known, cached: true };
  const readAt = Date.now();
  try {
    const { stdout } = await execFileAsync('powershell', windowsProcessStartArgs(pid), {
      timeout: WINDOWS_START_TIMEOUT_ASYNC_MS,
      encoding: 'utf8',
      windowsHide: true,
    });
    return { startMs: rememberedParse(pid, stdout, readAt), cached: false };
  } catch {
    return { startMs: undefined, cached: false };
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

function windowsProcessStartMs(pid: number): StartReading {
  const known = cachedStartMs(pid);
  if (known !== undefined) return { startMs: known, cached: true };
  const readAt = Date.now();
  try {
    const out = execFileSync('powershell', windowsProcessStartArgs(pid), {
      timeout: WINDOWS_START_TIMEOUT_SYNC_MS,
      encoding: 'utf8',
      windowsHide: true,
    });
    return { startMs: rememberedParse(pid, out, readAt), cached: false };
  } catch {
    return { startMs: undefined, cached: false };
  }
}

/**
 * Parse a PowerShell reading, keeping it for `pid` when it is a real start time.
 * `readAt` is when the spawn started, so the TTL runs from the start of the read.
 */
function rememberedParse(pid: number, output: string, readAt: number): number | undefined {
  const startMs = parseProcessStartMs(output);
  if (startMs !== undefined) rememberStartMs(pid, startMs, readAt);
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
 * Does the OS start time of `pid` still match a recorded start time?
 *
 * - `true`: the reading is within tolerance of `recordedMs`.
 * - `false`: a fresh OS reading differs, so the pid now belongs to another process.
 * - `undefined`: the start time cannot be read, so the answer is unknown.
 *
 * A reading that came from the per-pid cache may belong to an earlier process
 * that held this pid, so a mismatch on a cached reading is re-read from the OS
 * before it is trusted. An uncached reading is already fresh and is not
 * re-read (no double spawn).
 *
 * An injected `read` is always treated as uncached: it is taken to be a fresh
 * OS reading, so a mismatch from it is final and is not re-read. Pass only a
 * reader that bypasses the per-pid cache. `osProcessStartMs` reads the cache, so
 * injecting it would bring back the cached false "recycled" answer (a live
 * process condemned). Production callers inject nothing.
 */
export function processStartMatches(
  pid: number,
  recordedMs: number,
  read?: (pid: number) => number | undefined,
): boolean | undefined {
  const first: StartReading = read ? { startMs: read(pid), cached: false } : readStartSync(pid);
  if (first.startMs === undefined) return undefined;
  if (sameStart(first.startMs, recordedMs)) return true;
  if (!first.cached) return false;
  forgetProcessStartMs(pid);
  const fresh = read ? read(pid) : readStartSync(pid).startMs;
  if (fresh === undefined) return undefined;
  return sameStart(fresh, recordedMs);
}

/**
 * {@link processStartMatches} for a caller that must not block on PowerShell.
 * An injected `read` is treated as uncached, for the same reason; see there.
 */
export async function processStartMatchesAsync(
  pid: number,
  recordedMs: number,
  read?: (pid: number) => Promise<number | undefined>,
): Promise<boolean | undefined> {
  const first: StartReading = read
    ? { startMs: await read(pid), cached: false }
    : await readStartAsync(pid);
  if (first.startMs === undefined) return undefined;
  if (sameStart(first.startMs, recordedMs)) return true;
  if (!first.cached) return false;
  forgetProcessStartMs(pid);
  const fresh = read ? await read(pid) : (await readStartAsync(pid)).startMs;
  if (fresh === undefined) return undefined;
  return sameStart(fresh, recordedMs);
}

/**
 * Is the host named by `recorded` still the one that wrote it?
 *
 * - pid dead → false (definitive).
 * - pid is this host → true (it is us, by definition alive).
 * - recorded as unknown (`START_TIME_UNKNOWN`) → true (unprovable death).
 * - start time unreadable → true (a lock holder we cannot prove dead is waited
 *   on rather than stolen — M1).
 * - start time matches (see {@link processStartMatches}) → true; otherwise false.
 */
export function isHostAlive(recorded: HostId, deps: HostLivenessDeps = {}): boolean {
  const isAlive = deps.isAlive ?? isProcessAlive;
  const selfPid = deps.selfPid ?? process.pid;
  if (!isAlive(recorded.pid)) {
    forgetProcessStartMs(recorded.pid);
    return false;
  }
  if (recorded.pid === selfPid) return true;
  if (recorded.startedAt <= 0) return true; // recorded as START_TIME_UNKNOWN: unprovable
  return processStartMatches(recorded.pid, recorded.startedAt, deps.processStartMs) !== false;
}

function sameStart(live: number, recordedMs: number): boolean {
  return Math.abs(live - recordedMs) <= START_TIME_TOLERANCE_MS;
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
  const selfPid = deps.selfPid ?? process.pid;
  if (!isAlive(recorded.pid)) {
    forgetProcessStartMs(recorded.pid);
    return false;
  }
  if (recorded.pid === selfPid) return true;
  if (recorded.startedAt <= 0) return true; // recorded as START_TIME_UNKNOWN: unprovable
  const matches = await processStartMatchesAsync(
    recorded.pid,
    recorded.startedAt,
    deps.processStartMsAsync,
  );
  return matches !== false;
}
