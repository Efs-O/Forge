/** Converts POSIX-shell spellings of Windows drive paths before Windows path
 * checks. Leave POSIX paths unchanged on other platforms. Keep this helper
 * independent of VS Code so config and security checks can import it.
 */
import * as path from 'path';

/** Forward-slash input, Windows output: `/n/x` → `N:/x`, `/cygdrive/n/x` →
 *  `N:/x`. Anything that is not a one-letter drive prefix is returned as given,
 *  so `/tmp/build.out` and `/node_modules/x` stay folders. */
export function foldDrivePath(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return value;
  const cygdrive = /^\/cygdrive\/([a-z])(?:\/|$)/iu.exec(value);
  if (cygdrive?.[1]) return `${cygdrive[1].toUpperCase()}:/${value.slice(12)}`;
  const drive = /^\/([a-z])(?:\/|$)/iu.exec(value);
  if (drive?.[1]) return `${drive[1].toUpperCase()}:/${value.slice(3)}`;
  return value;
}

/** Is this already a Windows-shaped absolute path (`X:/…` or `X:\…`)? Kept
 *  beside the fold because the two questions are asked together and answered by
 *  the same OS check. */
export function isWindowsAbsolute(value: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' && /^[a-z]:[\\/]/iu.test(value);
}

/** The path API of the OS being judged, so a Windows-shaped path on a Linux
 *  runner is judged the way Windows judged it. */
export function pathApiFor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}
