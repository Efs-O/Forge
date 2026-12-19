/**
 * Read-only git inspection tools: status, log, diff, blame, show.
 *
 * Split from the mutating tools in `gitTools.ts` — these never change the
 * repository, so they carry no confirmation weight.
 */

import * as fs from 'fs';
import { z } from 'zod';
import type { RegisteredTool } from './ToolRegistry';
import { readLiveGitStatus, resolveGitRequest, repoRelative, runGit } from './gitRepo';
import { formatGitLog, gitLogArgs, gitShowArgs, isEmptyHistoryError } from './gitLog';
import { optionalNumberArg, optionalStringArg, stringArg } from './toolArgs';

const cwdParameter = {
  type: 'string',
  description:
    'Directory (or file) that selects the repository: absolute, or relative to the workspace root. Required when multiple repositories are open; the repo you are working in may be nested inside the workspace.',
} as const;

export function makeGitStatusTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: '__git_read_status',
        description: 'Show working tree and index status (modified, added, deleted files).',
        parameters: {
          type: 'object',
          properties: { cwd: cwdParameter },
          required: [],
          additionalProperties: false,
        },
      },
    },
    permission: 'git-read',
    handler: async (args) => {
      const cwd = optionalStringArg(args, 'cwd', 'git_read');
      const { repo } = await resolveGitRequest('git_read', cwd);
      const lines: string[] = [];

      for (const change of await readLiveGitStatus(repo)) {
        if (change.index !== ' ' && change.index !== '?') {
          lines.push(`${change.index} ${change.path} [staged]`);
        }
        if (change.workingTree !== ' ' && change.workingTree !== '?') {
          lines.push(`${change.workingTree} ${change.path}`);
        }
        if (change.index === '?' && change.workingTree === '?') lines.push(`? ${change.path}`);
      }

      return lines.length ? lines.join('\n') : 'No changes.';
    },
  };
}

// ── Commit log handler ──────────────────────────────────────────────────────────

export function makeGitLogTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: '__git_read_log',
        description: 'Show recent commit log.',
        parameters: {
          type: 'object',
          properties: {
            max_entries: { type: 'integer', description: 'Max commits to return. Default 20.' },
            branch: { type: 'string', description: 'Branch or ref to log. Optional.' },
            path: {
              type: 'string',
              description: 'Limit log to commits touching this file or directory path. Optional.',
            },
            cwd: cwdParameter,
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    permission: 'git-read',
    handler: async (args) => {
      const cwd = optionalStringArg(args, 'cwd', 'git_read');
      const filePath = optionalStringArg(args, 'path', 'git_read');
      const { repo, paths } = await resolveGitRequest(
        'git_read',
        cwd,
        filePath === undefined ? [] : [filePath],
      );
      const maxEntries = optionalNumberArg(args, 'max_entries', 'git_read') ?? 20;
      const ref = optionalStringArg(args, 'branch', 'git_read');
      const relativePath = filePath === undefined ? undefined : repoRelative(repo, paths[0]) || '.';

      try {
        return formatGitLog(await runGit(repo, gitLogArgs(maxEntries, ref, relativePath)));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // A repository with no commits yet has an empty log; that is an answer,
        // not a failure the model should try to recover from.
        if (isEmptyHistoryError(message)) return 'No commits.';
        throw err;
      }
    },
  };
}

// ── Diff handler ───────────────────────────────────────────────────────────────

export function makeGitDiffTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: '__git_read_diff',
        description: 'Show diff of working tree or staged changes.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Limit diff to this file path. Optional.' },
            staged: { type: 'boolean', description: 'If true, show staged diff. Default false.' },
            cwd: cwdParameter,
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    permission: 'git-read',
    handler: async (args) => {
      const cwd = optionalStringArg(args, 'cwd', 'git_read');
      const staged = args['staged'] === true;

      const filePath = optionalStringArg(args, 'path', 'git_read');
      const { repo, paths } = await resolveGitRequest(
        'git_read',
        cwd,
        filePath === undefined ? [] : [filePath],
      );
      if (filePath !== undefined) {
        const absolute = paths[0];
        const relative = repoRelative(repo, absolute);
        if (!fs.existsSync(absolute)) {
          try {
            await runGit(repo, ['ls-files', '--error-unmatch', '--', relative]);
          } catch {
            throw new Error(
              `git_read: path "${filePath}" resolves to ${absolute}, which neither exists nor is tracked in the repository at ${repo.root}. ` +
                'Pass a path inside that repository, relative to cwd or to the workspace root.',
            );
          }
        }
      }
      const pathspec = filePath === undefined ? [] : ['--', repoRelative(repo, paths[0])];
      const diff = await runGit(repo, ['diff', ...(staged ? ['--staged'] : []), ...pathspec]);
      return diff || '(no diff)';
    },
  };
}

// ── Blame handler ──────────────────────────────────────────────────────────────

/** A blame block header: `<sha> <orig line> <final line> [line count]`, with `^` on a boundary commit. */
const BLAME_HEADER = /^(\^?)([0-9a-f]{7,40}) (\d+) (\d+)(?: (\d+))?$/u;

/** The author date as `YYYY-MM-DD`, in the author's own timezone — the day plain `git blame` prints. */
function authorDate(authorTime: string, authorTz: string): string {
  const epoch = Number(authorTime);
  if (!Number.isFinite(epoch)) return 'unknown-date';
  const offset = /^([+-])(\d{2})(\d{2})$/u.exec(authorTz);
  const offsetSeconds = offset
    ? (offset[1] === '-' ? -1 : 1) * (Number(offset[2]) * 3600 + Number(offset[3]) * 60)
    : 0;
  return new Date((epoch + offsetSeconds) * 1000).toISOString().slice(0, 10);
}

/**
 * One line per source line out of `git blame --line-porcelain`:
 * `<sha> <author> <YYYY-MM-DD> <line>: <text>`, or `not committed <line>: <text>`
 * for a line no commit has.
 *
 * `--line-porcelain` was the only shape this tool ever returned, so blaming 40
 * lines cost 40 header blocks (author, committer, summary, filename) for the
 * four facts the caller wanted, and the answer tripped the inline cap that
 * plain blame would have fit under.
 */
function compactBlame(porcelain: string): string {
  const lines: string[] = [];
  let sha = '';
  let author = '';
  let authorTime = '';
  let authorTz = '';
  let finalLine = 0;
  let remaining = 0;
  for (const line of porcelain.split(/\r?\n/u)) {
    if (line.startsWith('\t')) {
      if (remaining <= 0) continue;
      remaining -= 1;
      const text = line.slice(1);
      lines.push(
        /^0{40}$/u.test(sha)
          ? `not committed ${finalLine}: ${text}`
          : `${sha.slice(0, 8)} ${author} ${authorDate(authorTime, authorTz)} ${finalLine}: ${text}`,
      );
      finalLine += 1;
      continue;
    }
    const header = BLAME_HEADER.exec(line);
    if (header) {
      sha = header[2] ?? '';
      finalLine = Number(header[4]);
      remaining = Number(header[5] ?? 1);
      author = '';
      authorTime = '';
      authorTz = '';
      continue;
    }
    if (line.startsWith('author ')) author = line.slice(7);
    else if (line.startsWith('author-time ')) authorTime = line.slice(12);
    else if (line.startsWith('author-tz ')) authorTz = line.slice(10);
  }
  return lines.join('\n');
}

export function makeGitBlameTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: '__git_read_blame',
        description: 'Show git blame for a file.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path (absolute or workspace-relative).' },
            cwd: cwdParameter,
            start_line: {
              type: 'integer',
              minimum: 1,
              description: 'First line (1-based).',
            },
            end_line: {
              type: 'integer',
              minimum: 1,
              description: 'Last line, inclusive.',
            },
            verbose: {
              type: 'boolean',
              description:
                'If true, return the full per-line header blocks (author, committer, summary ' +
                'and filename for every blamed line). Default false gives one line per source ' +
                'line: "<sha> <author> <YYYY-MM-DD> <line>: <text>", or "not committed <line>: ' +
                '<text>" for a line no commit has.',
            },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
    permission: 'git-read',
    handler: async (args) => {
      const requestedPath = stringArg(args, 'path', 'git_read');
      const cwd = optionalStringArg(args, 'cwd', 'git_read');
      const range = z
        .object({
          start_line: z.number().int().positive().optional(),
          end_line: z.number().int().positive().optional(),
        })
        .refine(
          (value) => value.end_line === undefined || value.end_line >= (value.start_line ?? 1),
          {
            message: 'git_read blame: end_line must be at least start_line',
          },
        )
        .parse(args);
      const { repo, paths } = await resolveGitRequest('git_read', cwd, [requestedPath]);
      const rangeArgs =
        range.start_line !== undefined || range.end_line !== undefined
          ? ['-L', `${range.start_line ?? 1},${range.end_line ?? ''}`]
          : [];
      const porcelain = (
        await runGit(repo, [
          'blame',
          '--line-porcelain',
          ...rangeArgs,
          '--',
          repoRelative(repo, paths[0]),
        ])
      ).replace(/\r\n/gu, '\n');
      if (!porcelain.trim()) return '(no output)';
      return args['verbose'] === true ? porcelain : compactBlame(porcelain);
    },
  };
}

// ── Show handler ───────────────────────────────────────────────────────────────

export function makeGitShowTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: '__git_read_show',
        description:
          'Show a commit or object (git show <ref>). The ref accepts the <ref>:<path> form, ' +
          'so "HEAD~1:src/app.ts" prints that file as it was in the previous commit — the way ' +
          'to read a past version of a file without checking anything out.',
        parameters: {
          type: 'object',
          properties: {
            ref: {
              type: 'string',
              description:
                'Commit hash, tag, or ref to show. Append :<path> to show one file at that ' +
                'ref, e.g. "HEAD~1:src/app.ts" or "main:package.json".',
            },
            cwd: cwdParameter,
          },
          required: ['ref'],
          additionalProperties: false,
        },
      },
    },
    permission: 'git-read',
    handler: async (args) => {
      const cwd = optionalStringArg(args, 'cwd', 'git_read');
      const { repo } = await resolveGitRequest('git_read', cwd);
      return (await runGit(repo, gitShowArgs(args['ref']))) || '(no output)';
    },
  };
}
