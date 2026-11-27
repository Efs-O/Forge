import type { ToolHandlerContext, ToolRegistry, RegisteredTool } from '../tools/ToolRegistry';
import * as path from 'node:path';
import { runProcess } from './process';

const MAX_RESULT_CHARS = 12_000;

/**
 * The two terminal tools take the wait under different names, and both are
 * correct for their own tool: `shell` follows the chat tool's shape
 * (`timeout`, per docs/plans/STANDARD_TOOL_SHAPES_PLAN.md), while `run_tests`
 * is not a chat tool and keeps `timeout_ms`. The shared `retiredShapeRefusal`
 * guard runs by tool name in `ToolRegistry.dispatch`, so a benchmark scenario
 * that still sent `timeout_ms` to the benchmark `shell` would be refused.
 */
type TimeoutKey = 'timeout' | 'timeout_ms';

function bounded(text: string): string {
  return text.length <= MAX_RESULT_CHARS
    ? text
    : `${text.slice(0, MAX_RESULT_CHARS)}\n[output truncated]`;
}

function terminalTool(
  name: string,
  description: string,
  root: string,
  permission: 'terminal' | 'headless' = 'terminal',
  timeoutKey: TimeoutKey = 'timeout_ms',
): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name,
        description,
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string' },
            cwd: { type: 'string' },
            [timeoutKey]: { type: 'integer', minimum: 1_000, maximum: 120_000 },
          },
          required: ['command'],
          additionalProperties: false,
        },
      },
    },
    permission,
    handler: async (args: Record<string, unknown>, context?: ToolHandlerContext) => {
      const command = args.command;
      if (typeof command !== 'string' || command.length === 0)
        throw new Error('command must be a non-empty string.');
      const requested = args[timeoutKey];
      const timeoutMs =
        typeof requested === 'number' ? Math.min(120_000, Math.max(1_000, requested)) : 120_000;
      const executable = process.platform === 'win32' ? 'cmd.exe' : 'sh';
      const argv = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-lc', command];
      const cwd = typeof args.cwd === 'string' ? path.resolve(root, args.cwd) : root;
      const relative = path.relative(root, cwd);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error(`cwd escapes the benchmark workspace: ${args.cwd}`);
      }
      const result = await runProcess(executable, argv, {
        cwd,
        timeoutMs,
        ...(context?.abortSignal ? { signal: context.abortSignal } : {}),
      });
      const status = result.timedOut ? 'timed out' : `exit ${result.code ?? '?'}`;
      return bounded(
        `${status}\n${result.stdout}${result.stderr ? `\nSTDERR:\n${result.stderr}` : ''}`,
      );
    },
  };
}

export function registerBenchmarkTerminalTools(registry: ToolRegistry, root: string): void {
  registry.register(
    terminalTool(
      'shell',
      'Run a bounded command in the benchmark workspace.',
      root,
      'headless',
      'timeout',
    ),
  );
  registry.register(
    terminalTool(
      'run_tests',
      'Run the repository test command in the benchmark workspace.',
      root,
      'terminal',
      'timeout_ms',
    ),
  );
}
