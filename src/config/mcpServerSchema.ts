import { z } from 'zod';

const ToolPermissionSchema = z.enum(
  [
    'read',
    'write',
    'delete',
    'terminal',
    'headless',
    'search',
    'fetch',
    'git-read',
    'git-write',
    'delegate',
  ],
  {
    error:
      'MCP tool permission must be one of: read, write, delete, terminal, headless, search, fetch, git-read, git-write, delegate',
  },
);

/**
 * One external MCP stdio server to spawn and bridge tools from. Named so
 * `types.ts` can derive `McpServerConfig` from it instead of restating the shape.
 */
export const McpServerConfigSchema = z.object({
  /** Display name, used as a log/warning label. Does not prefix tool names. */
  name: z.string().min(1),
  /** Executable to spawn (absolute path recommended). */
  command: z.string().min(1),
  /** Command-line arguments passed to the executable. */
  args: z.array(z.string()).optional(),
  /**
   * Cap on each tool result's length in chars before it enters the
   * conversation; oversized results are truncated with a visible marker.
   * Defaults to DEFAULT_MAX_RESULT_CHARS in mcpBridge.
   */
  max_result_chars: z.number().int().positive().optional(),
  /**
   * Per-tool capability classification; unlisted MCP tools default to read.
   * Narrower than `ToolPermission`: the two desktop/browser permissions are
   * Forge-internal tiers an MCP tool cannot be given.
   */
  tool_permissions: z.record(z.string(), ToolPermissionSchema).optional(),
  /**
   * Advertise this server's tools on every request instead of holding them
   * behind `load_tool_group`. Defaults to false to avoid paying schema cost for
   * tools that are not used.
   */
  eager: z.boolean().optional(),
});
