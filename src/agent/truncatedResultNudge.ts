import type { ChatMessage } from '../llm/types';
import { isCapTruncated } from '../tools/resultCap';

/** Add a concrete narrowing instruction to truncated tool results in the model-facing copy.
 * Never mutate `conv.messages`; rebuild the nudge each round so it cannot accumulate.
 */

/** Tools whose cap is a search breadth the model can narrow with a query/glob. */
const SEARCH_TOOLS = new Set([
  'grep_search',
  'find_files',
  'search_codebase',
  // History rows: a session saved before the rename still names `search_code`.
  'search_code',
]);

function nudgeFor(toolName: string | undefined): string {
  if (toolName && SEARCH_TOOLS.has(toolName)) {
    return (
      '\n\n[Forge: this result was truncated to fit the context. Do not re-run the same ' +
      'search — it will cut at the same point. Re-run it narrower: a more specific query, ' +
      'or an `include` glob (e.g. "src/**/*.ts"), so the full result fits.]'
    );
  }
  // read_file and the MCP/other caps: the result is a slice of a larger thing,
  // so the lever is to page through it or read a smaller range, not to re-run.
  return (
    '\n\n[Forge: this result was truncated to fit the context. Do not re-run the same ' +
    'call — it will cut at the same point. Read a smaller range, or page the rest with ' +
    '`read_tool_result`, so you get the part you need without re-fetching what you have.]'
  );
}

/**
 * Appends a narrowing nudge to each tool result that `capResultText` cut.
 *
 * Returns the SAME array reference when nothing changed, and clones only the
 * truncated messages — `prepareMessages` runs this on every tool round over
 * transcripts that are usually not truncated.
 */
export function nudgeTruncatedResults(messages: ChatMessage[]): ChatMessage[] {
  let changed = false;
  const result = messages.map((message) => {
    if (message.role !== 'tool') return message;
    if (typeof message.content !== 'string') return message;
    if (!isCapTruncated(message.content)) return message;
    changed = true;
    return { ...message, content: message.content + nudgeFor(message.name) };
  });
  return changed ? result : messages;
}
