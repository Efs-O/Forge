import * as fs from 'fs';
import * as path from 'path';

/** Finds an existing directory when a missing path differs only by spaces
 * replacing separators. Walk from the root, joining missing segments with
 * spaces; return undefined for unchanged paths, files, or unresolved folders.
 */
export function respacedExistingDir(missing: string): string | undefined {
  if (!path.isAbsolute(missing)) return undefined;
  const root = path.parse(missing).root;
  const segments = missing
    .slice(root.length)
    .split(/[\\/]+/u)
    .filter((segment) => segment.length > 0);
  if (segments.length < 2) return undefined;

  let current = root;
  let index = 0;
  while (index < segments.length) {
    const direct = path.join(current, segments[index]!);
    if (fs.existsSync(direct)) {
      current = direct;
      index += 1;
      continue;
    }
    let joined = false;
    for (let take = 2; index + take <= segments.length; take++) {
      const candidate = path.join(current, segments.slice(index, index + take)!.join(' '));
      if (fs.existsSync(candidate)) {
        current = candidate;
        index += take;
        joined = true;
        break;
      }
    }
    if (!joined) return undefined;
  }

  const answer = path.normalize(current);
  // `normalize` keeps a trailing separator, so strip it before comparing: a
  // path that exists is nobody's business, whatever spelling it arrived in.
  if (answer === path.normalize(missing.replace(/[\\/]+$/u, ''))) return undefined;
  try {
    return fs.statSync(answer).isDirectory() ? answer : undefined;
  } catch {
    return undefined;
  }
}
