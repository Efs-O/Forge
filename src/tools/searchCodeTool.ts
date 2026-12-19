/**
 * `grep_search`: the seam between a call and its result. The ripgrep crawl itself
 * is `searchCodeCrawl.ts`; what the caller asked for is `searchCodeRequest.ts`; the
 * definition the model reads is `searchCodeSchema.ts`; the secret gate and the
 * notes over what came back are `searchCodeResult.ts`.
 *
 * Split out of `dirTools.ts` because search reads file *contents*. A hit in
 * `.env` prints a secret into the transcript without ever asking for one, so this
 * family owns the drop-and-count rule: `secretPaths.ts` decides what is a secret,
 * `searchCodeResult.ts` applies it to what ripgrep found. `find_files` names files
 * without reading them, so it has no such rule and stays in `dirTools.ts`.
 *
 * The three `output` modes share one crawl: `files` and
 * `count` keep less of what the crawl already reports, rather than running
 * `rg -l` / `rg -c`. Real ripgrep answers `--json -l` and `--json -c` as plain
 * text, not JSON, so those modes would have needed a second parser and a second
 * secret-gate path — and the gate is the part that must not fork.
 */
import * as vscode from 'vscode';
import type { RegisteredTool } from './ToolRegistry';
import type { ForgeConfig } from '../config/types';
import { secretPatternForArgument, secretPatternForTaint } from './secretPaths';
import { resolveWorkspacePath } from '../util/WorkspacePaths';
import { DEFAULT_TOOL_OUTPUT_LIMITS } from './toolOutputLimits';
import { resolveRipgrep, type RipgrepResolution } from './RipgrepResolver';
import { parseSearchCodeArgs, runSearchCodeCrawl, spansLines } from './searchCodeRequest';
import { searchCodeDefinition } from './searchCodeSchema';
import {
  applySecretGate,
  renderSearchCodeResult,
  searchCodeNoMatchResult,
  searchCodePastEndNote,
  searchCodePagingNote,
  skippedUnreadableNote,
  type SearchCodeSecretGate,
} from './searchCodeResult';

export { SNIPPETS_PER_FILE_LIMIT } from './searchCodeCrawl';

export function makeSearchCodeTool(
  resolveCommand: () => RipgrepResolution = () => resolveRipgrep(vscode.env.appRoot),
  deps: {
    exfilTaint?: import('./exfilTaint').ExfilTaintStore;
    getConfig?: () => ForgeConfig;
    home?: string;
    platform?: NodeJS.Platform;
  } = {},
): RegisteredTool {
  /** The drop-and-count questions about one path, both read against the config and
   *  workspace roots this tool was built with. */
  const secretGate: SearchCodeSecretGate = {
    patternOf: (candidate) =>
      secretPatternForArgument(candidate, deps.getConfig?.(), resolveWorkspacePath, deps),
    taintOf: (candidate) =>
      secretPatternForTaint(candidate, deps.getConfig?.(), resolveWorkspacePath, deps),
  };
  return {
    definition: searchCodeDefinition,
    permission: 'read',
    handler: async (args, context) => {
      const request = parseSearchCodeArgs(args);
      // Say it here rather than handing back ripgrep's own complaint about a
      // pattern it never ran: the model reads `the literal "\n" is not allowed
      // in a regex` as a fault in the tool, and retries the same pattern.
      if (spansLines(request.query, request.literal)) {
        return (
          'Error: grep_search: the query spans lines, and this tool does not run ripgrep in ' +
          'multiline mode. Nothing ran. Search one line of the pattern, or split it into two ' +
          'searches, or keep the text on one line with literal: true.'
        );
      }
      const crawl = await runSearchCodeCrawl(request, resolveCommand, context?.abortSignal);
      if (!crawl.ok) return crawl.refusal;
      const found = crawl.found;
      if (found.matches.length === 0) return searchCodeNoMatchResult(found, request);
      // `offset` pages by FILE, so it is applied to everything ripgrep reported
      // before the secret gate removes any: a page is the same set of files
      // whatever the gate does to it, and an offset that shifted with the number
      // of secret files would make the next page different every time.
      const page = request.offset > 0 ? found.matches.slice(request.offset) : found.matches;
      if (page.length === 0) return searchCodePastEndNote(found.matches, request);
      const gate = applySecretGate(page, secretGate);
      // A dropped hit taints nothing: its lines never reached the chat. Lines
      // from an allow-listed `.env` did, so the chat is marked for its next
      // fetch exactly as it would have been had the read gone through `read_file`.
      if (gate.printedSecret)
        (context?.exfilTaint ?? deps.exfilTaint)?.markConversationReadSecret(
          context?.conversationId,
          gate.printedSecret.pattern,
          gate.printedSecret.path,
        );
      const pagingNote = searchCodePagingNote(
        gate.kept.length,
        found.matches.length,
        found.moreRemains,
        request,
      );
      const unreadableNote = skippedUnreadableNote(found.skippedUnreadable);
      if (gate.kept.length === 0) {
        return (
          `No matches outside secret paths for "${request.query}" in ${request.include}.` +
          `\n[${[gate.hiddenNote, unreadableNote, pagingNote].filter(Boolean).join(' ')}]`
        );
      }
      return renderSearchCodeResult({
        request,
        kept: gate.kept,
        lineLimit: context?.outputLimits?.searchLines ?? DEFAULT_TOOL_OUTPUT_LIMITS.searchLines,
        hiddenNote: gate.hiddenNote,
        pagingNote,
        gitignoredRoot: found.gitignoredRoot,
        skippedUnreadable: found.skippedUnreadable,
      });
    },
  };
}
