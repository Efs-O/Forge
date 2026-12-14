import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import { promisify } from 'util';
import { writeFileAtomic } from '../util/atomicWrite';
import { errorMessage } from '../util/describeError';
import { errorCode } from '../util/errorCode';
import { z } from 'zod';
import { parseJsonValue } from '../util/jsonInput';

const execFileAsync = promisify(execFile);

const SdServerOwnerRecordSchema = z.object({
  pid: z.number().int().positive(),
  pidCreatedAt: z.number().positive(),
  port: z.number().int().min(1).max(65535),
  binary: z.string().min(1),
  diffusionModel: z.string().min(1),
  signature: z.string().regex(/^[a-f0-9]{64}$/),
  ownerPid: z.number().int().positive(),
  ownerCreatedAt: z.number().positive(),
  startedAt: z.number().positive(),
  lastUsedAt: z.number().positive(),
});

export type SdServerOwnerRecord = z.infer<typeof SdServerOwnerRecordSchema>;

export interface SdProcessIdentity {
  executablePath: string;
  createdAt: number;
}

const PROCESS_EXIT_TIMEOUT_MS = 10_000;
const PROCESS_EXIT_POLL_MS = 250;

const ProcessIdentitySchema = z.object({
  executablePath: z.string(),
  createdAt: z.number().positive(),
});

export function sdServerRecordPath(directory: string, name: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    throw new Error(`sdcpp backend name "${name}" cannot be used as an owner-record filename.`);
  }
  return path.join(directory, `${name}.json`);
}

export async function readSdServerRecord(
  recordPath: string,
  warn: (message: string) => void,
): Promise<SdServerOwnerRecord | undefined> {
  let contents: string;
  try {
    contents = await fs.readFile(recordPath, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw new Error(
      `Could not read sd-server owner record "${recordPath}": ${errorMessage(error)}`,
    );
  }
  let value: unknown;
  try {
    value = parseJsonValue(contents);
  } catch (error) {
    warn(`Ignoring unreadable sd-server owner record "${recordPath}": ${errorMessage(error)}.`);
    return undefined;
  }
  const parsed = SdServerOwnerRecordSchema.safeParse(value);
  if (!parsed.success) {
    warn(
      `Ignoring invalid sd-server owner record "${recordPath}": ${parsed.error.message}. ` +
        'If the configured port is occupied, stop the unverified process manually.',
    );
    return undefined;
  }
  return parsed.data;
}

export async function writeSdServerRecord(
  recordPath: string,
  record: SdServerOwnerRecord,
): Promise<void> {
  const parsed = SdServerOwnerRecordSchema.safeParse(record);
  if (!parsed.success) {
    throw new Error(`Refusing to write invalid sd-server owner record: ${parsed.error.message}`);
  }
  await fs.mkdir(path.dirname(recordPath), { recursive: true });
  try {
    await writeFileAtomic(recordPath, `${JSON.stringify(parsed.data)}\n`);
  } catch (error) {
    throw new Error(
      `Could not atomically write sd-server owner record "${recordPath}": ${errorMessage(error)}`,
    );
  }
}

export async function deleteSdServerRecord(recordPath: string): Promise<void> {
  try {
    await fs.unlink(recordPath);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      throw new Error(
        `Could not delete sd-server owner record "${recordPath}": ${errorMessage(error)}`,
      );
    }
  }
}

/** Linux reads of /proc, injected so tests feed text instead of touching the real /proc. */
interface ProcFs {
  /** File text, or undefined when the file is gone (the process exited). */
  readText(file: string): Promise<string | undefined>;
  /** Link target, or undefined when the link is gone. */
  readLink(file: string): Promise<string | undefined>;
}

const realProcFs: ProcFs = {
  async readText(file) {
    try {
      return await fs.readFile(file, 'utf8');
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return undefined;
      throw new Error(`Could not read "${file}": ${errorMessage(error)}`);
    }
  },
  async readLink(file) {
    try {
      return await fs.readlink(file);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return undefined;
      throw new Error(`Could not read link "${file}": ${errorMessage(error)}`);
    }
  },
};

const LINUX_CLOCK_TICKS_PER_SECOND = 100;

/** Start time in epoch ms from `/proc/<pid>/stat` field 22 and the `btime` line of `/proc/stat`. */
export async function lookupLinuxProcess(
  pid: number,
  procFs: ProcFs = realProcFs,
): Promise<SdProcessIdentity | undefined> {
  const stat = await procFs.readText(`/proc/${pid}/stat`);
  if (stat === undefined) return undefined;
  // The comm field (field 2) is in parentheses and may hold spaces or ')', so
  // fields are counted from after the LAST ')'. The first field after it is
  // field 3, so field 22 is index 19.
  const commEnd = stat.lastIndexOf(')');
  if (commEnd < 0) throw new Error(`/proc/${pid}/stat has no comm field.`);
  const ticks = Number(
    stat
      .slice(commEnd + 1)
      .trim()
      .split(/\s+/)[19],
  );
  if (!Number.isSafeInteger(ticks) || ticks < 0) {
    throw new Error(`/proc/${pid}/stat has no valid starttime field.`);
  }
  const procStat = await procFs.readText('/proc/stat');
  if (procStat === undefined) throw new Error('Could not read /proc/stat for the boot time.');
  const bootLine = procStat.split('\n').find((line) => line.startsWith('btime '));
  const bootSeconds = Number(bootLine?.slice('btime '.length));
  if (bootLine === undefined || !Number.isSafeInteger(bootSeconds) || bootSeconds <= 0) {
    throw new Error('/proc/stat has no valid btime line.');
  }
  const executablePath = await procFs.readLink(`/proc/${pid}/exe`);
  if (executablePath === undefined) return undefined;
  return {
    executablePath,
    createdAt: bootSeconds * 1000 + (ticks * 1000) / LINUX_CLOCK_TICKS_PER_SECOND,
  };
}

/** Process identity (executable path + start time) on Windows (CIM) or Linux (/proc). */
export async function lookupProcessIdentity(pid: number): Promise<SdProcessIdentity | undefined> {
  if (process.platform === 'win32') return lookupWindowsProcess(pid);
  if (process.platform === 'linux') return lookupLinuxProcess(pid);
  throw new Error(
    `sdcpp process identity requires Windows (Get-CimInstance) or Linux (/proc); ` +
      `${process.platform} has neither, so sdcpp backends cannot run here.`,
  );
}

/**
 * Owner-record directory: `%LOCALAPPDATA%\Forge\sdcpp` on Windows, else
 * `$XDG_STATE_HOME/forge/sdcpp` (a relative XDG_STATE_HOME is ignored, per the
 * XDG spec) or `<home>/.local/state/forge/sdcpp`.
 */
export function sdServerRecordDirectory(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  home: string,
): string | undefined {
  if (platform === 'win32') {
    return env['LOCALAPPDATA'] ? path.join(env['LOCALAPPDATA'], 'Forge', 'sdcpp') : undefined;
  }
  const stateHome = env['XDG_STATE_HOME'];
  const base =
    stateHome && path.isAbsolute(stateHome) ? stateHome : path.join(home, '.local', 'state');
  return path.join(base, 'forge', 'sdcpp');
}

/** Reads Windows process identity from CIM; there is intentionally no wmic fallback. */
export async function lookupWindowsProcess(pid: number): Promise<SdProcessIdentity | undefined> {
  if (process.platform !== 'win32') {
    throw new Error('sdcpp process identity requires Windows Get-CimInstance Win32_Process.');
  }
  const script =
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; ` +
    'if ($null -eq $p) { "null" } else { ' +
    '[pscustomobject]@{ executablePath = $p.ExecutablePath; ' +
    'createdAt = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress }';
  let output: string;
  try {
    ({ stdout: output } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 5_000, windowsHide: true, encoding: 'utf8' },
    ));
  } catch (error) {
    throw new Error(
      `Could not inspect Windows process ${pid} with Get-CimInstance Win32_Process: ${errorMessage(error)}.`,
    );
  }
  let value: unknown;
  try {
    value = parseJsonValue(output.trim());
  } catch (error) {
    throw new Error(
      `Get-CimInstance returned invalid process data for pid ${pid}: ${errorMessage(error)}.`,
    );
  }
  if (value === null) return undefined;
  const parsed = ProcessIdentitySchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Get-CimInstance omitted the executable path or creation time for pid ${pid}.`);
  }
  return parsed.data;
}

/**
 * Kills a pid the caller has just verified as an orphaned sd-server: `taskkill /T /F`
 * on Windows, SIGKILL on Linux (sd-server is spawned without `detached`, so it has no
 * process group of its own to signal).
 */
export async function terminateSdProcessTree(pid: number): Promise<void> {
  if (process.platform === 'linux') {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      throw new Error(
        `Could not terminate verified orphaned sd-server pid ${pid}: ${errorMessage(error)}.`,
      );
    }
    return;
  }
  if (process.platform !== 'win32') {
    throw new Error(
      `Cannot safely terminate orphaned sd-server pid ${pid}: Windows taskkill or Linux SIGKILL is required.`,
    );
  }
  try {
    await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      timeout: 10_000,
      windowsHide: true,
      encoding: 'utf8',
    });
  } catch (error) {
    throw new Error(
      `Could not terminate verified orphaned sd-server pid ${pid}: ${errorMessage(error)}.`,
    );
  }
}

export function sameExecutablePath(left: string, right: string): boolean {
  return normalizeExecutablePath(left) === normalizeExecutablePath(right);
}

export function sameModelPath(left: string, right: string): boolean {
  return normalizeExecutablePath(left) === normalizeExecutablePath(right);
}

/**
 * Linux `btime` is derived from the wall clock, so an NTP slew or step moves it and
 * it is truncated to whole seconds: two reads of the SAME process can differ by a
 * second or more. A pid reused within this window of the original start is not a
 * real risk, so Linux accepts this much drift.
 */
export const LINUX_START_TIME_TOLERANCE_MS = 5_000;

/**
 * Whether two readings of a process start time (epoch ms) name the same process.
 * Windows CIM CreationDate is stable, so it stays exact. Every start-time comparison
 * goes through here, so the tolerance rule lives in one place.
 */
export function sameProcessStartTime(
  a: number,
  b: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'linux') return Math.abs(a - b) <= LINUX_START_TIME_TOLERANCE_MS;
  return a === b;
}

export function sameProcessCreation(
  identity: SdProcessIdentity | undefined,
  expected: number,
): boolean {
  return identity !== undefined && sameProcessStartTime(identity.createdAt, expected);
}

/** Same server process under the same config: pid + creation time + signature. */
export function sameServer(a: SdServerOwnerRecord, b: SdServerOwnerRecord): boolean {
  return a.pid === b.pid && a.pidCreatedAt === b.pidCreatedAt && a.signature === b.signature;
}

export async function waitForSdProcessExit(
  lookupProcess: (pid: number) => Promise<SdProcessIdentity | undefined>,
  pid: number,
  createdAt: number,
  now: () => number,
): Promise<void> {
  const deadline = now() + PROCESS_EXIT_TIMEOUT_MS;
  while (now() < deadline) {
    if (!sameProcessCreation(await lookupProcess(pid), createdAt)) return;
    await new Promise<void>((resolve) => setTimeout(resolve, PROCESS_EXIT_POLL_MS));
  }
  throw new Error(`Verified orphaned sd-server pid ${pid} did not exit after taskkill.`);
}

function normalizeExecutablePath(value: string): string {
  // Windows paths ignore case and accept either slash; Linux paths are exact.
  if (process.platform !== 'win32') return value.replace(/\/+$/, '');
  return value.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}
