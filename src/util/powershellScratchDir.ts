import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Gives compiling PowerShell children an owned temp directory so abandoned
 * compiler scratch files do not accumulate in system temp. The caller removes
 * the directory after the child exits; stale directories are pruned on later starts.
 */

/** How long a finished child's scratch folder waits before a later start prunes
 *  it — the backstop for a Forge process that died while its child was running. */
const SCRATCH_STALE_MS = 24 * 60 * 60 * 1000;

/** Remove scratch folders this module left more than a day ago. A live child
 *  writes here as it compiles, so its mtime keeps it alive. */
function pruneStaleScratch(root: string): void {
  const now = Date.now();
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    // Nothing to prune if the root cannot be listed; the caller still gets its folder.
    return;
  }
  for (const name of names) {
    if (!name.startsWith('ps-')) continue;
    const full = path.join(root, name);
    try {
      if (now - fs.statSync(full).mtimeMs > SCRATCH_STALE_MS) {
        fs.rmSync(full, { recursive: true, force: true });
      }
    } catch {
      // Nothing to act on: another window may have removed the folder between the
      // stat and the unlink, or be compiling inside it right now, and the next
      // start's prune picks up whatever survives. This module sits in the
      // `vscode:uninstall` bundle graph, which may not import the logger, so it
      // stays quiet here.
    }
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
 */
export function powershellScratch(
  folderName: string,
  home: string = os.homedir(),
): PowershellScratch {
  let dir: string | undefined;
  try {
    const root = path.join(home, '.forge', folderName);
    fs.mkdirSync(root, { recursive: true });
    pruneStaleScratch(root);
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
      } catch {
        // `force` already covers a folder that is gone; a lock left by a child that
        // has not died yet is released by the 24 h prune. Either way the child is
        // done and the caller has nothing to act on. This module sits in the
        // `vscode:uninstall` bundle graph, which may not import the logger, so the
        // rarer error is not reported either.
      }
    },
  };
}
