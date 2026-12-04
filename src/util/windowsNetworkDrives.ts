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
 * Read once per process from `net use`, which lists persistent and session
 * mappings without touching the hosts. A drive mapped after the first read is
 * not in the set and is real-pathed as before.
 */
// machine-fact cache: this machine's mapped drive letters do not change while it runs.
let cached: ReadonlySet<string> | undefined;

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

/** True when `target` is a Windows drive path (`T:\…` or `T:/…`) on a mapped network drive. */
export function isOnWindowsNetworkDrive(target: string): boolean {
  if (process.platform !== 'win32') return false;
  const drive = /^([A-Za-z]):/u.exec(target)?.[1];
  if (!drive) return false;
  cached ??= readNetworkDrives();
  return cached.has(drive.toUpperCase());
}
