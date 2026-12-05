/**
 * A `grep_search` call before it becomes a crawl: the arguments normalised into
 * one record every later step reads, and the crawl call itself with ripgrep's own
 * complaint turned into the sentence this tool wants the model to see.
 *
 * Split out of `searchCodeTool.ts`: that file owns dispatch and the secret gate,
 * this one owns the difference between what a caller asked and what the crawl is
 * told — the clamps, the enum refusal, the newline check. One record so the crawl,
 * the notes and the renderer cannot disagree about the numbers.
 */
import { optionalStringArg, stringArg } from './toolArgs';
import type { SearchCodeOutputMode } from './searchCodeOutput';
import { searchWorkspaceText, type SearchCodeFound } from './searchCodeCrawl';
import type { RipgrepResolution } from './RipgrepResolver';
import { DEFAULT_CONTEXT_LINES, MAX_CONTEXT_LINES } from './searchCodeSchema';

/** What this call searches for, how far it pages, and how much context each match
 *  carries. Built once so the crawl, the notes and the renderer read the same
 *  numbers rather than each re-reading `args` and clamping differently. */
export interface SearchCodeRequest {
  query: string;
  literal: boolean;
  include: string;
  maxResults: number;
  offset: number;
  output: SearchCodeOutputMode;
  contextLines: number;
  /** Says so when the caller asked for more context than this tool carries. */
  contextNote: string | undefined;
  ignoreCase: boolean;
  includeIgnored: boolean;
}

/**
 * The call's numbers, inside the range the schema declares.
 *
 * The shared validator (`ToolRegistry.invalidArgs`) refuses an out-of-range integer
 * only where the schema declares `minimum`/`maximum`. `context` declares neither, so
 * `context: 400` reaches here and is clamped; `max_results` keeps its declared bounds
 * and its refusal, which is the right answer there — asking for five hundred results
 * is a mistake the caller should see, not one quietly rewritten.
 */
function boundedInt(value: unknown, fallback: number, minimum: number, maximum: number): number {
  if (value === undefined) return fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(parsed)));
}

/**
 * When the caller asked for more context than this tool carries, or less than none,
 * the result names the number it actually got, instead of quietly answering a
 * different question than the one that was asked.
 */
function contextClampNote(requested: unknown, used: number): string | undefined {
  if (requested === undefined) return undefined;
  const parsed = typeof requested === 'number' ? requested : Number(requested);
  if (!Number.isFinite(parsed)) return undefined;
  const asked = Math.trunc(parsed);
  if (asked >= 0 && asked <= MAX_CONTEXT_LINES) return undefined;
  return (
    `context: asked for ${asked} lines; this tool carries 0-${MAX_CONTEXT_LINES}, ` +
    `so each match shows ${used}.`
  );
}

/** A wrong `output` is refused here, not by `invalidArgs`: that checks types, not enums. */
function outputModeOf(value: unknown): SearchCodeOutputMode {
  if (value === undefined || value === 'content') return 'content';
  if (value === 'files' || value === 'count') return value;
  throw new Error(
    `grep_search: output must be "content", "files" or "count", not ${JSON.stringify(value)}.`,
  );
}

/**
 * True when the query can only match across a line break, so ripgrep would
 * reject it before reading a single file.
 *
 * A real newline in the pattern is refused because ripgrep rejects it before searching.
 * pattern is refused even with `-F`, and `\n` in a regex is refused too — only
 * `-U` (multiline) accepts either, and this tool does not run that, because
 * multiline mode changes what every other pattern in the same call means. The
 * two-character sequence `\n` with `literal: true` is ordinary text and passes.
 */
export function spansLines(query: string, literal: boolean): boolean {
  if (/[\r\n]/u.test(query)) return true;
  if (literal) return false;
  return /\\n/u.test(query.replace(/\\\\/gu, ''));
}

/** Read the arguments: the trailing-newline strip that is lossless, the numbers
 *  inside the range the schema declares, and the mode. */
export function parseSearchCodeArgs(args: Record<string, unknown>): SearchCodeRequest {
  // A single trailing line break is how a model writes a pattern it copied
  // out of a heredoc, not part of the search: dropping it is lossless, and
  // keeping it would refuse a query that means what it says. A query that is
  // nothing but a line break keeps it, so the refusal still says why.
  const requestedQuery = stringArg(args, 'query', 'grep_search');
  const strippedQuery = requestedQuery.replace(/\r?\n$/u, '');
  const query = strippedQuery.length > 0 ? strippedQuery : requestedQuery;
  const contextLines = boundedInt(args['context'], DEFAULT_CONTEXT_LINES, 0, MAX_CONTEXT_LINES);
  return {
    query,
    literal: args['literal'] === true,
    include: optionalStringArg(args, 'include', 'grep_search') ?? '**/*',
    maxResults: boundedInt(args['max_results'], 20, 1, 200),
    offset: boundedInt(args['offset'], 0, 0, 1_000_000),
    output: outputModeOf(args['output']),
    contextLines,
    contextNote: contextClampNote(args['context'], contextLines),
    ignoreCase: args['ignore_case'] === true,
    includeIgnored: args['include_ignored'] === true,
  };
}

/** The crawl either ran, or this tool has the sentence to answer with instead. */
export type SearchCodeCrawlOutcome =
  | { ok: true; found: SearchCodeFound }
  | { ok: false; refusal: string };

/** Run the crawl, and turn ripgrep's regex-parse complaint into the sentence that
 *  tells the caller what to do about it. Anything else still throws. */
export async function runSearchCodeCrawl(
  request: SearchCodeRequest,
  resolveCommand: () => RipgrepResolution,
  abortSignal: AbortSignal | undefined,
): Promise<SearchCodeCrawlOutcome> {
  try {
    return {
      ok: true,
      found: await searchWorkspaceText(
        {
          query: request.query,
          literal: request.literal,
          include: request.include,
          maxResults: request.maxResults,
          offset: request.offset,
          output: request.output,
          context: request.contextLines,
          ignoreCase: request.ignoreCase,
          includeIgnored: request.includeIgnored,
        },
        resolveCommand(),
        abortSignal,
      ),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/regex parse error/iu.test(message)) {
      return {
        ok: false,
        refusal: `${message}\nEscape the special characters, or retry with literal: true.`,
      };
    }
    throw error;
  }
}
