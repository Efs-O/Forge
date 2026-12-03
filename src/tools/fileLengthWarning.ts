import * as fs from 'fs';
import * as vscode from 'vscode';
import { globToRegExp, normalizePathForMatch } from './secretPaths';
import { asRelativePath } from '../util/WorkspacePaths';

/** Shared advisory file-length warning for successful content writes; unreadable files get no line and writes are never failed by the warning. */

/** `tools.file_length_warning` as config.yaml states it. Absent means off. `warn_at`
 *  and `max` are schema defaults, so a parsed block always holds them; `globs` is
 *  optional there and can therefore arrive as an explicit `undefined` here. */
export interface FileLengthWarningSettings {
  warn_at: number;
  max: number;
  globs?: readonly string[] | undefined;
}

/** Read live, so editing config.yaml changes the threshold without re-registering the tools. */
export type FileLengthWarningGetter = () => FileLengthWarningSettings | undefined;

/** Lines as `wc -l` counts them: the number of line breaks in the file. A file
 *  whose last line has no break reports one fewer than a text editor shows,
 *  the same conservative direction `wc -l` itself has. The warning is advisory:
 *  a lint that skips blank lines and comments counts fewer, and decides. */
export function countLinesAsWcL(content: string): number {
  let lines = 0;
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] === '\n') lines += 1;
  }
  return lines;
}

/**
 * The warning line for a file just written, or '' when there is nothing to say:
 * no `tools.file_length_warning` block, the file matches no configured glob, or
 * the write left it below `warn_at`.
 */
export function fileLengthWarning(
  writtenPath: string,
  settings: FileLengthWarningSettings | undefined,
): string {
  if (!settings) return '';
  const globs = settings.globs;
  if (globs !== undefined && globs.length === 0) return '';
  if (globs !== undefined && !matchesAnyGlob(writtenPath, globs)) return '';
  let content: string;
  try {
    content = fs.readFileSync(writtenPath, 'utf8');
  } catch {
    // Advisory only: a file we cannot re-read (deleted by another process, a
    // permissions change) must not turn a completed write into a failure.
    return '';
  }
  const lines = countLinesAsWcL(content);
  if (lines > settings.max) {
    return (
      `This file is now ${lines} lines, over the limit ${settings.max} ` +
      '(from tools.file_length_warning); split it at a real seam before continuing.'
    );
  }
  if (lines >= settings.warn_at) {
    return (
      `This file is now ${lines} lines (limit ${settings.max}, from ` +
      'tools.file_length_warning). Plan where to split it before adding more.'
    );
  }
  return '';
}

/** The one append point: `result` plus the warning line, or `result` untouched. */
export function withFileLengthWarning(
  result: string,
  writtenPath: string,
  settings: FileLengthWarningSettings | undefined,
): string {
  const warning = fileLengthWarning(writtenPath, settings);
  return warning ? `${result}\n${warning}` : result;
}

/** Matches configured globs against both absolute and workspace-relative paths; pieces are concatenated so the glob cannot close this comment. */
function matchesAnyGlob(writtenPath: string, globs: readonly string[]): boolean {
  const candidates = [writtenPath, relativeToWorkspace(writtenPath)]
    .map((candidate) => normalizePathForMatch(candidate))
    .filter((candidate) => candidate.length > 0);
  for (const glob of globs) {
    const regex = globToRegExp(normalizePathForMatch(glob));
    if (candidates.some((candidate) => regex.test(candidate))) return true;
  }
  return false;
}

/** Workspace-relative spelling, or '' when there is no open workspace. */
function relativeToWorkspace(writtenPath: string): string {
  try {
    const relative = asRelativePath(vscode.Uri.file(writtenPath), false);
    return relative === writtenPath ? '' : relative;
  } catch {
    // The tool host may have no workspace, or a stub `asRelativePath`; the
    // absolute spelling above already answers this call.
    return '';
  }
}
