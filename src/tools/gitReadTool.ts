import type { RegisteredTool } from './ToolRegistry';
import type { ForgeConfig } from '../config/types';
import {
  secretApprovalKeyFor,
  secretCardReason,
  secretDeclineHint,
  secretPatternForArgument,
  secretPatternForTaint,
} from './secretPaths';
import { resolveWorkspacePath } from '../util/WorkspacePaths';
import { capShellOutput } from './shellOutput';
import { DEFAULT_TOOL_OUTPUT_LIMITS } from './toolOutputLimits';
import { resolveGitRequest, runGit } from './gitRepo';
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
  const refPath = ref.includes(':') ? ref.slice(ref.indexOf(':') + 1) : '';
  return [typeof args['path'] === 'string' ? args['path'] : '', refPath].filter(
    (value) => value.length > 0,
  );
}

function gitReadApproval(deps: GitReadDeps, args: Record<string, unknown>) {
  const secretPatternOf = (candidate: string): string | undefined =>
    secretPatternForArgument(candidate, deps.getConfig?.(), resolveWorkspacePath, deps);
  const candidates = gitContentPaths(args);
  const secretReads = candidates.filter((candidate) => secretPatternOf(candidate) !== undefined);
  if (secretReads.length === 0) return undefined;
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
  // next fetch would leave the machine as if nothing had been read.
  const secretPath = gitContentPaths(args)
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
          'log: Show recent commit log. (needs: cwd?, max_entries?, branch?)',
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
