import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { errorMessage } from './describeError';
import { isPathInside } from './pathContainment';
import { foldDrivePath } from './drivePath';
import { WorkspacePathMissingError } from './workspacePathMissingError';
import { currentWorkFolder } from './workFolderScope';
import { currentApprovedOutsidePaths } from './approvedOutsideScope';
import { realNearestExistingAncestor } from './realPath';
import { openForgeFileRoots, isPolicyFileOnDisk } from '../tools/ownerPathsOpen';
import { expandLeadingUserToken, normalizePathForMatch } from '../tools/secretPaths';
import { errorCode } from './errorCode';

export interface ResolveWorkspacePathOptions {
  workspaceRoot?: string;
  allowAbsolute?: boolean;
  mustBeInsideWorkspace?: boolean;
  /**
   * Absolute folders outside the workspace that also satisfy
   * `mustBeInsideWorkspace` — config.yaml `extra_file_roots`. Tasks such as a
   * llama.cpp install live in `%LOCALAPPDATA%\Forge`, which no workspace
   * contains; without a sanctioned root the agent improvised `robocopy` to
   * make a folder and left 550 MB of zips it could not delete.
   */
  extraRoots?: readonly string[];
}

export function defaultWorkspaceRoot(): string | undefined {
  return currentWorkFolder() ?? windowWorkspaceRoot();
}

/** The folder opened in VS Code, regardless of the active conversation scope. */
export function windowWorkspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/** Render a file path relative to the active chat's root when scoped. */
export function asRelativePath(
  value: vscode.Uri | string,
  includeWorkspaceFolder?: boolean,
): string {
  const absolute = typeof value === 'string' ? value : value.fsPath;
  const workFolder = currentWorkFolder();
  if (!workFolder) {
    return includeWorkspaceFolder === undefined
      ? vscode.workspace.asRelativePath(value)
      : vscode.workspace.asRelativePath(value, includeWorkspaceFolder);
  }
  if (!isPathInside(workFolder, absolute)) return absolute;
  const relative = path.relative(workFolder, absolute);
  return relative.split(path.sep).join('/');
}

/**
 * Is a resolved path inside the open workspace folder?
 *
 * A separate question from `resolveWorkspacePath`'s `mustBeInsideWorkspace`, and
 * it needs its own answer: that one throws for a path outside the workspace —
 * which is a tool's refusal — while a path in `extra_file_roots` is allowed and
 * still not ordinary. The card rule (`src/sidebar/approval/untrustedExitPolicy.ts`) asks
 * THIS one, because the plan keeps a write outside the workspace exactly as it is
 * today: allowed by the owner's root list, and still needing the owner's approval.
 */
export function pathIsInWorkspace(resolvedPath: string): boolean {
  const root = defaultWorkspaceRoot();
  if (!root) return false;
  return isPathInside(path.normalize(root), foldDrivePath(resolvedPath));
}

export function resolveWorkspacePath(
  filePath: string,
  options: ResolveWorkspacePathOptions = {},
): string {
  const root = options.workspaceRoot ?? defaultWorkspaceRoot();
  // `~`, `$HOME` and `%USERPROFILE%` at the START of a path are how a model spells
  // the home folder. Left alone they resolve against the workspace root, so
  // `~/.forge/jobs` came back "nothing exists there" — a refusal that reads like a
  // fact about the folder. Only a leading token is expanded: a `~` or `$HOME` in
  // the middle of a path is the caller's own directory name, and expanding it
  // there invented a folder that was never typed.
  const input = foldDrivePath(expandLeadingUserToken(filePath));
  if (path.isAbsolute(input) && options.allowAbsolute === false) {
    throw new Error(`Absolute paths are not allowed: ${filePath}`);
  }
  const resolved = path.isAbsolute(input)
    ? path.normalize(input)
    : root
      ? path.resolve(root, input)
      : (() => {
          throw new Error('No workspace folder open; use an explicit absolute path.');
        })();
  const mustBeInsideWorkspace = options.mustBeInsideWorkspace ?? false;
  if (mustBeInsideWorkspace) {
    const configuredExtra = options.extraRoots ?? [];
    const extra = [...configuredExtra, ...currentApprovedOutsidePaths()];
    // The shared matcher, so a built-in root spelled with another case, slash
    // or trailing separator is still kept out of the message.
    const builtIns = new Set(openForgeFileRoots().map((r) => normalizePathForMatch(r)));
    const messageRoots = configuredExtra.filter(
      (root) => !builtIns.has(normalizePathForMatch(root)),
    );
    const inExtra = extra.some((r) => isPathInside(path.normalize(r), resolved));
    const inWorkspace = root !== undefined && isPathInside(path.normalize(root), resolved);
    // The policy file is the one sanctioned exact-file exception beside the open
    // areas: `edit_file` may change an existing copy behind an approval card, so
    // containment admits it like an extra root would. Create and delete never
    // reach here — the owner-only wall refuses them first. The policy check runs
    // only AFTER the workspace test fails, so every ordinary in-workspace path
    // pays no realpath cost.
    if (!inExtra && !inWorkspace && !isPolicyFileOnDisk(resolved)) {
      if (!root) throw new Error('No workspace folder open');
      if (!isPathInside(root, resolved))
        // The audited agent retried one refused folder a dozen times with other
        // spellings and file names, a round each: say the refusal is the folder's.
        throw new Error(
          `Path is outside the workspace: ${filePath}` +
            (messageRoots.length > 0
              ? ` (and outside extra_file_roots: ${messageRoots.join(', ')})`
              : ' (add its folder to extra_file_roots in config.yaml to allow it)') +
            `. Every path under ${path.dirname(resolved)} is refused the same way, whatever ` +
            "the spelling or file name. A folder outside the workspace is the owner's call: do not " +
            'reach it through shell or a script instead. Skip this step, finish the rest of the task, ' +
            'and end your answer with exactly what you needed here (for an edit: the file, the old ' +
            'text and the new text) so the owner can do it or allow the folder.',
        );
    }
  }
  return resolved;
}

export function resolveWorkspaceUri(
  filePath: string,
  options: ResolveWorkspacePathOptions = {},
): vscode.Uri {
  const root = options.workspaceRoot ?? defaultWorkspaceRoot();
  // The expanded form is what decides whether a workspace root is needed: a bare
  // `~` is absolute once expanded, so it must not be refused for want of a folder.
  if (!root && !path.isAbsolute(expandLeadingUserToken(filePath)))
    throw new Error('No workspace folder open.');
  return vscode.Uri.file(resolveWorkspacePath(filePath, options));
}

export interface ResolveRealWorkspacePathOptions {
  /**
   * Allow a target that does not exist yet (a new file or directory). The
   * nearest existing ancestor is real-pathed instead, so a symlink in the
   * parent chain is still caught. Default false: a missing target throws.
   */
  allowMissing?: boolean;
  /** Refuse absolute paths, resolving only against the workspace root. */
  relativeOnly?: boolean;
  /**
   * Absolute folders outside the workspace that also satisfy containment —
   * config.yaml `extra_file_roots`. Passed through to the lexical check and
   * real-pathed here so a symlink that stays inside an extra root is allowed
   * but one that points past it is refused.
   */
  extraRoots?: readonly string[];
}

/** A path inside the window's folder but outside this chat's own work folder
 *  belongs to another agent: refuse it before the real path is consulted. */
function refuseForeignWindowFolder(
  filePath: string,
  root: string | undefined,
  options: ResolveRealWorkspacePathOptions,
): void {
  const workFolder = currentWorkFolder();
  const windowRoot = windowWorkspaceRoot();
  if (!workFolder || !windowRoot) return;
  const lexical = resolveWorkspacePath(filePath, {
    ...(root ? { workspaceRoot: root } : {}),
    allowAbsolute: !(options.relativeOnly ?? false),
  });
  if (isPathInside(windowRoot, lexical) && !isPathInside(workFolder, lexical)) {
    throw windowFolderRefusal(workFolder, filePath);
  }
}

/** The lexical containment check, with the foreign-window refusal that only fires
 *  when this chat has a work folder of its own. */
function lexicalWorkspacePath(
  filePath: string,
  root: string | undefined,
  extra: readonly string[],
  options: ResolveRealWorkspacePathOptions,
): string {
  try {
    return resolveWorkspacePath(filePath, {
      // exactOptionalPropertyTypes: only pass the root when we have one, so an
      // undefined never lands in a `string?` slot.
      ...(root ? { workspaceRoot: root } : {}),
      allowAbsolute: !(options.relativeOnly ?? false),
      mustBeInsideWorkspace: true,
      extraRoots: extra,
    });
  } catch (error) {
    refuseForeignWindowFolder(filePath, root, options);
    throw error;
  }
}

/** The roots resolved for real. A missing extra root contributes nothing: no path
 *  inside it can exist, so it cannot be the destination of an escape. */
async function realRootsOf(root: string | undefined, extra: readonly string[]): Promise<string[]> {
  const realRoots: string[] = [];
  for (const candidate of root ? [root, ...extra] : extra) {
    try {
      realRoots.push(await fs.realpath(candidate));
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') throw err;
    }
  }
  return realRoots;
}

/** The target does not exist yet: walk up to the nearest existing ancestor and
 *  confirm IT stays inside; a symlink in the parent chain surfaces here. The
 *  missing tail is re-appended so the returned path is the real destination. */
async function resolveMissingTarget(
  resolved: string,
  filePath: string,
  insideRealRoot: (candidate: string) => boolean,
  refuseWindowFolder: (realPath: string) => Promise<void>,
): Promise<string> {
  let existing = path.dirname(resolved);
  const suffix: string[] = [path.basename(resolved)];
  while (existing !== path.dirname(existing)) {
    try {
      const realParent = await fs.realpath(existing);
      await refuseWindowFolder(realParent);
      if (!insideRealRoot(realParent)) {
        throw new Error(`Path parent resolves outside the workspace: ${filePath}`);
      }
      return path.join(realParent, ...suffix.reverse());
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') throw err;
      suffix.push(path.basename(existing));
      existing = path.dirname(existing);
    }
  }
  throw new Error(`No existing workspace parent for path: ${filePath}`);
}

async function isDanglingSymlink(target: string): Promise<boolean> {
  let current = target;
  for (;;) {
    try {
      if (!(await fs.lstat(current)).isSymbolicLink()) return false;
      try {
        await fs.realpath(current);
        return false;
      } catch (err) {
        const code = errorCode(err);
        if (code === 'ENOENT' || code === 'ENOTDIR') return true;
        throw err;
      }
    } catch (err) {
      const code = errorCode(err);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      const parent = path.dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  }
}

async function approvedRealRootsFor(approved: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const target of approved) {
    try {
      out.push(await fs.realpath(target));
    } catch (err) {
      const code = errorCode(err);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      if (await isDanglingSymlink(target)) continue;
      out.push(realNearestExistingAncestor(path.dirname(target)));
    }
  }
  return out;
}

/**
 * Realpath-aware workspace containment. `resolveWorkspacePath` is lexical and
 * cannot see a symlink or junction inside the workspace that points outside it
 * — every write tool used to trust it, so `write_file` to `link/evil.txt`
 * (where `link` is a junction to `..`) wrote outside the workspace. This
 * resolves the candidate (or, for a not-yet-created target, its nearest
 * existing ancestor) with `fs.realpath` and re-checks containment against the
 * REAL workspace root and any real extra roots. Returns the real path, which
 * is what the tool should actually write.
 */
export async function resolveRealWorkspacePath(
  filePath: string,
  workspaceRoot?: string,
  options: ResolveRealWorkspacePathOptions = {},
): Promise<string> {
  const root = workspaceRoot ?? defaultWorkspaceRoot();
  const extra = options.extraRoots ?? [];
  const resolved = lexicalWorkspacePath(filePath, root, extra, options);

  // The lexical check passed (workspace or an extra root). Now confirm the REAL
  // path stays there.
  const approvedReal = await approvedRealRootsFor(currentApprovedOutsidePaths());
  const realRoots = [...(await realRootsOf(root, extra)), ...approvedReal];
  const insideRealRoot = (p: string): boolean => realRoots.some((r) => isPathInside(r, p));

  const refuseWindowFolder = async (realPath: string): Promise<void> => {
    const workFolder = currentWorkFolder();
    const windowRoot = windowWorkspaceRoot();
    if (!workFolder || !windowRoot) return;
    const [realWorkFolder, realWindowRoot] = await Promise.all([
      fs.realpath(workFolder),
      fs.realpath(windowRoot),
    ]);
    if (isPathInside(realWindowRoot, realPath) && !isPathInside(realWorkFolder, realPath)) {
      throw windowFolderRefusal(workFolder, filePath);
    }
  };

  try {
    const realCandidate = await fs.realpath(resolved);
    await refuseWindowFolder(realCandidate);
    if (!insideRealRoot(realCandidate) && !isPolicyFileOnDisk(realCandidate)) {
      throw new Error(`Path resolves outside the workspace: ${filePath}`);
    }
    return realCandidate;
  } catch (err) {
    const code = errorCode(err);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
    if (!options.allowMissing) {
      throw new WorkspacePathMissingError(
        filePath,
        code,
        errorMessage(err),
        defaultWorkspaceRoot(),
      );
    }
  }

  return resolveMissingTarget(resolved, filePath, insideRealRoot, refuseWindowFolder);
}

function windowFolderRefusal(workFolder: string, filePath: string): Error {
  return new Error(
    `This chat works in ${workFolder}; ${filePath} is in the window's folder, which belongs to another agent.`,
  );
}
