/**
 * What `grep_search` advertises: the tool definition, and the two numbers its
 * `context` description quotes.
 *
 * Split out of `searchCodeTool.ts` for the 100-line function cap — the tool file
 * owns what a call does, this one owns what a call may say. This is also the text
 * the tool-schema budget test (`test/unit/ToolSchemaBudget.test.ts`) measures, so
 * reading the budget needs no crawl and no ripgrep.
 */
import type { RegisteredTool } from './ToolRegistry';

/** What `context` is when the caller does not name one: two lines, as it always was. */
export const DEFAULT_CONTEXT_LINES = 2;

/**
 * The most context this tool will carry, so one call cannot ask for a whole file.
 *
 * Outside this range the value is CLAMPED (in `searchCodeRequest.ts`), not refused:
 * the schema declares no `minimum`/`maximum` for `context` on purpose. A model that
 * wants forty lines of context is not wrong about what it wants, only about how much
 * this tool carries, and refusing made it spend a round re-sending the same search.
 * 20 refused calls in 10 days of session logs; the largest ask was 30 lines.
 */
export const MAX_CONTEXT_LINES = 30;

/** The advertised shape: name, description, and the parameters a call may carry. */
export const searchCodeDefinition: RegisteredTool['definition'] = {
  type: 'function',
  function: {
    name: 'grep_search',
    description:
      'Search for a ripgrep regex by default, or plain text when literal is true, across ' +
      'workspace files or a named absolute path, folder or glob outside the workspace. ' +
      'Relative includes are rooted at the workspace; absolute globs at the path before the ' +
      'first wildcard. output:"files" lists paths only, "count" gives per-file counts, ' +
      '"content" (default) shows match lines with context. Set include_ignored to search ' +
      'gitignored files. A result that could not show every matching file names the offset ' +
      'to call next. Ripgrep regex does not support lookaround or backreferences.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text or ripgrep regex to search for.' },
        literal: {
          type: 'boolean',
          description: 'Match the query as plain text (default false: ripgrep regex).',
        },
        include: {
          type: 'string',
          description:
            'Glob of files to include, e.g. "**/*.ts" (default "**/*"), anchored at the ' +
            'workspace root. An absolute path, folder or glob can target outside it.',
        },
        output: {
          type: 'string',
          enum: ['content', 'files', 'count'],
          description:
            '"content" (default) prints match lines; "files" prints paths only (cheaper — ' +
            'where to look next is usually the whole question); "count" prints ' +
            'path:matches per file.',
        },
        context: {
          type: 'integer',
          description:
            `Lines of context around each match (0-${MAX_CONTEXT_LINES}, default ` +
            `${DEFAULT_CONTEXT_LINES}). More is clamped to ${MAX_CONTEXT_LINES} and said ` +
            'in the result; below 0 becomes 0. Ignored by output "files" and "count".',
        },
        ignore_case: {
          type: 'boolean',
          description: 'Match the query case-insensitively (default false).',
        },
        include_ignored: {
          type: 'boolean',
          description:
            "Also search files the workspace .gitignore excludes (default false). A broad glob such as **/* can already reach them; set this to be sure. The tool's own exclusions (.git, node_modules, dist, out, Forge's embeddings index, session logs, remote inbox) still apply.",
        },
        max_results: {
          type: 'integer',
          description:
            'Max matching FILES to return (default 20) in every output mode. The result ' +
            'says when more files matched than it showed.',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description:
            'Skip this many matching files to page past max_results; use the offset the ' +
            'previous result named.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
};
