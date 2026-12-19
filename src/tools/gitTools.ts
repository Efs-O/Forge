/**
 * Git tools that change the repository: branch, checkout, stage, commit.
 *
 * Split from the read-only tools in `gitReadTools.ts` — every tool here is
 * confirmation-gated, and keeping them together makes that boundary visible.
 */

import type { RegisteredTool } from './ToolRegistry';
import * as path from 'path';
import { defaultWorkspaceRoot } from '../util/WorkspacePaths';
import { describeRestoreCard } from './restoreFolderCounts';
import { workFolderPathRefusal } from './workFolderWriteGuard';
import {
  readLiveGitStatus,
  resolveGitPath,
  resolveGitRequest,
  repoRelative,
  runGit,
  type GitRepoHandle,
} from './gitRepo';
import { optionalStringArg, optionalStringArrayArg, stringArg, stringArrayArg } from './toolArgs';
import { foldDrivePath } from '../util/drivePath';

const cwdParameter = {
  type: 'string',
  description:
    'Directory (or file) that selects the repository: absolute, or relative to the workspace root. Required when multiple repositories are open; the repo you are working in may be nested inside the workspace.',
} as const;

function workFolderGitRefusal(args: Record<string, unknown>): string | undefined {
  const rawCwd = typeof args['cwd'] === 'string' ? args['cwd'] : undefined;
  const cwd = rawCwd?.trim();
  const root = defaultWorkspaceRoot();
  // Fold the Git Bash spelling before resolving, exactly as `resolveGitRequest`
  // does for the write itself: `path.resolve(root, '/n/x')` answers `<root-drive>:\n\x`,
  // which is inside neither the window root nor the work folder, so
  // `workFolderPathRefusal` fails open and the write lands in the other agent's
  // folder after all. The fold has to precede the resolve; the guard's own fold
  // of what it is handed cannot undo one.
  const cwdPath = cwd && root ? path.resolve(root, foldDrivePath(cwd)) : undefined;
  if (cwd) {
    const refusal = workFolderPathRefusal(rawCwd ?? '', cwdPath);
    if (refusal) return refusal;
  }
  const paths = args['paths'];
  if (Array.isArray(paths)) {
    for (const candidate of paths) {
      if (typeof candidate !== 'string') continue;
      const trimmed = candidate.trim();
      const resolved = path.resolve(cwdPath ?? root ?? process.cwd(), foldDrivePath(trimmed));
      const refusal = workFolderPathRefusal(candidate, resolved);
      if (refusal) return refusal;
    }
  }
  return undefined;
}

/** Combines branch listing (`git-read`), creation, switching, and safe deletion (`git-write`); `from` is accepted only for `create`. */
export function makeBranchTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'branch',
        description:
          'Manage local git branches: `list` shows local branches (marking the current one), ' +
          '`create` makes a new branch and checks it out, `switch` checks out a branch that ' +
          'already exists, and `delete` removes a merged branch (`git branch -d` only).',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['list', 'create', 'switch', 'delete'],
              description:
                'list shows local branches; create makes the named branch (and checks it out); ' +
                'switch checks out an existing branch; delete removes a merged branch (-d only).',
            },
            name: {
              type: 'string',
              description:
                'The branch to create, check out, or delete (required for create, switch, and delete).',
            },
            from: {
              type: 'string',
              description:
                'For create only: the starting ref (branch, hash). Optional; it defaults to the current branch.',
            },
            cwd: cwdParameter,
          },
          required: ['action'],
          additionalProperties: false,
        },
      },
    },
    // Every action, `list` included, needs only `git-write`, as before `list` existed:
    // a git-read base would block create/switch/delete under read:false/write:true.
    permission: 'git-write',
    refuseBeforeApproval: (args) => {
      const refusal = workFolderGitRefusal(args);
      return refusal ? `Error: ${refusal}` : undefined;
    },
    handler: async (args) => {
      const refusal = workFolderGitRefusal(args);
      if (refusal) throw new Error(refusal);
      const action = args['action'];
      if (action !== 'list' && action !== 'create' && action !== 'switch' && action !== 'delete') {
        throw new Error(
          `branch: action must be list, create, switch, or delete (got ${JSON.stringify(action)}).`,
        );
      }
      const { repo } = await resolveGitRequest('branch', optionalStringArg(args, 'cwd', 'branch'));
      const from = optionalStringArg(args, 'from', 'branch');
      if (action === 'list') {
        if (from !== undefined) {
          throw new Error('branch: from is only valid with action "create".');
        }
        const raw = await runGit(repo, ['branch', '--no-color']);
        const trimmed = raw.trimEnd();
        return trimmed.length > 0 ? trimmed : 'No local branches.';
      }
      if (args['name'] === undefined) {
        throw new Error(`branch: action '${action}' needs name`);
      }
      const name = validateBranchName('branch', stringArg(args, 'name', 'branch'));
      if (action === 'create') {
        if (from !== undefined) validateStartPoint(from);
        // `-b` makes <name> a branch by definition, and the trailing `--` with no
        // pathspec after it stops <from> being read as a file to restore.
        await runGit(repo, ['checkout', '-b', name, ...(from ? [from] : []), '--']);
        return `Branch created: ${name}`;
      }
      if (from !== undefined) {
        throw new Error('branch: from is only valid with action "create".');
      }
      if (action === 'switch') {
        // The trailing `--` with nothing after it forces <name> to be read as a
        // revision. Without it, `git checkout <name>` restores a *file* of that
        // name from the index if one exists — silently discarding the user's
        // edits instead of switching branch.
        await runGit(repo, ['checkout', name, '--']);
        return `Switched to ${name}`;
      }
      return deleteLocalBranch(repo, name);
    },
  };
}

async function deleteLocalBranch(repo: GitRepoHandle, name: string): Promise<string> {
  try {
    await runGit(repo, ['branch', '-d', name]);
    return `Deleted branch: ${name}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/cannot delete branch .+ (?:checked out|used by worktree) at/iu.test(message)) {
      throw new Error(
        `branch: cannot delete branch "${name}" while it is checked out. Use action "switch" to move to another branch first.`,
      );
    }
    if (/not fully merged/iu.test(message)) {
      throw new Error(`${message.trimEnd()}\nMerge it first, or ask the owner.`);
    }
    throw error;
  }
}

// ── stage ──────────────────────────────────────────────────────────────────────

export function makeStageTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'stage',
        description:
          'Stage one or more files for commit. All paths must belong to the same repository; the repository is inferred from the paths.',
        parameters: {
          type: 'object',
          properties: {
            paths: {
              type: 'array',
              items: { type: 'string' },
              description:
                'File paths. Absolute, or relative: with cwd, relative to cwd, and a path that already starts with cwd is read from the workspace root.',
            },
            cwd: {
              type: 'string',
              description:
                'Directory of the repository: absolute, or relative to the workspace root. Relative paths resolve from it. Omit it to resolve paths from the workspace root.',
            },
          },
          required: ['paths'],
          additionalProperties: false,
        },
      },
    },
    permission: 'git-write',
    refuseBeforeApproval: (args) => {
      const refusal = workFolderGitRefusal(args);
      return refusal ? `Error: ${refusal}` : undefined;
    },
    handler: async (args) => {
      const refusal = workFolderGitRefusal(args);
      if (refusal) throw new Error(refusal);
      const requestedPaths = stringArrayArg(args, 'paths', 'stage');
      if (requestedPaths.length === 0) throw new Error('git_stage: at least one path is required');
      const cwd = optionalStringArg(args, 'cwd', 'stage');
      const { repo, paths: resolvedPaths } = await resolveGitRequest('stage', cwd, requestedPaths);
      const relativePaths = resolvedPaths.map((filePath) => repoRelative(repo, filePath));
      await runGit(repo, ['add', '--', ...relativePaths]);

      const requested = new Set(relativePaths.map(normalizeGitPath));
      const staged = (await readLiveGitStatus(repo)).filter(
        (entry) =>
          entry.index !== ' ' &&
          (requested.has(normalizeGitPath(entry.path)) ||
            (entry.originalPath !== undefined &&
              requested.has(normalizeGitPath(entry.originalPath)))),
      );
      if (!staged.length) return `No changes staged: ${requestedPaths.join(', ')}`;
      // Naming the kind, not just the path: `Staged: CHANGES.md` read as an
      // edit when it was in fact a deletion, and the commit message written
      // from it said so.
      return `Staged: ${staged
        .map((entry) => {
          const requestedIndex = relativePaths.findIndex(
            (filePath) =>
              normalizeGitPath(filePath) === normalizeGitPath(entry.path) ||
              (entry.originalPath !== undefined &&
                normalizeGitPath(filePath) === normalizeGitPath(entry.originalPath)),
          );
          const displayPath = requestedPaths[requestedIndex] ?? entry.path;
          return `${displayPath} (${describeIndexState(entry.index)})`;
        })
        .join(', ')}`;
    },
  };
}

// ── restore_file ───────────────────────────────────────────────────────────────

/** Confirmation-gated counterpart to `git checkout <ref> -- <path>`; it restores tracked files while the raw command remains refused because it can overwrite uncommitted work. */
export function makeRestoreFileTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'restore_file',
        description:
          'Restore files to their committed content from a git ref (HEAD by default), ' +
          'recreating them if they were deleted. Use this to undo an unwanted delete_file ' +
          'or edit on a tracked path. A folder path restores every tracked file under it in ' +
          'one call. Any uncommitted changes to these paths are overwritten.',
        parameters: {
          type: 'object',
          properties: {
            paths: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Files or folders, several in one call. A folder restores every tracked file ' +
                'under it. Absolute, or relative: with cwd, relative to cwd, and a path that ' +
                'already starts with cwd is read from the workspace root.',
            },
            ref: {
              type: 'string',
              description:
                'Commit, branch, or tag to restore from. Defaults to HEAD. Use HEAD~1 to ' +
                'recover a file the most recent commit deleted.',
            },
            cwd: {
              type: 'string',
              description:
                'Directory of the repository: absolute, or relative to the workspace root. Relative paths resolve from it. Omit it to resolve paths from the workspace root.',
            },
          },
          required: ['paths'],
          additionalProperties: false,
        },
      },
    },
    permission: 'write',
    mutation: {
      paths: (args) => {
        const cwd = typeof args['cwd'] === 'string' ? args['cwd'] : undefined;
        const paths = Array.isArray(args['paths'])
          ? args['paths'].filter((entry): entry is string => typeof entry === 'string')
          : [];
        return paths.map((filePath) => resolveGitPath(filePath, cwd));
      },
      showDiff: true,
    },
    approval: (args) => {
      const paths = optionalStringArrayArg(args, 'paths', 'restore_file') ?? [];
      const ref = typeof args['ref'] === 'string' ? args['ref'] : 'HEAD';
      const cwd = typeof args['cwd'] === 'string' ? args['cwd'] : undefined;
      const card = describeRestoreCard(ref, paths, cwd);
      return {
        // `mutation.paths` snapshots these paths before the write, so Undo already
        // brings back the uncommitted edits this overwrite replaces.
        cardTextOnly: true,
        detail: card.detail,
        // A folder can carry hundreds of files, so Clanker asks the owner when
        // there is something to lose: modifications the restore discards, or no
        // counts at all. A folder whose tracked files are clean or deleted only
        // resurrects them, so it goes through — which is the round that stalled
        // lanes with a card that protected nothing.
        ...(card.folder && (card.modifiedCount === undefined || card.modifiedCount > 0)
          ? { clankerStop: true }
          : {}),
      };
    },
    handler: async (args) => {
      const requestedPaths = stringArrayArg(args, 'paths', 'restore_file');
      const cwd = optionalStringArg(args, 'cwd', 'restore_file');
      if (requestedPaths.length === 0) {
        throw new Error('restore_file: at least one path is required');
      }
      const ref = validateRef(
        'restore_file',
        optionalStringArg(args, 'ref', 'restore_file') ?? 'HEAD',
      );
      const { repo, paths: resolvedPaths } = await resolveGitRequest(
        'restore_file',
        cwd,
        requestedPaths,
      );
      const relativePaths = resolvedPaths.map((filePath) => repoRelative(repo, filePath));
      const replaced = (await readLiveGitStatus(repo, relativePaths))
        .filter((entry) => entry.index !== '?' && entry.index !== '!')
        .map((entry) => entry.path);
      await runGit(repo, ['checkout', ref, '--', ...relativePaths]);
      return restoreResultText(ref, relativePaths, replaced);
    },
  };
}

/** Reports replaced uncommitted changes explicitly; per-turn checkpoint Undo is the recovery path. */
export function restoreResultText(
  ref: string,
  paths: readonly string[],
  replaced: readonly string[],
): string {
  const forward = (value: string): string => value.replace(/\\/gu, '/');
  const restored = `Restored from ${ref}: ${paths.map(forward).join(', ')}`;
  if (replaced.length === 0) return restored;
  return (
    `${restored}
These had uncommitted changes, now replaced: ${replaced.map(forward).join(', ')}. ` +
    'If they were not yours, tell the user: Undo brings them back.'
  );
}

// ── commit ─────────────────────────────────────────────────────────────────────

export function makeCommitTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'commit',
        description:
          'Create a git commit with the given message, or amend the previous one. ' +
          'Amending is refused once the commit has reached a remote.',
        parameters: {
          type: 'object',
          properties: {
            message: { type: 'string', description: 'Commit message.' },
            amend: {
              type: 'boolean',
              description:
                'If true, replace the previous commit instead of adding one, rewriting it ' +
                'with the staged changes and this message. Default false.',
            },
            cwd: cwdParameter,
          },
          required: ['message'],
          additionalProperties: false,
        },
      },
    },
    permission: 'git-write',
    refuseBeforeApproval: (args) => {
      const refusal = workFolderGitRefusal(args);
      return refusal ? `Error: ${refusal}` : undefined;
    },
    handler: async (args) => {
      const refusal = workFolderGitRefusal(args);
      if (refusal) throw new Error(refusal);
      const cwd = optionalStringArg(args, 'cwd', 'commit');
      const { repo } = await resolveGitRequest('commit', cwd);
      const message = stringArg(args, 'message', 'commit');
      const amend = args['amend'] === true;
      const staged = (await readLiveGitStatus(repo)).some(
        (entry) => entry.index !== ' ' && entry.index !== '?',
      );
      // An amend with an empty index is legitimate — it rewrites the message
      // alone — so the "nothing is staged" guard applies to new commits only.
      if (!staged && !amend) {
        throw new Error(
          `git commit failed in repository "${repo.root}": nothing is staged. ` +
            'Call stage with the paths to commit first, or git_read with operation "status" to see what changed.',
        );
      }
      if (amend) await refuseAmendOfPublishedCommit(repo);
      await runGit(repo, ['commit', ...(amend ? ['--amend'] : []), '-m', message]);
      return `${amend ? 'Amended' : 'Committed'}: ${message}`;
    },
  };
}

/**
 * Rewriting a commit someone else may already have fetched is the user's call,
 * not the agent's — every collaborator who has it must then recover by hand.
 * A commit still only in the local branch has no such cost.
 */
async function refuseAmendOfPublishedCommit(repo: GitRepoHandle): Promise<void> {
  let remoteBranches: string;
  try {
    remoteBranches = await runGit(repo, ['branch', '-r', '--contains', 'HEAD']);
  } catch {
    // No commits yet, or no remotes configured: nothing has been published, so
    // there is nothing to protect.
    return;
  }
  const containing = remoteBranches
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (!containing.length) return;
  throw new Error(
    `commit: refusing to amend — HEAD is already on ${containing.join(', ')}. ` +
      'Amending a pushed commit rewrites published history; make a new commit instead, ' +
      'or ask the user to rewrite and force-push themselves.',
  );
}

/** Refuses option-looking or control-character branch names; git's `check-ref-format` handles the remaining ref syntax. */
function validateBranchName(tool: string, name: string): string {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new Error(`${tool}: branch name must be a non-empty string`);
  }
  if (name.startsWith('-')) {
    throw new Error(`${tool}: branch name "${name}" is not valid (it looks like an option)`);
  }
  if (hasControlCharacter(name)) {
    throw new Error(`${tool}: branch name must not contain control characters`);
  }
  return name;
}

/** Checked by code point rather than by regex: a control character in a regex
 *  literal is itself an eslint error, and the intent is clearer this way. */
function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validateStartPoint(from: string): void {
  validateRef('branch', from, 'start point');
}

/**
 * Reject a ref git would reinterpret as an option or that cannot be one.
 *
 * Everything subtler is left to git, whose own error names the actual problem
 * better than a re-derived check would.
 */
function validateRef(tool: string, ref: string, label = 'ref'): string {
  if (typeof ref !== 'string' || ref.trim() === '') {
    throw new Error(`${tool}: ${label} must be a non-empty ref`);
  }
  if (ref.startsWith('-')) {
    throw new Error(`${tool}: ${label} "${ref}" is not valid (it looks like an option)`);
  }
  if (hasControlCharacter(ref)) {
    throw new Error(`${tool}: ${label} must not contain control characters`);
  }
  return ref;
}

/** Porcelain v1's index column, in words. */
function describeIndexState(index: string): string {
  switch (index) {
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'M':
      return 'modified';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'T':
      return 'type changed';
    default:
      return `index state "${index}"`;
  }
}

function normalizeGitPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
