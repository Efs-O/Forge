import { execFile } from 'child_process';
import { z } from 'zod';
import { errorCode } from '../../util/errorCode';
import { parseJson } from '../../util/jsonInput';

/**
 * Force-stop the browser processes that one throwaway profile launched.
 *
 * Playwright's `launchPersistentContext` returns a context with no handle on the
 * browser process (`browser()` is null for a persistent context), so the process
 * cannot be reached through the API. Every process in one launch's tree carries
 * the same `--user-data-dir=<profile>` argument, and that profile path is a fresh
 * `mkdtemp` folder, so matching on it picks out exactly this launch's processes.
 * Nothing is matched by process name, and nothing outside the tree is touched.
 *
 * The match is on the whole `--user-data-dir` value, not a substring of the
 * command line: a profile `<dir>2` or `<dir>\sub` is a different value and is not
 * stopped with this one. The listing is read in Node, so the path never reaches
 * a PowerShell script.
 */

export interface ProcessRow {
  pid: number;
  commandLine: string;
}

/** Bounds the process listing: a stuck PowerShell or `ps` must not hold a close. */
const LISTING_TIMEOUT_MS = 5_000;

/** A static script: the profile path never appears in it. */
const WINDOWS_LIST_SCRIPT =
  '@(Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine) | ConvertTo-Json -Compress';

const windowsListingSchema = z.array(
  z.object({ ProcessId: z.number().int(), CommandLine: z.string().nullable() }),
);

/** Parses the Windows listing (`ConvertTo-Json` of a `@()`-wrapped array). */
export function parseWindowsListing(text: string): ProcessRow[] {
  const parsed = parseJson(text.trim() === '' ? '[]' : text);
  if (!parsed.ok) throw new Error(`process listing is not JSON: ${String(parsed.error)}`);
  const rows = windowsListingSchema.safeParse(parsed.value);
  if (!rows.success) throw new Error('process listing has an unexpected shape');
  return rows.data.map((row) => ({ pid: row.ProcessId, commandLine: row.CommandLine ?? '' }));
}

/** Parses `ps -eo pid=,args=` output: one `<pid> <command line>` per line. */
export function parsePsListing(text: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    const pid = match?.[1];
    const commandLine = match?.[2];
    if (pid !== undefined && commandLine !== undefined) {
      rows.push({ pid: Number(pid), commandLine: commandLine.trimEnd() });
    }
  }
  return rows;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * True when the command line carries `--user-data-dir=<profileDir>` as a whole
 * value: the flag starts a token, an optional quote opens the value, and the
 * value ends at a quote, whitespace or the end of the line. Node quotes a whole
 * argument that holds a space (`"--user-data-dir=C:\a b\x"`), which this accepts.
 * Windows paths compare case-insensitively.
 */
export function commandLineNamesProfile(
  commandLine: string,
  profileDir: string,
  caseInsensitive: boolean,
): boolean {
  const pattern = new RegExp(
    `(?:^|[\\s"'])--user-data-dir=["']?${escapeRegExp(profileDir)}(?=["'\\s]|$)`,
    caseInsensitive ? 'i' : '',
  );
  return pattern.test(commandLine);
}

/** PIDs whose command line names this profile, excluding `ownPid`. */
export function pidsForProfile(
  rows: readonly ProcessRow[],
  profileDir: string,
  ownPid: number,
  caseInsensitive: boolean,
): number[] {
  return rows
    .filter(
      (row) =>
        row.pid !== ownPid && commandLineNamesProfile(row.commandLine, profileDir, caseInsensitive),
    )
    .map((row) => row.pid);
}

/**
 * Forcibly ends each PID through `kill`, and returns how many it ended. A
 * process that already exited (ESRCH) is done but not counted: it was not
 * stopped here. Any other failure is collected with its PID, every PID is
 * still tried, and the failures are thrown together.
 */
export function killPids(pids: readonly number[], kill: (pid: number) => void): number {
  const failures: string[] = [];
  let killed = 0;
  for (const pid of pids) {
    try {
      kill(pid);
      killed += 1;
    } catch (err) {
      if (errorCode(err) !== 'ESRCH') failures.push(`pid ${pid}: ${String(err)}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`could not stop browser processes: ${failures.join('; ')}`);
  }
  return killed;
}

function runListing(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: LISTING_TIMEOUT_MS, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

/** Every process on this host with its command line: PowerShell on Windows, `ps` elsewhere. */
async function listProcesses(): Promise<ProcessRow[]> {
  if (process.platform === 'win32') {
    const text = await runListing('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      WINDOWS_LIST_SCRIPT,
    ]);
    return parseWindowsListing(text);
  }
  return parsePsListing(await runListing('ps', ['-eo', 'pid=,args=']));
}

/**
 * Kill every process of this profile's browser tree, with SIGKILL, never this
 * process, and return how many were killed (0 when the listing holds none, for
 * example because the browser finished closing just after the deadline). A
 * listing failure throws unchanged. `list` defaults to the real host listing;
 * a test passes its own.
 */
export async function stopProfileProcesses(
  profileDir: string,
  list: () => Promise<ProcessRow[]> = listProcesses,
): Promise<number> {
  const rows = await list();
  const pids = pidsForProfile(rows, profileDir, process.pid, process.platform === 'win32');
  return killPids(pids, (pid) => process.kill(pid, 'SIGKILL'));
}
