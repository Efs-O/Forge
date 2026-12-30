import * as fs from 'fs';
import * as path from 'path';
import { isOnWindowsNetworkDrive, NetworkDriveCache } from './windowsNetworkDrives';
import { errorCode } from './errorCode';

/** The mapped-drive set, shared by every check in this process. This is a
 *  deliberate process-wide cache, and it is mutable on purpose: drive letters
 *  are process-wide by nature, and threading one cache through each caller of
 *  realPath would add parameters to five call paths for no gain. It is the one
 *  piece of mutable state this module keeps. The TTL in windowsNetworkDrives.ts
 *  bounds how stale it can be (one `net use` read per minute, not one
 *  subprocess per path check). */
const driveCache = new NetworkDriveCache();

/** Walk up from `resolved` until an existing ancestor can be real-pathed, collecting missing tail segments. */
function walkNearestExistingAncestor(resolved: string): { real: string; tail: string[] } {
  if (isOnWindowsNetworkDrive(resolved, driveCache)) return { real: resolved, tail: [] };
  const tail: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      const real =
        process.platform === 'win32' ? fs.realpathSync.native(current) : fs.realpathSync(current);
      return { real, tail };
    } catch (error) {
      const code = errorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      const parent = path.dirname(current);
      if (parent === current) return { real: resolved, tail: [] };
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Real-path the nearest existing ancestor and re-append the missing tail, so a
 * target that does not exist yet — or has just been deleted — lands on the same
 * spelling the file system uses for it. On Windows `realpathSync.native` also
 * expands 8.3 short names (`ALICES~1`) and follows junctions and symlinks, so
 * the owner-only guard compares real paths as well as text. (see 249415a4)
 *
 * A path on a mapped network drive comes back as given, without touching the
 * share: a dead host would hold this synchronous call for the SMB timeout
 * (`windowsNetworkDrives.ts` says why, and what the cache can get wrong for up
 * to 60 s after a drive is unmapped).
 *
 * Throws only for errors other than a missing path (a permission error, a
 * symlink loop); the caller decides what an uninspectable path means.
 */
export function realPathOfNearestAncestor(resolved: string): string {
  const { real, tail } = walkNearestExistingAncestor(resolved);
  return path.join(real, ...tail);
}

/** Real path of the nearest existing ancestor itself, without re-attaching missing tail segments. */
export function realNearestExistingAncestor(resolved: string): string {
  return walkNearestExistingAncestor(resolved).real;
}

/**
 * The path with symlinks resolved, or as given when it cannot be resolved
 * (missing, unreadable): the caller then has only the lexical comparison. Not
 * thrown, because a 500 here would make forge.sh skip this window entirely,
 * link holder included.
 */
export function realOrSelf(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return target;
  }
}
