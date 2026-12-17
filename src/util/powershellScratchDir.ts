import { execFile, execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { errorCode } from './errorCode';

/** Gives compiling PowerShell children an owned temp directory so abandoned
 * compiler scratch files do not accumulate in system temp. The caller removes
 * the directory after the child exits; stale directories are pruned on later starts.
 */

/** How long a finished child's scratch folder waits before a later start prunes
 *  it — the backstop for a Forge process that died while its child was running. */
const SCRATCH_STALE_MS = 24 * 60 * 60 * 1000;

/** Receives one line about a scratch folder Forge could not remove. Without a
 *  reporter the module stays silent, exactly as before: it sits in the
 *  `vscode:uninstall` bundle graph and may not import the logger, so the caller
 *  that has a channel passes its own. */
export type ScratchErrorReporter = (message: string) => void;

/** The failure line: the operation, the folder, the error code, and the
 *  folder's own timestamps when it can still be stat'd — the birthtime names
 *  who created the folder, even when the deletion error does not. */
function scratchFailureMessage(op: 'prune' | 'dispose', dir: string, error: unknown): string {
  let times = '';
  try {
    const stats = fs.statSync(dir);
    times = `, birthtime ${stats.birthtime.toISOString()}, mtime ${stats.mtime.toISOString()}`;
  } catch {
    // The folder may be half gone; the code alone still names the cause.
  }
  return `${op} could not remove ${dir}: ${errorCode(error) ?? 'unknown error'}${times}`;
}

/** Whether this is one of the "someone else owns it" codes the owner probe is
 *  for — the shape the undeletable `ps-*` folders showed when an elevated
 *  process wrote them. */
function isOwnershipError(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'EPERM' || code === 'EACCES';
}

/** One `icacls /reset` over a folder the delete just refused (BL-071): an
 *  explicit DENY ACE an elevated process left behind defeats `force`, which
 *  clears attributes but never ACLs. `/t` reaches the sub-folders the deny
 *  landed on, `/c` keeps going past any entry that still refuses. Windows
 *  only, and a failed reset is false - the prune keeps its old shape. */
function clearDeniedAcls(dir: string): boolean {
  if (process.platform !== 'win32') return false;
  try {
    execFileSync('icacls', [dir, '/reset', '/t', '/c'], {
      windowsHide: true,
      timeout: 15_000,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

/** Wrap a path for a single-quoted PowerShell literal: `''` is its escape. */
function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Name who owns a folder Forge cannot delete, and its ACL, in one PowerShell
 * child: `(Get-Acl -LiteralPath <dir>).Owner` and `.AccessToString` for the
 * folder and its first sub-folder. Windows only, once per prune pass (the pass
 * keeps its own count, so a second start may probe again), and best effort: a
 * failed probe is one line through the reporter, never a throw.
 */
function reportFolderOwner(dir: string, onError: ScratchErrorReporter): void {
  if (process.platform !== 'win32') return;
  let sub: string | undefined;
  try {
    const first = fs.readdirSync(dir, { withFileTypes: true }).find((entry) => entry.isDirectory());
    if (first) sub = path.join(dir, first.name);
  } catch {
    // No sub-folder to name; the folder's own owner is still worth printing.
  }
  const script =
    `$d = Get-Acl -LiteralPath ${psQuote(dir)}; ` +
    `Write-Output ('Owner: ' + $d.Owner); Write-Output ('Access: ' + $d.AccessToString)` +
    (sub
      ? `; $s = Get-Acl -LiteralPath ${psQuote(sub)}; ` +
        `Write-Output ('Sub-folder: ' + $s.Path); Write-Output ('Owner: ' + $s.Owner); ` +
        `Write-Output ('Access: ' + $s.AccessToString)`
      : '');
  try {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 15_000 },
      (error, stdout) => {
        if (error) {
          onError(`owner/ACL probe failed for ${dir}: ${errorCode(error) ?? 'unknown error'}`);
          return;
        }
        onError(`owner of ${dir}: ${stdout.trim()}`);
      },
    );
  } catch (error) {
    onError(`owner/ACL probe could not start for ${dir}: ${errorCode(error) ?? 'unknown error'}`);
  }
}

/** Outcome of removing one stale folder: gone cleanly, gone only after an ACL
 *  reset healed it, or still there with the error that survived both attempts. */
type StaleRemoval =
  | { status: 'removed' }
  | { status: 'healed' }
  | { status: 'failed'; error: unknown };

/** Remove one stale folder, healing an ownership error with one ACL reset and
 *  one retry before giving up: an explicit DENY ACE defeats `force` (it clears
 *  attributes, not ACLs), so the reset is the folder's way back even with no
 *  reporter wired. */
function removeStaleFolder(full: string): StaleRemoval {
  try {
    fs.rmSync(full, { recursive: true, force: true });
    return { status: 'removed' };
  } catch (error) {
    // Another window may have removed the folder between the stat and the
    // unlink, so a folder already gone (ENOENT) stays silent; the next start's
    // prune picks up whatever survives.
    if (errorCode(error) === 'ENOENT') return { status: 'removed' };
    if (!isOwnershipError(error) || !clearDeniedAcls(full)) return { status: 'failed', error };
    try {
      fs.rmSync(full, { recursive: true, force: true });
      return { status: 'healed' };
    } catch (retryError) {
      if (errorCode(retryError) === 'ENOENT') return { status: 'removed' };
      return { status: 'failed', error: retryError };
    }
  }
}

/** One prune pass's counters: the first folder that fails buys the full line
 *  (and, on EPERM/EACCES, the owner/ACL probe), every later failure only adds
 *  to the count, and healed folders get their own line. One pass keeps one of
 *  these, never process-wide state: a later start may probe again, and nothing
 *  is hidden between calls. With 25 stuck folders a keeper start logs at most
 *  two lines plus one probe. */
interface PrunePass {
  logged: boolean;
  more: number;
  healed: number;
}

/** Anything that survives goes to the caller's reporter: this module sits in
 *  the `vscode:uninstall` bundle graph, which may not import the logger, so it
 *  cannot log here itself. */
function reportPruneFailure(
  pass: PrunePass,
  dir: string,
  error: unknown,
  onError: ScratchErrorReporter,
): void {
  if (pass.logged) {
    pass.more += 1;
    return;
  }
  pass.logged = true;
  onError(scratchFailureMessage('prune', dir, error));
  if (isOwnershipError(error)) reportFolderOwner(dir, onError);
}

/** Remove scratch folders this module left more than a day ago. A live child
 *  writes here as it compiles, so its mtime keeps it alive. */
function pruneStaleScratch(root: string, onError?: ScratchErrorReporter): void {
  const now = Date.now();
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    // Nothing to prune if the root cannot be listed; the caller still gets its folder.
    return;
  }
  const pass: PrunePass = { logged: false, more: 0, healed: 0 };
  for (const name of names) {
    if (!name.startsWith('ps-')) continue;
    const full = path.join(root, name);
    let stale: boolean;
    try {
      stale = now - fs.statSync(full).mtimeMs > SCRATCH_STALE_MS;
    } catch (error) {
      // The folder may have gone between the listing and now, or its ACL may
      // refuse the stat itself: ENOENT stays silent, anything else reports like
      // a delete failure - there was no delete to heal yet.
      if (errorCode(error) === 'ENOENT') continue;
      if (onError) reportPruneFailure(pass, full, error, onError);
      continue;
    }
    if (!stale) continue;
    const removal = removeStaleFolder(full);
    if (removal.status === 'healed') pass.healed += 1;
    else if (removal.status === 'failed' && onError)
      reportPruneFailure(pass, full, removal.error, onError);
  }
  if (pass.healed > 0 && onError) {
    onError(`prune cleared denied ACLs and removed ${pass.healed} ps-* folder(s) under ${root}`);
  }
  if (pass.more > 0 && onError) {
    onError(`prune could not remove ${pass.more} more ps-* folders under ${root}`);
  }
}

export interface PowershellScratch {
  /** The folder itself, when one could be made: a caller that has a script to
   *  hand its child puts it here, so the child's command line stays short. */
  dir: string | undefined;
  /** What to merge into the child's environment. Empty if no folder could be made. */
  env: Record<string, string>;
  /** Remove the folder once the child that used it has exited. Idempotent, and
   *  never throws: a folder this call cannot remove is the next start's to prune. */
  dispose: () => void;
}

/**
 * One scratch folder for one PowerShell compile.
 *
 * `folderName` is the leaf under `~/.forge/` that holds this caller's children,
 * so one caller's scratch is never another's to prune.
 *
 * `onError`, when given, hears one line per folder Forge could not remove —
 * the prune at start and the dispose after the child exits — plus, when a
 * prune pass loses more than one folder, a single summary line counting the
 * rest, and when a prune pass removes folders only after clearing denied
 * ACLs, one line counting those. Without it the module stays silent.
 */
export function powershellScratch(
  folderName: string,
  home: string = os.homedir(),
  onError?: ScratchErrorReporter,
): PowershellScratch {
  let dir: string | undefined;
  try {
    const root = path.join(home, '.forge', folderName);
    fs.mkdirSync(root, { recursive: true });
    pruneStaleScratch(root, onError);
    dir = path.join(root, `ps-${String(process.pid)}-${Date.now().toString(36)}`);
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // No folder of our own: the child writes where it always wrote, and the
    // caller still works.
    dir = undefined;
  }
  let removed = false;
  return {
    dir,
    // TMP and TEMP are what .NET's Path.GetTempPath reads on Windows; TMPDIR is
    // the POSIX spelling, harmless to set and correct if the same child runs there.
    env: dir ? { TMP: dir, TEMP: dir, TMPDIR: dir } : {},
    dispose: () => {
      if (!dir || removed) return;
      removed = true;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        // `force` already covers a folder that is gone, so ENOENT stays silent;
        // a lock left by a child that has not died yet is released by the 24 h
        // prune. Either way the child is done and the caller has nothing to act
        // on — but a reporter hears what happened, because this module sits in
        // the `vscode:uninstall` bundle graph, which may not import the logger,
        // so it cannot log here itself.
        if (!onError || errorCode(error) === 'ENOENT') return;
        onError(scratchFailureMessage('dispose', dir, error));
      }
    },
  };
}
