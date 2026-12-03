/** Formats a path for tool and turn text, relative to the active workspace when present. */
import * as path from 'path';
import { defaultWorkspaceRoot } from '../util/WorkspacePaths';

/** Use `null` to deliberately keep a path absolute instead of using the active workspace. */
export function displayPath(
  absolutePath: string,
  workspaceRoot: string | null | undefined = defaultWorkspaceRoot(),
): string {
  const relative = workspaceRoot ? path.relative(workspaceRoot, absolutePath) : absolutePath;
  return relative.split(path.sep).join('/');
}
