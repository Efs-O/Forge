import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { registerBenchmarkTerminalTools } from './terminalTools';
import {
  ToolRegistry,
  type RegisteredTool,
  type ToolHandler,
  type ToolPermission,
} from '../tools/ToolRegistry';
import type { ToolCall, ToolDefinition } from '../llm/types';
import { MAX_SINGLE_WRITE_CHARS } from '../tools/writeChunking';
import { parseJsonValue } from '../util/jsonInput';
import { describeError } from '../util/describeError';
import { errorCode } from '../util/errorCode';

const MAX_RESULT_CHARS = 12_000;
const EXCLUDED = new Set(['.git', 'node_modules', '.venv', '__pycache__', 'dist', 'build']);

export const BENCHMARK_TOOL_NAMES = [
  'read_file',
  'find_files',
  'grep_search',
  'write_file',
  'edit_file',
  'shell',
  'run_tests',
] as const;

export interface BenchmarkToolHost {
  registry: ToolRegistry;
  allowed: Set<ToolPermission>;
  definitions(): ToolDefinition[];
  dispatch(
    call: ToolCall,
    signal: AbortSignal,
    onMutation?: (paths: string[]) => void,
  ): Promise<string>;
}

function bounded(text: string): string {
  return text.length <= MAX_RESULT_CHARS
    ? text
    : `${text.slice(0, MAX_RESULT_CHARS)}\n[output truncated]`;
}

/** A model's tool-call arguments, as the registry expects them. */
function checkToolArguments(raw: string): Record<string, unknown> {
  const checked = z.record(z.string(), z.unknown()).safeParse(parseJsonValue(raw || '{}'));
  if (!checked.success)
    throw new Error(`Tool arguments are not a JSON object: ${checked.error.message}`);
  return checked.data;
}

function inside(root: string, requested: string): string {
  const candidate = path.resolve(root, requested);
  const relative = path.relative(root, candidate);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Path escapes the benchmark workspace: ${requested}`);
  }
  return candidate;
}

function relative(root: string, candidate: string): string {
  return path.relative(root, candidate).replace(/\\/gu, '/');
}

function walk(root: string, current = root): string[] {
  const output: string[] = [];
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (EXCLUDED.has(entry.name)) continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) output.push(...walk(root, full));
    else if (entry.isFile()) output.push(relative(root, full));
  }
  return output;
}

function globRegex(pattern: string): RegExp {
  let source = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '*' && pattern[index + 1] === '*' && pattern[index + 2] === '/') {
      // `**/` matches zero or more directories, so `**/*` covers root files too.
      source += '(?:.*/)?';
      index += 2;
    } else if (char === '*' && pattern[index + 1] === '*') {
      source += '.*';
      index += 1;
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[\\^$+?.()|[\]{}]/gu, '\\$&');
  }
  return new RegExp(`^${source}$`, 'u');
}

function filePathFor(
  args: Record<string, unknown>,
  root: string,
  key: 'path' | 'file_path',
): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '')
    throw new Error(`${key} must be a non-empty string.`);
  return inside(root, value);
}

function stringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string') throw new Error(`${key} must be a string.`);
  return value;
}

function fileTool(
  name: string,
  description: string,
  handler: ToolHandler,
  permission: ToolPermission,
  mutation?: (args: Record<string, unknown>) => string[],
): RegisteredTool {
  return {
    definition: {
      type: 'function' as const,
      function: {
        name,
        description,
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
    permission,
    handler,
    ...(mutation ? { mutation: { paths: mutation, showDiff: true } } : {}),
  };
}

/** `read_file`: a UTF-8 text file, or the slice of it the model asked for. */
function readFileTool(root: string): RegisteredTool {
  const read = fileTool(
    'read_file',
    'Read a UTF-8 text file in the benchmark workspace.',
    async (args) => {
      const target = filePathFor(args, root, 'file_path');
      const content = fs.readFileSync(target, 'utf8');
      const offset = typeof args.offset === 'number' ? Math.max(1, args.offset) : 1;
      const end = typeof args.limit === 'number' ? offset + Math.max(1, args.limit) - 1 : undefined;
      if (offset === 1 && end === undefined) return bounded(content);
      const lines = content.split(/\r?\n/u);
      return bounded(lines.slice(offset - 1, end).join('\n'));
    },
    'read',
  );
  read.definition.function.parameters = {
    type: 'object',
    properties: {
      file_path: { type: 'string' },
      offset: { type: 'integer', minimum: 1 },
      limit: { type: 'integer', minimum: 1 },
    },
    required: ['file_path'],
    additionalProperties: false,
  };
  return read;
}

/** `find_files`: the workspace files matching a glob, sorted and capped. */
function findFilesTool(root: string): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'find_files',
        description: 'Find workspace files matching a glob.',
        parameters: {
          type: 'object',
          properties: { pattern: { type: 'string' }, max_results: { type: 'integer', minimum: 1 } },
          required: ['pattern'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    handler: async (args) => {
      const pattern = stringArg(args, 'pattern').replace(/\\/gu, '/');
      const limit =
        typeof args.max_results === 'number' ? Math.min(500, Math.max(1, args.max_results)) : 100;
      return (
        walk(root)
          .filter((file) => globRegex(pattern).test(file))
          .sort()
          .slice(0, limit)
          .join('\n') || 'No matching files.'
      );
    },
  };
}

/** `grep_search`: the first line of each file that matches, as regex or plain text. */
function grepSearchTool(root: string): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'grep_search',
        description: 'Search using ripgrep regex by default, or plain text when literal is true.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Text or ripgrep regex to search for.' },
            literal: {
              type: 'boolean',
              description: 'Match the query as plain text (default false: ripgrep regex).',
            },
            include: { type: 'string' },
            max_results: { type: 'integer', minimum: 1 },
          },
          required: ['query'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    handler: async (args) => {
      const query = stringArg(args, 'query');
      const literal = args.literal === true;
      let matchesLine: (line: string) => boolean;
      if (literal) {
        matchesLine = (line) => line.includes(query);
      } else {
        try {
          const regex = new RegExp(query, 'u');
          matchesLine = (line) => regex.test(line);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          return `regex parse error: ${detail}\nEscape the special characters, or retry with literal: true.`;
        }
      }
      const matcher = globRegex(
        typeof args.include === 'string' ? args.include.replace(/\\/gu, '/') : '**/*',
      );
      const limit =
        typeof args.max_results === 'number' ? Math.min(100, Math.max(1, args.max_results)) : 20;
      const hits: string[] = [];
      for (const file of walk(root)) {
        if (!matcher.test(file) || hits.length >= limit) continue;
        try {
          const content = fs.readFileSync(inside(root, file), 'utf8');
          const line = content.split(/\r?\n/u).findIndex(matchesLine);
          if (line >= 0) hits.push(`${file}:${line + 1}: ${content.split(/\r?\n/u)[line]}`);
        } catch (error) {
          // Binary, gone, or a directory we cannot read: not a search candidate.
          const code = errorCode(error);
          if (code !== 'ENOENT' && code !== 'EISDIR' && code !== 'EACCES' && code !== 'EPERM')
            process.stderr.write(
              `forge-bench: grep_search could not read ${file}: ${describeError(error)}\n`,
            );
        }
      }
      return (
        hits.join('\n') ||
        `No matches found for "${query}" (${literal ? 'plain-text' : 'ripgrep-regex'} search).`
      );
    },
  };
}

/** `write_file`: a whole file, or one append chunk of a larger one. */
function writeFileTool(root: string): RegisteredTool {
  const write = fileTool(
    'write_file',
    `Write a UTF-8 file. Keep each call under ${MAX_SINGLE_WRITE_CHARS} characters; ` +
      `mode "append" writes the rest of a larger file.`,
    async (args) => {
      const content = stringArg(args, 'content');
      if (content.length > MAX_SINGLE_WRITE_CHARS)
        throw new Error(
          `content is limited to ${MAX_SINGLE_WRITE_CHARS} characters; write the first chunk and ` +
            `send the rest with mode "append".`,
        );
      const target = filePathFor(args, root, 'file_path');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (args.mode === 'append') {
        fs.appendFileSync(target, content, 'utf8');
        return `Appended ${content.length} characters to ${relative(root, target)}`;
      }
      fs.writeFileSync(target, content, 'utf8');
      return `Wrote ${relative(root, target)}`;
    },
    'write',
    (args) => [stringArg(args, 'file_path')],
  );
  write.definition.function.parameters = {
    type: 'object',
    properties: {
      file_path: { type: 'string' },
      content: { type: 'string', maxLength: MAX_SINGLE_WRITE_CHARS },
      mode: { type: 'string', enum: ['overwrite', 'append'] },
    },
    required: ['file_path', 'content'],
    additionalProperties: false,
  };
  return write;
}

/** `edit_file`: one exact replacement, refusing an ambiguous one. */
function editFileTool(root: string): RegisteredTool {
  const edit = fileTool(
    'edit_file',
    'Replace the first occurrence of exact text in a UTF-8 file. Read the file first and make the smallest change.',
    async (args) => {
      const target = filePathFor(args, root, 'file_path');
      const oldText = stringArg(args, 'old_string');
      if (!oldText) throw new Error('old_string must not be empty.');
      const newText = stringArg(args, 'new_string');
      const before = fs.readFileSync(target, 'utf8');
      const count = before.split(oldText).length - 1;
      if (count === 0) throw new Error('old_string was not found; re-read the current file.');
      if (count > 1 && args.replace_all !== true)
        throw new Error(
          `old_string matched ${count} times; set replace_all or provide more context.`,
        );
      // A replacer function, so `$'`, `$&` and `$1` in the model's new_string stay
      // the literal characters the model wrote, instead of text lifted out of the
      // surrounding file the way a string replacement interprets them.
      const after =
        args.replace_all === true
          ? before.split(oldText).join(newText)
          : before.replace(oldText, () => newText);
      fs.writeFileSync(target, after, 'utf8');
      return `Edited ${relative(root, target)}`;
    },
    'write',
    (args) => [stringArg(args, 'file_path')],
  );
  edit.definition.function.parameters = {
    type: 'object',
    properties: {
      file_path: { type: 'string' },
      old_string: { type: 'string' },
      new_string: { type: 'string' },
      replace_all: { type: 'boolean' },
    },
    required: ['file_path', 'old_string', 'new_string'],
    additionalProperties: false,
  };
  return edit;
}

export function createBenchmarkToolHost(root: string): BenchmarkToolHost {
  const registry = new ToolRegistry();
  registry.register(readFileTool(root));
  registry.register(findFilesTool(root));
  registry.register(grepSearchTool(root));
  registry.register(writeFileTool(root));
  registry.register(editFileTool(root));
  registerBenchmarkTerminalTools(registry, root);

  const allowed = new Set<ToolPermission>(['read', 'write', 'terminal', 'headless']);
  const definitions = (): ToolDefinition[] => {
    const current = registry.definitions(allowed);
    const names = current.map((definition) => definition.function.name);
    if (
      names.length !== BENCHMARK_TOOL_NAMES.length ||
      names.some((name, index) => name !== BENCHMARK_TOOL_NAMES[index])
    ) {
      throw new Error(`Benchmark tool allowlist drifted: ${names.join(', ')}`);
    }
    return current;
  };
  return {
    registry,
    allowed,
    definitions,
    dispatch: async (call, signal, onMutation) => {
      const tool = registry.get(call.function.name);
      if (!tool) throw new Error(`Unknown benchmark tool ${call.function.name}`);
      const args = checkToolArguments(call.function.arguments);
      onMutation?.(tool.mutation?.paths(args) ?? []);
      try {
        const result = await registry.dispatch(call.function.name, args, allowed, {
          beforeMutate: () => undefined,
          abortSignal: signal,
        });
        return typeof result === 'string' ? result : result.text;
      } catch (error) {
        return `Tool ${call.function.name} failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
  };
}
