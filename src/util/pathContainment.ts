import * as path from 'path';

/** Lexically checks whether a resolved candidate is at or below a root.
 * Match `..` as a path segment, not a prefix; this check does not follow
 * symlinks, so security boundaries must use realpath-resolved values.
 */
export function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  if (relative === '') return true;
  if (path.isAbsolute(relative)) return false;
  return relative !== '..' && !relative.startsWith(`..${path.sep}`);
}
