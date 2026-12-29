import type { ChatMessage } from '../llm/types';
import { isCapTruncated } from '../tools/resultCap';
import { isJsonObject, parseJson } from '../util/jsonInput';

/** Mark a `read_file` result stale only when an earlier complete result for that path exists.
 * Check backward only and modify the model-facing copy; preserve transcript bytes and prompt prefix.
 */

/** Marker text appended to the later result. */
function rereadNotice(path: string): string {
  return (
    `\n\n[Forge: this replaces your earlier read of ${path}. ` +
    `That earlier copy is stale; use this one.]`
  );
}

/**
 * A result that is not a complete copy of the file must never stand in as the
 * authoritative later read, and must never be annotated: for an error or a
 * truncation notice, the text IS the information (it tells the model to retry
 * or to page through `read_tool_result`).
 */
function isCompleteRead(content: string): boolean {
  if (content.length === 0) return false;
  if (content.startsWith('Error') || content.startsWith('[Forge:')) return false;
  return !isCapTruncated(content);
}

function readFilePath(argumentsJson: string): string | undefined {
  const result = parseJson(argumentsJson);
  if (!result.ok || !isJsonObject(result.value)) return undefined;
  const args = result.value;
  // A ranged read is part of the file. Counting it as a copy tagged a read of
  // lines 51-100 as replacing the earlier whole-file read, "stale; use this one".
  // Read both range spellings so persisted calls remain recognizable.
  if (args['offset'] != null || args['limit'] != null) return undefined;
  if (args['start_line'] != null || args['end_line'] != null) return undefined;
  const path = args['file_path'] ?? args['path'];
  if (typeof path !== 'string' || path.length === 0) return undefined;
  // Same file reached as "src\\a.ts" and "src/a.ts" is the same file.
  return path.replace(/\\/g, '/');
}

/** The read_file paths of one assistant message's calls, by tool_call_id. */
function readPathsOf(message: ChatMessage): Map<string, string> {
  const paths = new Map<string, string>();
  for (const call of message.tool_calls ?? []) {
    if (call.function.name !== 'read_file') continue;
    const path = readFilePath(call.function.arguments);
    if (path !== undefined) paths.set(call.id, path);
  }
  return paths;
}

export function annotateRereads(messages: ChatMessage[]): ChatMessage[] {
  // Pair by tool_call_id within the assistant message the result answers, never
  // across the conversation: engines number calls per reply (Strata sends
  // call_0, call_1 in every turn), so a conversation-wide map let the latest
  // call_1 read stamp "replaces your earlier read of <latest file>" onto every
  // earlier call_1 result - a false note, rewritten each round, which also
  // changed an early message every turn and made the engine re-read the prompt.
  if (
    !messages.some(
      (m) => m.role === 'assistant' && m.tool_calls?.some((c) => c.function.name === 'read_file'),
    )
  ) {
    return messages;
  }

  // Track which paths have already been completely read.
  const seenPaths = new Set<string>();
  let readPathById = new Map<string, string>();

  let changed = false;
  const result = messages.map((message) => {
    if (message.role === 'assistant') {
      readPathById = readPathsOf(message);
      return message;
    }
    if (message.role !== 'tool' || message.tool_call_id === undefined) return message;
    if (typeof message.content !== 'string' || !isCompleteRead(message.content)) return message;
    const path = readPathById.get(message.tool_call_id);
    if (path === undefined) return message;
    if (!seenPaths.has(path)) {
      // First complete read of this path — record it and move on.
      seenPaths.add(path);
      return message;
    }
    // A later complete read of a path already seen — append the note.
    changed = true;
    return { ...message, content: message.content + rereadNotice(path) };
  });
  return changed ? result : messages;
}
