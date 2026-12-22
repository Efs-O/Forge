/**
 * The ripgrep crawl behind `grep_search`: spawn it, parse its JSON events, and
 * stop it once the caller's page is full.
 *
 * The ripgrep crawl behind `grep_search`, split from `searchCodeTool.ts` because the
 * 1.1) because the page/offset work made the tool file pass the 500-line gate.
 * The split follows the real seam: this file knows how ripgrep behaves, the tool
 * file knows what a result should say. Nothing here reads config, decides
 * secrets, or renders text.
 */
import { spawn } from 'child_process';
import { defaultWorkspaceRoot } from '../util/WorkspacePaths';
import type { SearchCodeMatch, SearchCodeOutputMode } from './searchCodeOutput';
import type { RipgrepResolution } from './RipgrepResolver';
import { capSnippetLine } from './searchSnippet';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import { isJsonObject, parseJsonValue } from '../util/jsonInput';
import {
  compileScopeGlobFilter,
  exclusionsCoveringRoot,
  resolveSearchCodeScope,
  rgScopeArgs,
  scopeGitignoredGlobPrefix,
  type SearchCodeScope,
} from './searchScope';

/**
 * Per-file snippet cap.
 *
 * Without it, whichever file ripgrep reaches first spends the whole
 * OUTPUT_LINE_LIMIT and every other match is cut off. That is not hypothetical:
 * `.forge/embeddings.index.json` sorts first (dot-directory) and, being a copy
 * of every indexed chunk, matches nearly any query — so a search for "pickup"
 * in a workspace with an index returned 50 lines of index JSON and nothing from
 * the actual sources. The tool looked broken while working. The index is now
 * `embeddings.index.bin`; SEARCH_EXCLUDES names it — with the old JSON name and
 * the temp files of both — so index content never reaches the crawl.
 */
export const SNIPPETS_PER_FILE_LIMIT = 8;
const log = getLogger();

interface RipgrepLineData {
  text?: string;
}

interface RipgrepPathData {
  text?: string;
}

interface RipgrepMatchData {
  path?: RipgrepPathData;
  lines?: RipgrepLineData;
  line_number?: number;
  submatches?: Array<{ start: number; end: number }>;
}

interface RipgrepContextData {
  path?: RipgrepPathData;
  lines?: RipgrepLineData;
  line_number?: number;
}

type RipgrepEvent =
  | { type: 'match'; data: RipgrepMatchData }
  | { type: 'context'; data: RipgrepContextData }
  | { type: string; data?: unknown };

function isMatchEvent(event: RipgrepEvent): event is { type: 'match'; data: RipgrepMatchData } {
  return event.type === 'match';
}

function isContextEvent(
  event: RipgrepEvent,
): event is { type: 'context'; data: RipgrepContextData } {
  return event.type === 'context';
}

/**
 * A line of ripgrep's `--json` stream: an object carrying a string `type`.
 * Checked by hand rather than with Zod — this runs once per matched line and
 * reads two fields, and `appendEvent` already ignores an event whose payload it
 * cannot use.
 */
function isRipgrepEvent(value: unknown): value is RipgrepEvent {
  return isJsonObject(value) && typeof value['type'] === 'string';
}

export interface SearchCodeOptions {
  query: string;
  literal: boolean;
  include: string;
  maxResults: number;
  /** Files to skip before the page this call returns. */
  offset: number;
  /**
   * What the caller asked to see. The crawl needs it for one reason: a path or
   * count list prints no lines, so it gets no context lines from ripgrep either
   * — see `searchCodeRgArgs`.
   */
  output: SearchCodeOutputMode;
  /** Context lines the caller asked for; `searchCodeRgArgs` may still send 0. */
  context: number;
  ignoreCase: boolean;
  /** Search paths ignored by VCS ignore files, while keeping tool exclusions. */
  includeIgnored?: boolean;
}

/**
 * The ripgrep argv for one search, built apart from the spawn so it can be
 * tested without a process — the same reason `rgScopeArgs` is its own function.
 *
 * Two decisions here are the ones a model can get wrong and a test cannot see
 * from the result text: `--regexp` must come last-but-one so a query like `--new`
 * is the pattern rather than a flag, and `--context 0` must be sent for the path
 * modes, where every context line ripgrep prints would be thrown away.
 */
export function searchCodeRgArgs(options: SearchCodeOptions, scope: SearchCodeScope): string[] {
  const { query, literal, context, ignoreCase, output, includeIgnored } = options;
  const scopeArgs = rgScopeArgs(scope, { includeIgnored });
  return [
    '--json',
    ...(literal ? ['--fixed-strings'] : []),
    ...(ignoreCase ? ['--ignore-case'] : []),
    '--line-number',
    '--with-filename',
    // `files` and `count` render no lines at all, so asking ripgrep for context
    // would only make it print lines this call then throws away.
    '--context',
    String(output === 'content' ? context : 0),
    '--hidden',
    // The ignore-file decision and the noise-directory decision are separate;
    // `rgScopeArgs` is the single owner of both.
    ...scopeArgs,
    ...(includeIgnored && !scopeArgs.includes('--no-ignore-vcs') ? ['--no-ignore-vcs'] : []),
    // Behind --regexp, so a query like `--new` is the pattern, not a flag rg refuses.
    '--regexp',
    query,
    scope.target,
  ];
}

export interface SearchCodeFound {
  /** The files ripgrep reported, up to `offset + maxResults` of them. */
  matches: SearchCodeMatch[];
  /**
   * True when a file beyond the page was seen, so this search is not finished.
   *
   * Only the arrival of a NEW path past the page limit proves that: the crawl
   * also stops when the last file in the page keeps matching and its snippet
   * cap is full, and that says nothing about whether another file exists.
   * Overstating it would make the model page through a search that had already
   * ended, and every extra page is a round the answer does not need.
   */
  moreRemains: boolean;
  /** The directory the crawl actually rooted at, in forward-slash form. */
  rootDir: string;
  /** The workspace root the `include` was resolved against (an include naming one file roots the crawl at that file). */
  workspaceRoot: string;
  /**
   * The exclusion globs this search did NOT apply, because they would have
   * pruned the search root itself. Carried up rather than swallowed: a search
   * that quietly skips a rule and then says "no matches" tells the model the
   * text is absent when in fact nothing was opened — which is how
   * `include="…/.forge/sessions/*.jsonl"` answered "no matches" for
   * `session_start`, a string every session log begins with.
   */
  skippedExcludes: string[];
  /** Literal ignored prefix that became the search root, if any. */
  gitignoredRoot?: string;
  /** Unreadable paths reported on ripgrep stderr when partial matches were found. */
  skippedUnreadable?: string[];
}

const PER_FILE_OS_ERROR_RE = /^(?:rg:\s*)?((?:[A-Za-z]:)?[^:\r\n]+?):\s+.+\(os error \d+\)$/u;

/** Parse per-file OS errors from ripgrep stderr (e.g. `rg: <path>: Access is denied. (os error 5)`). */
function parseSkippedUnreadableFiles(stderr: string): {
  files: string[];
  allPerFileOsErrors: boolean;
} {
  const seen = new Set<string>();
  const files: string[] = [];
  let nonEmptyLines = 0;
  let allPerFileOsErrors = true;
  for (const rawLine of stderr.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    nonEmptyLines += 1;
    const match = PER_FILE_OS_ERROR_RE.exec(line);
    if (!match) {
      allPerFileOsErrors = false;
      continue;
    }
    const normalized = match[1].trim().replace(/\\/gu, '/').replace(/^\.\//u, '');
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      files.push(normalized);
    }
  }
  return { files, allPerFileOsErrors: nonEmptyLines > 0 && allPerFileOsErrors };
}

interface CrawlAccumulator {
  matches: Map<string, SearchCodeMatch>;
  pageLimit: number;
  moreRemains: boolean;
  terminatedEarly: boolean;
}

function appendRipgrepEvent(state: CrawlAccumulator, event: RipgrepEvent): boolean {
  const data = isMatchEvent(event) ? event.data : isContextEvent(event) ? event.data : null;
  if (!data) return false;

  const filePath = data.path?.text;
  const line = data.lines?.text;
  const lineNumber = data.line_number;
  if (!filePath || line === undefined || lineNumber === undefined) return false;

  const normalizedPath = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  let entry = state.matches.get(normalizedPath);
  if (!entry) {
    if (state.matches.size >= state.pageLimit) {
      // A path the page has no room for: that is the only evidence this
      // crawl is allowed to stop on. Killing at "the page is full" instead
      // — the first line of the last file in the page — cut that file's
      // count short and made `moreRemains` depend on how much of ripgrep's
      // output happened to be in the buffered chunk when the kill landed,
      // so a large tree could report "matched N files in total" for a
      // search that had more files to page to. The last file in the page is
      // now read to its end, and the next file's first line is what ends
      // the crawl.
      state.moreRemains = true;
      state.terminatedEarly = true;
      return true;
    }
    entry = {
      path: normalizedPath,
      snippets: [],
      snippetMatches: [],
      omittedSnippets: 0,
      matchCount: 0,
    };
    state.matches.set(normalizedPath, entry);
  }

  const isMatchingLine = isMatchEvent(event);
  if (isMatchingLine) entry.matchCount += 1;
  // The per-file budget is matching lines, not stored lines. A context line
  // rides along with the match it belongs to, and `context: 20` used to spend
  // the whole allowance on context before the first match was reached: the
  // answer was eight context lines, no match at all, and "(+3 more matches in
  // this file)" that read as three extra hits (lab BUG-25).
  if (entry.snippetMatches.filter(Boolean).length >= SNIPPETS_PER_FILE_LIMIT) {
    if (isMatchingLine) entry.omittedSnippets += 1;
    return false;
  }
  const marker = event.type === 'match' ? '>' : ' ';
  // Cap before the dedupe check below, so two distinct cuts of the same
  // giant line are still compared as the strings the model will receive.
  const text = capSnippetLine(
    line.replace(/\r?\n$/, ''),
    isMatchEvent(event) ? event.data.submatches?.[0]?.start : undefined,
  );
  const snippet = `${marker} ${lineNumber}: ${text}`;
  if (!entry.snippets.includes(snippet)) {
    entry.snippets.push(snippet);
    entry.snippetMatches.push(isMatchingLine);
  }
  return false;
}

function flushRipgrepStdout(
  buffer: string,
  onEvent: (event: RipgrepEvent) => void,
  trailing = false,
): string {
  const lines = trailing ? [buffer] : buffer.split(/\r?\n/);
  const remainder = trailing ? '' : (lines.pop() ?? '');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const event = parseJsonValue(trimmed);
      if (isRipgrepEvent(event)) onEvent(event);
    } catch (error) {
      const label = trailing
        ? 'malformed trailing ripgrep JSON ignored'
        : 'malformed ripgrep JSON line ignored';
      log.warn(`[searchCodeCrawl] ${label}: ${describeError(error)}`);
    }
  }
  return remainder;
}

function shouldAcceptRipgrepClose(
  terminatedEarly: boolean,
  code: number | null,
  matchCount: number,
  stderr: string,
): boolean {
  if (terminatedEarly || code === 0 || code === 1) return true;
  if (code !== 2) return false;
  // Exit code 2 means ripgrep hit errors: keep partial results when any match was
  // emitted, or resolve with zero matches + skipped note when every stderr line
  // is a per-file OS error. Reject on regex parse errors, bad flags, etc.
  return matchCount > 0 || parseSkippedUnreadableFiles(stderr).allPerFileOsErrors;
}

export async function searchWorkspaceText(
  options: SearchCodeOptions,
  resolution: RipgrepResolution,
  signal?: AbortSignal,
): Promise<SearchCodeFound> {
  signal?.throwIfAborted();
  const folder = defaultWorkspaceRoot();
  if (!folder) throw new Error('No workspace folder open.');

  const { include, maxResults, offset } = options;
  const { scope, gitignoredRoot } = await scopeGitignoredGlobPrefix(
    include,
    folder,
    resolveSearchCodeScope(include, folder),
  );
  // `rgScopeArgs` applies the exclusions only when `applyExcludes` — a named
  // file skips them entirely — so the note can only claim dropped rules when
  // any were applied (BL-108).
  const skippedExcludes = scope.applyExcludes ? exclusionsCoveringRoot(scope.rootDir).dropped : [];
  // The page is the files after `offset`, so the crawl has to reach
  // `offset + maxResults` of them before it can stop.
  const pageLimit = offset + maxResults;
  const args = searchCodeRgArgs(options, scope);

  return new Promise<SearchCodeFound>((resolve, reject) => {
    const state: CrawlAccumulator = {
      matches: new Map<string, SearchCodeMatch>(),
      pageLimit,
      moreRemains: false,
      terminatedEarly: false,
    };
    let stdoutBuffer = '';
    let stderr = '';
    let settled = false;

    const child = spawn(resolution.command, [...(resolution.argsPrefix ?? []), ...args], {
      cwd: folder,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const onAbort = (): void => {
      child.kill();
      finish(new Error('grep_search: cancelled'));
    };

    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) {
        reject(err);
        return;
      }
      const { files: skippedUnreadable } = parseSkippedUnreadableFiles(stderr);
      resolve({
        matches: Array.from(state.matches.values()),
        moreRemains: state.moreRemains,
        rootDir: scope.rootDir,
        workspaceRoot: folder,
        skippedExcludes,
        ...(gitignoredRoot ? { gitignoredRoot } : {}),
        ...(skippedUnreadable.length > 0 ? { skippedUnreadable } : {}),
      });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    const globFilter = options.includeIgnored ? undefined : compileScopeGlobFilter(scope);
    const handleEvent = (event: RipgrepEvent): void => {
      if (globFilter && (isMatchEvent(event) || isContextEvent(event))) {
        const eventPath = event.data.path?.text;
        if (eventPath && !globFilter(eventPath)) return;
      }
      if (appendRipgrepEvent(state, event) && !child.killed) {
        child.kill();
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuffer = flushRipgrepStdout(stdoutBuffer + chunk.toString('utf8'), handleEvent);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      const attempted = resolution.candidates.length
        ? resolution.candidates.join(', ')
        : '(VS Code app root unavailable)';
      finish(
        new Error(
          `grep_search: failed to start ripgrep command "${resolution.command}": ${err.message}. ` +
            `Bundled candidates checked: ${attempted}`,
        ),
      );
    });
    child.once('close', (code) => {
      stdoutBuffer = flushRipgrepStdout(stdoutBuffer, handleEvent);
      flushRipgrepStdout(stdoutBuffer, handleEvent, true);
      if (settled) return;
      if (shouldAcceptRipgrepClose(state.terminatedEarly, code, state.matches.size, stderr)) {
        finish();
        return;
      }
      const detail = stderr.trim() || `ripgrep exited with code ${code}`;
      finish(new Error(`grep_search: ${detail}`));
    });
  });
}
