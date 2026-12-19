import type { RegisteredTool } from './ToolRegistry';
import type { ForgeConfig } from '../config/types';
import * as fs from 'fs';
import * as path from 'path';
import {
  secretApprovalKeyFor,
  secretCardReason,
  secretDeclineHint,
  secretPatternForArgument,
  secretPatternForTaint,
} from './secretPaths';
import { defaultWorkspaceRoot, resolveWorkspacePath } from '../util/WorkspacePaths';
import { foldDrivePath } from '../util/drivePath';
import { capShellOutput } from './shellOutput';
import { DEFAULT_TOOL_OUTPUT_LIMITS } from './toolOutputLimits';
import { repoRelative, resolveGitRequest, runGit, type GitRepoHandle } from './gitRepo';
import { canonicalPath, GitDiscoveryError, resolveFilePath } from './gitDiscovery';
import { gitShowArgs } from './gitLog';
import {
  makeGitBlameTool,
  makeGitDiffTool,
  makeGitLogTool,
  makeGitShowTool,
  makeGitStatusTool,
} from './gitReadTools';

type Operation = 'status' | 'log' | 'diff' | 'blame' | 'show';

const handlers: Record<Operation, RegisteredTool['handler']> = {
  status: makeGitStatusTool().handler,
  log: makeGitLogTool().handler,
  diff: makeGitDiffTool().handler,
  blame: makeGitBlameTool().handler,
  show: makeGitShowTool().handler,
};

function requireParams(operation: Operation, args: Record<string, unknown>): void {
  const needed = operation === 'blame' ? ['path'] : operation === 'show' ? ['ref'] : [];
  const missing = needed.filter((key) => args[key] === undefined || args[key] === null);
  if (missing.length)
    throw new Error(`git_read operation "${operation}" needs ${missing.join(', ')}`);
}

async function statusBranchLine(args: Record<string, unknown>): Promise<string> {
  const cwd = typeof args['cwd'] === 'string' ? args['cwd'] : undefined;
  const { repo } = await resolveGitRequest('git_read', cwd);
  const header = (await runGit(repo, ['status', '--porcelain=v1', '--branch'])).split(
    /\r?\n/u,
    1,
  )[0];
  if (!header?.startsWith('## ')) {
    throw new Error('git_read status failed: Git returned no porcelain branch header');
  }

  const branch = header.slice(3);
  if (branch.startsWith('HEAD ')) {
    const shortSha = (await runGit(repo, ['rev-parse', '--short', 'HEAD'])).trim();
    if (!/^[0-9a-f]+$/iu.test(shortSha)) {
      throw new Error('git_read status failed: Git returned no short HEAD hash');
    }
    return `HEAD detached at ${shortSha}.`;
  }

  const unbornPrefix = 'No commits yet on ';
  const branchName = (
    branch.startsWith(unbornPrefix) ? branch.slice(unbornPrefix.length) : branch
  ).split('...', 1)[0];
  if (!branchName) throw new Error('git_read status failed: Git returned an empty branch name');
  return `On branch ${branchName}.`;
}

function isOperation(op: unknown): op is Operation {
  return typeof op === 'string' && Object.hasOwn(handlers, op);
}

type GitReadDeps = {
  exfilTaint?: import('./exfilTaint').ExfilTaintStore;
  getConfig?: () => ForgeConfig;
  home?: string;
  platform?: NodeJS.Platform;
};

/** The paths this call could print the contents of. `ref` accepts the
 *  `ref:path` form, and `path` limits a `diff` or a `blame`, so all three are
 *  reads of that file; `status` and `log` name paths without printing their
 *  contents, and take neither of these arguments. */
function gitContentPaths(args: Record<string, unknown>): string[] {
  const ref = typeof args['ref'] === 'string' ? args['ref'] : '';
  const refPath = ref.includes(':') ? stagePrefixedPath(ref.slice(ref.indexOf(':') + 1)) : '';
  return [typeof args['path'] === 'string' ? args['path'] : '', refPath].filter(
    (value) => value.length > 0,
  );
}

/** `:0:path`, `:1:path` and `:2:path` are the index stages, so the file that
 *  `git show :0:.env` prints is `.env`, not `0:.env` — the stage number would
 *  match no secret rule (BL-079). */
function stagePrefixedPath(refPath: string): string {
  const stage = /^\d+:(.+)$/u.exec(refPath);
  return stage ? stage[1] : refPath;
}

/** `--name-only -z` output as paths: NUL-separated, so a name with a newline,
 *  or one git quoted as `"\303\251/.env"`, comes through intact (BL-079). */
async function listPrintedNames(repo: GitRepoHandle, args: readonly string[]): Promise<string[]> {
  const out = await runGit(repo, args);
  return out.split('\0').filter((name) => name.length > 0);
}

/** True when a `diff` `path` is a directory: its pathspec prints every file
 *  under it, so the names have to be listed rather than taken on trust (BL-079).
 *  Takes the path already resolved, because `path` is relative to `cwd`, not to
 *  the workspace root. */
function pathIsDirectory(absolutePath: string): boolean {
  try {
    return fs.statSync(absolutePath).isDirectory();
  } catch {
    return false;
  }
}

/** Where the handler will look for a `diff` `path`: with `cwd`, relative to the
 *  folder `cwd` selects, exactly as the parameter says; without `cwd`, the
 *  workspace-relative answer the file tools give. Resolved here rather than
 *  through `resolveGitRequest`, because that one answers a relative path from the
 *  workspace root and refuses when no folder is open — and a `path` outside every
 *  repository still needs the card the arguments alone give (BL-079). Answers
 *  `undefined` when nothing can say where the path is. */
function diffPathTarget(filePath: string, cwd?: string): string | undefined {
  try {
    return cwd === undefined
      ? resolveWorkspacePath(filePath)
      : path.resolve(resolveFilePath(foldDrivePath(cwd)), filePath);
  } catch {
    return undefined;
  }
}

/** What a call prints the contents of: the files to check, plus whether contents
 *  print that no rule can name (a bare blob sha, whose "names" are its own lines). */
type PrintedCandidates = { paths: string[]; unnamedContents: boolean };

/** The `diff` case (BL-079): `diff` with no `path` runs over the whole tree, and
 *  a `diff` limited to a directory runs over that directory, so neither can be
 *  answered from the arguments — the names have to be listed. A `diff` limited to
 *  one file prints that file alone, and the arguments already say which. */
async function diffPrintedCandidates(
  args: Record<string, unknown>,
  direct: string[],
  cwd: string | undefined,
): Promise<PrintedCandidates> {
  const filePath = typeof args['path'] === 'string' ? args['path'] : undefined;
  const absolute = filePath === undefined ? undefined : diffPathTarget(filePath, cwd);
  // An unresolvable `path` is treated as the file it names, which is the answer
  // this gate gave before it could list anything.
  if (filePath !== undefined && (absolute === undefined || !pathIsDirectory(absolute)))
    return { paths: direct, unnamedContents: false };
  // The repository the diff runs in, chosen the way the handler chooses it. `path`
  // joins that choice only when nothing else selects a repository; with `cwd` it
  // stays out, so a path outside every repository cannot stop the gate answering.
  const { repo } = await resolveGitRequest(
    'git_read',
    cwd,
    cwd === undefined && filePath !== undefined ? [filePath] : [],
  );
  // The handler's own pathspec, so the listing covers what the diff prints. A
  // `path` that is the repository root has no relative form, and git refuses
  // `-- ''`, so the root goes to git as `.`.
  const pathspec = absolute === undefined ? [] : ['--', repoRelative(repo, absolute) || '.'];
  const names = await listPrintedNames(repo, [
    'diff',
    '--name-only',
    '-z',
    // A rename prints the old file's lines too, and only the new name would
    // be listed without this.
    '--no-renames',
    ...(args['staged'] === true ? ['--staged'] : []),
    ...pathspec,
  ]);
  return {
    paths: [...direct, ...names.map((name) => path.join(repo.root, name))],
    unnamedContents: false,
  };
}

/** The `show` case (BL-079): `show <commit>` prints that commit's whole diff, so
 *  the files it touches have to be listed. A `ref:path` read prints one file the
 *  arguments already name. */
async function showPrintedCandidates(
  args: Record<string, unknown>,
  direct: string[],
  cwd: string | undefined,
): Promise<PrintedCandidates> {
  // The handler's own validation, so an option-shaped ref cannot reach git
  // from the gate at all: `git show --name-only --format= --output=x.txt`
  // writes a file, and the handler's refusal would come too late.
  let ref = '';
  try {
    ref = gitShowArgs(args['ref'])[1];
  } catch {
    return { paths: direct, unnamedContents: false }; // the handler reports it
  }
  // `:/msg` and `HEAD^{/text}` look like `ref:path` but are commit searches
  // that print a whole diff.
  const commitSearch = ref.startsWith(':/') || ref.includes('^{/');
  if (!commitSearch && ref.includes(':')) return { paths: direct, unnamedContents: false };
  const { repo } = await resolveGitRequest('git_read', cwd);
  // `cat-file` reads object names only, so a commit search (`:/msg`,
  // `HEAD^{/text}`) has to be resolved by `rev-parse` first. A plain path
  // (`git show package.json`) is no revision at all, and there the file the
  // ref names is the only thing that can print.
  let sha = '';
  try {
    sha = (await runGit(repo, ['rev-parse', '--verify', ref])).trim();
  } catch {
    const asPath = path.resolve(repo.root, ref);
    return fs.existsSync(asPath)
      ? { paths: [...direct, asPath], unnamedContents: false }
      : { paths: direct, unnamedContents: false }; // the handler reports the bad ref
  }
  if ((await runGit(repo, ['cat-file', '-t', sha])).trim() === 'blob') {
    // `git show <blob-sha>` prints contents and names no file, so no rule can
    // match it and the owner has to answer.
    return { paths: direct, unnamedContents: true };
  }
  // A tag's own message would otherwise come out in the "names"; resolving to
  // the commit first leaves only the diff's files.
  let commit = '';
  try {
    commit = (await runGit(repo, ['rev-parse', '--verify', `${sha}^{commit}`])).trim();
  } catch {
    // A tree prints its entries, not their contents, so there is no file of
    // this call's to ask about.
    return { paths: direct, unnamedContents: false };
  }
  const names = await listPrintedNames(repo, [
    'show',
    '--name-only',
    '--format=',
    '--no-renames',
    '-z',
    commit,
  ]);
  return {
    paths: [...direct, ...names.map((name) => path.join(repo.root, name))],
    unnamedContents: false,
  };
}

/** Everything this call prints the contents of (BL-079), as absolute paths: the
 *  files the arguments name, plus the files git says the call will print. */
async function gitPrintedCandidates(args: Record<string, unknown>): Promise<PrintedCandidates> {
  const operation = args['operation'];
  const direct = gitContentPaths(args);
  const cwd = typeof args['cwd'] === 'string' ? args['cwd'] : undefined;
  try {
    if (operation === 'diff') return await diffPrintedCandidates(args, direct, cwd);
    if (operation === 'show') return await showPrintedCandidates(args, direct, cwd);
  } catch (error) {
    // No repository here: the handler answers with its own error, and the
    // arguments alone are all the gate can see. Any other failure of the
    // listing is real, and passing the call through would fail open (BL-079).
    if (error instanceof GitDiscoveryError && error.kind === 'invalid-location')
      return { paths: direct, unnamedContents: false };
    throw error;
  }
  // `status` and `log` print names only.
  return { paths: direct, unnamedContents: false };
}

const UNNAMED_CONTENTS_DETAIL = 'This prints a file’s contents and git cannot name the file.';

/** The spelling the owner's `permissions.secret_paths_allow` entry is written
 *  against (BL-079). The allow list excuses a path only when the spelling it is
 *  handed equals an entry or resolves onto one, so a file that
 *  `git diff --name-only` lists as an absolute path re-asks for the very `.env`
 *  the owner allowed. Inside the workspace, ask about the path as an agent would
 *  type it; outside it, keep the absolute path, which no relative exception can
 *  name. Both sides go through `canonicalPath` first: the workspace root can
 *  reach a tool as its 8.3 short form (`C:\Users\EFSOOF~1\…`) while git answers
 *  the long one, and a raw comparison reads the same file as outside the
 *  workspace. */
function allowListSpelling(filePath: string): string {
  const root = defaultWorkspaceRoot();
  if (!root) return filePath;
  const relative = path.relative(canonicalPath(root), canonicalPath(filePath));
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative)
    ? relative
    : filePath;
}

async function gitReadApproval(deps: GitReadDeps, args: Record<string, unknown>) {
  const secretPatternOf = (candidate: string): string | undefined =>
    secretPatternForArgument(candidate, deps.getConfig?.(), resolveWorkspacePath, deps);
  const { paths, unnamedContents } = await gitPrintedCandidates(args);
  const secretReads = [...new Set(paths.map(allowListSpelling))].filter(
    (candidate) => secretPatternOf(candidate) !== undefined,
  );
  if (secretReads.length === 0) {
    if (!unnamedContents) return undefined;
    return {
      detail: `${String(args['ref'] ?? '')}\n${UNNAMED_CONTENTS_DETAIL}`,
      dangerous: true,
      gateKind: 'ownerGate' as const,
      cardReason: 'prints contents whose file git does not name',
      declineHint:
        'Pass the ref:path form (for example, HEAD~1:src/.env) so the gate can see which file the contents are.',
    };
  }
  const candidate = secretReads[0];
  const pattern = secretPatternOf(candidate);
  if (pattern === undefined) return undefined;
  // The same rule as `read_file`: one file is a key, two files are not, because a
  // rule for the first would leave the second printing its contents unasked.
  const approvalKey =
    secretReads.length === 1
      ? secretApprovalKeyFor(candidate, resolveWorkspacePath, deps)
      : undefined;
  return {
    detail: `${candidate}\nMatched secret path rule: ${pattern}`,
    dangerous: true,
    gateKind: 'ownerGate' as const,
    cardReason: secretCardReason(pattern),
    declineHint: secretDeclineHint(pattern),
    ...(approvalKey ? { approvalKey } : {}),
  };
}

async function runGitRead(
  deps: GitReadDeps,
  args: Record<string, unknown>,
  context: Parameters<RegisteredTool['handler']>[1],
): Promise<Awaited<ReturnType<RegisteredTool['handler']>>> {
  const operation = args['operation'];
  if (!isOperation(operation)) {
    throw new Error(`git_read: unknown operation "${String(operation)}".`);
  }
  requireParams(operation, args);
  const result = await handlers[operation](args, context);
  if (typeof result !== 'string') return result;
  const output = operation === 'status' ? `${await statusBranchLine(args)}\n${result}` : result;
  const inlineLimit =
    context?.outputLimits?.shellInlineChars ?? DEFAULT_TOOL_OUTPUT_LIMITS.shellInlineChars;
  if (operation === 'blame' && output.length > inlineLimit) {
    throw new Error(
      `git_read blame: output exceeds the ${inlineLimit}-character inline limit. ` +
        'Request a smaller range with start_line and end_line (for example, start_line: 1, end_line: 20). ' +
        'No blame lines were returned; use git_read log for commit history.',
    );
  }
  // A whole-repo diff or show can be megabytes: keep head and tail, spill the rest.
  const capped = await capShellOutput(
    output,
    context?.conversationId ?? 'unknown',
    context?.toolCallId ?? 'unknown',
    inlineLimit,
  );
  // A secret printed here is a secret this chat has read, allow-listed or
  // not: `git show HEAD:.env` of a path the owner put in
  // `permissions.secret_paths_allow` gets no card, and without the flag its
  // next fetch would leave the machine as if nothing had been read. The same
  // candidates the card was judged on, so an unpathed diff or a commit show
  // that printed `.env` marks the chat too (BL-079).
  let printedPaths: string[];
  try {
    printedPaths = (await gitPrintedCandidates(args)).paths;
  } catch {
    // The handler already answered; a listing failure here must not lose the
    // mark, so fall back to the paths the call named.
    printedPaths = gitContentPaths(args);
  }
  const secretPath = printedPaths
    .map((candidate) => ({
      candidate,
      pattern: secretPatternForTaint(candidate, deps.getConfig?.(), resolveWorkspacePath, deps),
    }))
    .find((entry) => entry.pattern);
  if (secretPath) {
    (context?.exfilTaint ?? deps.exfilTaint)?.markConversationReadSecret(
      context?.conversationId,
      secretPath.pattern,
      secretPath.candidate,
    );
  }
  return capped.text;
}

export function makeGitReadTool(deps: GitReadDeps = {}): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'git_read',
        description: [
          'Run one read-only git operation.',
          'status: Show working tree and index status (modified, added, deleted files). Includes the current branch. (needs: cwd?)',
          'log: Show recent commit log. (needs: cwd?, max_entries?, branch?, path?)',
          'diff: Show diff of working tree or staged changes. (needs: cwd?, path?, staged?)',
          'blame: Show git blame for a file. Default is one line per source line ("<sha> <author> <YYYY-MM-DD> <line>: <text>", or "not committed <line>: <text>" for a line no commit has); oversized answers are refused, not truncated. (needs: cwd?, path, start_line?, end_line?, verbose?)',
          'show: Show a commit or object (git show <ref>). The ref accepts the <ref>:<path> form, so "HEAD~1:src/app.ts" prints that file as it was in the previous commit — the way to read a past version of a file without checking anything out. (needs: cwd?, ref)',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            operation: {
              type: 'string',
              enum: ['status', 'log', 'diff', 'blame', 'show'],
              description: 'Which read-only git operation to run.',
            },
            cwd: {
              type: 'string',
              description:
                'Directory (or file) that selects the repository: absolute, or relative to the workspace root. Required when multiple repositories are open; the repo you are working in may be nested inside the workspace.',
            },
            ref: {
              type: 'string',
              description:
                'Commit hash, tag, or ref to show. Append :<path> to show one file at that ref, e.g. "HEAD~1:src/app.ts" or "main:package.json".',
            },
            path: {
              type: 'string',
              description:
                'blame: the file. diff: limits the diff to this file; optional. Absolute, or relative: with cwd, relative to cwd, and a path that already starts with cwd is read from the workspace root.',
            },
            max_entries: { type: 'integer', description: 'Max commits to return. Default 20.' },
            branch: { type: 'string', description: 'Branch or ref to log. Optional.' },
            staged: { type: 'boolean', description: 'If true, show staged diff. Default false.' },
            start_line: {
              type: 'integer',
              minimum: 1,
              description: 'blame: first line (1-based).',
            },
            end_line: {
              type: 'integer',
              minimum: 1,
              description: 'blame: last line, inclusive.',
            },
            verbose: {
              type: 'boolean',
              description:
                'blame: if true, return the full per-line header blocks (author, committer, ' +
                'summary and filename for every blamed line). Default false gives one line per ' +
                'source line: "<sha> <author> <YYYY-MM-DD> <line>: <text>", or "not committed ' +
                '<line>: <text>" for a line no commit has.',
            },
          },
          required: ['operation'],
          additionalProperties: false,
        },
      },
    },
    permission: 'git-read',
    approval: (args) => gitReadApproval(deps, args),
    handler: (args, context) => runGitRead(deps, args, context),
  };
}
