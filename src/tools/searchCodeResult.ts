/**
 * What a `grep_search` call says back: the drop-and-count rule over one page of
 * results, and the notes that let the caller judge what it is holding.
 *
 * Split out of `searchCodeTool.ts` because the two halves disagree about what a
 * result is. The gate decides which files may print at all — a hit in `.env` is
 * hidden and counted, not asked about — and the notes turn "twenty files" into
 * "twenty of more", "no matches" into "nothing was opened", and a page into the
 * offset that continues it. All of it is text the model reads; none of it touches
 * ripgrep, so the gate can be tested without one.
 */
import * as path from 'path';
import { missingIncludeNote } from './dirTools';
import { capResultText } from './resultCap';
import { MAX_SEARCH_RESULT_CHARS } from './searchSnippet';
import {
  renderSearchCodeCounts,
  renderSearchCodeMatches,
  renderSearchCodePaths,
  type SearchCodeMatch,
  type SearchCodeOutputMode,
} from './searchCodeOutput';
import type { SearchCodeFound } from './searchCodeCrawl';
import { gitignoredGlobNote, isGlobInclude, SEARCH_EXCLUDES } from './searchScope';
import type { SearchCodeRequest } from './searchCodeRequest';

/** The two questions the drop-and-count rule asks about one path. Both are answered
 *  against the config and workspace roots the tool was built with, so the tool hands
 *  the two functions down rather than its own dependency bag. */
export interface SearchCodeSecretGate {
  /** Is this search hit a file the secret gate owns? Search prints lines, so a hit
   *  in `.env` would leak a secret without ever asking — the plan drops the lines
   *  and says how many there were, rather than asking on every search. */
  patternOf(candidate: string): string | undefined;
  /** The taint question, with nothing allow-listed: a path the owner put in
   *  `permissions.secret_paths_allow` gets no card, but its lines still count as a
   *  secret read once search prints them into this chat. */
  taintOf(candidate: string): string | undefined;
}

/** The drop-and-count rule over one page: which files may print, and the note that
 *  names what was hidden. A dropped hit taints nothing — its lines never reached the
 *  chat — but `printedSecret` is the first allow-listed secret whose lines did, so
 *  the caller can mark the chat for its next fetch exactly as it would have been had
 *  the read gone through `read_file`. */
export function applySecretGate(
  page: SearchCodeMatch[],
  secretGate: SearchCodeSecretGate,
): {
  kept: SearchCodeMatch[];
  hiddenNote: string;
  printedSecret: { path: string; pattern: string } | undefined;
} {
  const hidden: { path: string; lines: number; pattern: string }[] = [];
  const kept: SearchCodeMatch[] = [];
  let printedSecret: { path: string; pattern: string } | undefined;
  for (const match of page) {
    const pattern = secretGate.patternOf(match.path);
    if (!pattern) {
      kept.push(match);
      // Not a secret at all, or a secret the owner allowed: only the second
      // one put lines of a secret file into this chat's context, and that
      // one is what the fetch gate has to remember.
      const taint = secretGate.taintOf(match.path);
      if (taint && !printedSecret) printedSecret = { path: match.path, pattern: taint };
      continue;
    }
    hidden.push({ path: match.path, lines: match.matchCount, pattern });
  }
  const hiddenNote = hidden.length
    ? `${hidden.reduce((total, file) => total + file.lines, 0)} matching lines in ${
        hidden.length
      } secret file${hidden.length === 1 ? '' : 's'} (${hidden
        .map((file) => `\`${file.path}\` matched ${file.pattern}`)
        .join(
          '; ',
        )}) were hidden — search prints lines, and a secret read by search is a secret read. ` +
      'Read the file with read_file to ask the user, or narrow the search with an include glob.'
    : '';
  return { kept, hiddenNote, printedSecret };
}

/**
 * What this search did NOT look at, said in the order the caller needs it.
 *
 * A search that opened nothing has to say why, or its "no matches" reads as
 * "this text is not in the tree": the tool's own noise list prunes
 * `.forge/sessions/`, and a search rooted inside that folder answered
 * "no matches" for `session_start`, which every session log begins with —
 * an agent that believed it stopped looking for logs it had not opened.
 * Three causes, three sentences: a rule the tool dropped because it would
 * have pruned the root (nothing was skipped, and the caller should know the
 * rule was dropped), an `include` that named a path that is not there, and
 * a glob that skips gitignored files.
 *
 * Called only when the crawl matched no file at all, which is the one outcome
 * that has to explain itself rather than show something.
 */
export function searchCodeNoMatchResult(
  found: SearchCodeFound,
  request: SearchCodeRequest,
): string {
  const { rootDir, workspaceRoot, skippedExcludes, gitignoredRoot } = found;
  const skipNotes: string[] = [];
  if (skippedExcludes.length > 0) {
    skipNotes.push(
      `[Note: this search DROPPED the tool's own exclusions ` +
        `${skippedExcludes.map((glob) => `\`${glob}\``).join(', ')}, because the folder it was ` +
        `rooted at (${rootDir}) is inside them — applied, they would have pruned the folder the ` +
        `caller named and left nothing to open. Everything under that folder was searched, so ` +
        `this miss is real.]`,
    );
  }
  // Against the workspace root, as the scope resolver judged it: an include
  // naming one existing file roots the crawl AT that file, so resolving the
  // include against rootDir doubled the path and reported a real file missing.
  const includeNote = missingIncludeNote(request.include, workspaceRoot);
  if (includeNote) skipNotes.push(`[${includeNote.trimStart()}]`);
  else if (isGlobInclude(request.include)) {
    const excludes = SEARCH_EXCLUDES.map((glob) => '`' + glob + '`').join(', ');
    const toolExcludes = `The tool ${request.includeIgnored ? 'still' : 'also'} keeps ${excludes} out of a crawl — name the file or folder in full in \`include\` to search inside one.`;
    if (gitignoredRoot) skipNotes.push(` ${gitignoredGlobNote(gitignoredRoot)}`);
    else {
      skipNotes.push(
        request.includeIgnored
          ? ` Gitignored files were searched. ${toolExcludes}`
          : ` A glob can skip gitignored files; set include_ignored: true to search them. ${toolExcludes}`,
      );
    }
  }
  const mode = request.literal ? 'plain-text' : 'ripgrep-regex';
  const scopeNote = path.isAbsolute(request.include)
    ? ' (absolute include paths are searched from their named path)'
    : ' (relative include globs are anchored at the workspace root)';
  const unreadableNote = skippedUnreadableNote(found.skippedUnreadable);
  return (
    `No matches found for "${request.query}" in ${request.include} ` +
    `(${mode} search${scopeNote}).` +
    skipNotes.filter(Boolean).join(' ') +
    (unreadableNote ? `\n[Note: ${unreadableNote}]` : '')
  );
}

/** `offset` pages by FILE, so it is applied to everything ripgrep reported
 *  before the secret gate removes any: a page is the same set of files
 *  whatever the gate does to it, and an offset that shifted with the number
 *  of secret files would make the next page different every time. */
export function searchCodePastEndNote(
  crawled: SearchCodeMatch[],
  request: SearchCodeRequest,
): string {
  const lastPage = Math.max(0, crawled.length - request.maxResults);
  return (
    `[offset ${request.offset} is past the end: "${request.query}" matched ${crawled.length} file${
      crawled.length === 1 ? '' : 's'
    } in total, so the last page starts at offset ${lastPage}. Lower the offset, ` +
    'or narrow the include glob.]'
  );
}

/**
 * The one line that says whether what the caller has is everything.
 *
 * `max_results` stops the crawl at the file limit, so a result of twenty
 * files used to read the same whether forty more matched or none did — an
 * agent that assumed "twenty" meant "all" stopped looking and reported
 * absence for something present. The note names the offset that continues
 * this search, so paging is one call rather than a re-search with a
 * guessed glob. When the crawl saw every file and the caller paged, the
 * note says so, or the model keeps asking for pages that do not exist.
 */
export function searchCodePagingNote(
  keptCount: number,
  crawledCount: number,
  moreRemains: boolean,
  request: SearchCodeRequest,
): string {
  return moreRemains
    ? `${keptCount} matching file${keptCount === 1 ? '' : 's'} shown${
        request.offset > 0 ? `, the first ${request.offset} skipped` : ''
      }; more matching files exist beyond this page — call again with offset ${
        request.offset + request.maxResults
      } to see the next ${request.maxResults}, or narrow the include glob.`
    : request.offset > 0
      ? `That is the last page: "${request.query}" matched ${crawledCount} file${
          crawledCount === 1 ? '' : 's'
        } in total, and this call skipped the first ${request.offset}.`
      : '';
}

/** The match list in the mode the caller asked for. The three modes share one
 *  crawl; each keeps less of what the crawl already reports. */
function renderSearchCodeBody(
  kept: SearchCodeMatch[],
  lineLimit: number,
  output: SearchCodeOutputMode,
): string {
  return output === 'files'
    ? renderSearchCodePaths(kept, lineLimit)
    : output === 'count'
      ? renderSearchCodeCounts(kept, lineLimit)
      : renderSearchCodeMatches(kept, lineLimit);
}

const MAX_SKIPPED_FILES_IN_NOTE = 5;

export function skippedUnreadableNote(files: readonly string[] | undefined): string {
  if (!files || files.length === 0) return '';
  const shown = files.slice(0, MAX_SKIPPED_FILES_IN_NOTE).map((file) => `\`${file}\``);
  const extra = files.length - shown.length;
  const list = extra > 0 ? `${shown.join(', ')}, and ${extra} more` : shown.join(', ');
  return `Skipped ${files.length} unreadable file${files.length === 1 ? '' : 's'}: ${list}.`;
}

/** The result text: the body, then the notes the caller needs to judge what it is
 *  holding, capped to the search result budget. */
export function renderSearchCodeResult(input: {
  request: SearchCodeRequest;
  kept: SearchCodeMatch[];
  lineLimit: number;
  hiddenNote: string;
  pagingNote: string;
  gitignoredRoot: string | undefined;
  skippedUnreadable?: readonly string[] | undefined;
}): string {
  const body = renderSearchCodeBody(input.kept, input.lineLimit, input.request.output);
  const unreadableNote = skippedUnreadableNote(input.skippedUnreadable);
  return capResultText(
    [
      body,
      ...(input.request.contextNote ? [`[${input.request.contextNote}]`] : []),
      ...(input.pagingNote ? [`[${input.pagingNote}]`] : []),
      ...(input.hiddenNote ? [`[Note: ${input.hiddenNote}]`] : []),
      ...(unreadableNote ? [`[Note: ${unreadableNote}]`] : []),
      ...(input.gitignoredRoot ? [gitignoredGlobNote(input.gitignoredRoot)] : []),
    ].join('\n'),
    MAX_SEARCH_RESULT_CHARS,
    'grep_search',
    'Narrow the search with a more specific query or an `include` glob.',
  );
}
