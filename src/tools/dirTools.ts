/**
 * `find_files`, plus the two things it needs: the note that explains a
 * gitignored miss, and the ripgrep crawl that lists names without reading
 * contents. `grep_search` lives in `searchCodeTool.ts` — it reads contents,
 * which is why the secret-path gate belongs there and not here.
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { defaultWorkspaceRoot } from '../util/WorkspacePaths';
import type { RegisteredTool } from './ToolRegistry';
import { resolveRipgrep, type RipgrepResolution } from './RipgrepResolver';
import {
  compileScopeGlobFilter,
  gitignoredGlobNote,
  isGlobInclude,
  namedExistingPath,
  namedPathScope,
  rgScopeArgs,
  scopeGitignoredGlobPrefix,
} from './searchScope';

/**
 * A glob search can skip files the workspace's `.gitignore` excludes; only an
 * exact existing path gets `--no-ignore-vcs` (see `namedExistingPath`). That is
 * how `.forge/config.yaml` — gitignored, and the file edited most — came back
 * "no matches" three times in one session for text it plainly held, and the
 * agent fell back to eight blind `read_file` pages. Say so on the miss.
 */
function gitignoredNote(
  glob: string,
  includeIgnored = false,
  fix = 'pass an exact file or folder path, or set include_ignored: true',
): string {
  if (!isGlobInclude(glob)) return '';
  if (includeIgnored) return '';
  return ` A glob can skip gitignored files; ${fix}.`;
}

/** Distinguishes a missing exact include path from a valid path with no matching files, since the fixes differ. */
export function missingIncludeNote(include: string, workspaceRoot: string): string | undefined {
  if (isGlobInclude(include) || include.startsWith('-') || include.trim() === '') return undefined;
  if (path.isAbsolute(include)) return undefined; // the scope resolver already refused it
  const resolved = path.resolve(workspaceRoot, include);
  const inside = path.relative(workspaceRoot, resolved);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) {
    return (
      ` The include \`${include}\` resolves outside the workspace root, so this search opened no ` +
      "file. Prefix a nested repository's directory, lead with `**/` to match at any depth, or " +
      'pass an absolute path to search outside the workspace.'
    );
  }
  try {
    fs.statSync(resolved);
    return undefined;
  } catch {
    return (
      ` The include \`${include}\` names one path exactly, and nothing at it exists under the ` +
      'workspace root, so this search opened no file. Check the spelling against the tree with ' +
      '`find_files`, or lead with `**/` to match the name at any depth.'
    );
  }
}

/** Lists workspace files with the same ripgrep engine, root, and glob dialect as `grep_search`. */
async function listWorkspaceFiles(
  pattern: string,
  maxResults: number,
  includeIgnored: boolean,
  resolution: RipgrepResolution,
  signal?: AbortSignal,
): Promise<{ matches: string[]; gitignoredRoot?: string }> {
  signal?.throwIfAborted();
  const root = defaultWorkspaceRoot();
  if (!root) throw new Error('No workspace folder open.');

  // `--hidden` so dot-directories (.forge, .vscode, .github) are crawled at
  // all; ignore files still filter them, which is the behaviour that keeps
  // node_modules out.
  const named = namedExistingPath(pattern, root);
  const initialScope = named
    ? namedPathScope(named, root)
    : {
        target: '.',
        glob: pattern,
        explicitPath: false,
        applyExcludes: true,
        rootDir: path.resolve(root).replace(/\\/gu, '/'),
      };
  const { scope, gitignoredRoot } = await scopeGitignoredGlobPrefix(pattern, root, initialScope);
  const scopeArgs = rgScopeArgs(scope, { includeIgnored });
  const ignoreArgs =
    includeIgnored && !scopeArgs.includes('--no-ignore-vcs') ? ['--no-ignore-vcs'] : [];
  const args = ['--files', '--hidden', ...ignoreArgs, ...scopeArgs, scope.target];
  const globFilter = includeIgnored ? undefined : compileScopeGlobFilter(scope);

  return new Promise<{ matches: string[]; gitignoredRoot?: string }>((resolve, reject) => {
    const found: string[] = [];
    let buffer = '';
    let stderr = '';
    let settled = false;

    const child = spawn(resolution.command, [...(resolution.argsPrefix ?? []), ...args], {
      cwd: root,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const onAbort = (): void => {
      child.kill();
      finish(new Error('find_files: cancelled'));
    };
    const finish = (result: string[] | Error): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (result instanceof Error) reject(result);
      else resolve({ matches: result, ...(gitignoredRoot ? { gitignoredRoot } : {}) });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    const take = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const normalized = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
      if (globFilter && !globFilter(normalized)) return;
      if (found.length >= maxResults) {
        if (!child.killed) child.kill();
        return;
      }
      found.push(normalized);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) take(line);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      finish(new Error(`find_files: failed to start ripgrep: ${err.message}`));
    });
    child.once('close', (code) => {
      if (buffer.trim()) take(buffer);
      if (settled) return;
      // rg exits 1 for "no matches", which is a result, not a failure.
      if (found.length > 0 || code === 0 || code === 1) {
        finish(found.sort());
        return;
      }
      finish(new Error(`find_files: ${stderr.trim() || `ripgrep exited with code ${code}`}`));
    });
  });
}

export function makeFindFilesTool(
  resolveCommand: () => RipgrepResolution = () => resolveRipgrep(vscode.env.appRoot),
): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'find_files',
        description:
          'Find files by name or path using a glob pattern (e.g. "**/*.test.ts" or "src/**/index.*"). Returns matching workspace-relative paths. Matches file paths, not content — use grep_search to search file contents.',
        parameters: {
          type: 'object',
          properties: {
            pattern: {
              type: 'string',
              description:
                'Glob pattern to match against file paths, e.g. "**/*.ts". Anchored at the ' +
                'workspace root, so prefix a nested repository directory or lead with "**/".',
            },
            max_results: {
              type: 'integer',
              description: 'Maximum number of files to return. Defaults to 100.',
            },
            include_ignored: {
              type: 'boolean',
              description: 'Include gitignored files in glob results.',
            },
          },
          required: ['pattern'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    handler: async (args, context) => {
      context?.abortSignal?.throwIfAborted();
      const pattern = args['pattern'];
      if (typeof pattern !== 'string' || pattern.trim().length === 0) {
        throw new Error('find_files: pattern must be a non-empty string.');
      }
      const maxResults = typeof args['max_results'] === 'number' ? args['max_results'] : 100;
      const includeIgnored = args['include_ignored'] === true;

      const { matches, gitignoredRoot } = await listWorkspaceFiles(
        pattern,
        maxResults,
        includeIgnored,
        resolveCommand(),
        context?.abortSignal,
      );
      context?.abortSignal?.throwIfAborted();
      if (matches.length === 0) {
        return (
          `No files match "${pattern}". The glob is anchored at the workspace root — ` +
          `prefix a nested repository's directory, or lead with "**/" to match at any depth.` +
          (gitignoredRoot
            ? ` ${gitignoredGlobNote(gitignoredRoot)}`
            : gitignoredNote(pattern, includeIgnored))
        );
      }
      return [matches.join('\n'), ...(gitignoredRoot ? [gitignoredGlobNote(gitignoredRoot)] : [])]
        .filter(Boolean)
        .join('\n');
    },
  };
}
