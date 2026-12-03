import type { ChatMessage } from '../llm/types';
import { isCapTruncated } from '../tools/resultCap';
import { parseJson } from '../tools/jsonInput';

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
  if (!result.ok) return undefined;
  const parsed = result.value;
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const args = parsed as Record<string, unknown>;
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

export function annotateRereads(messages: ChatMessage[]): ChatMessage[] {
  // Pair by tool_call_id, never positionally: in-process every tool row
  // carries its id, so the mapping is exact. (The session LOG drops tool
  // names, which is why the offline analyzer must pair by position — that
  // constraint does not apply here.)
  const readPathById = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== 'assistant' || !message.tool_calls) continue;
    for (const call of message.tool_calls) {
      if (call.function.name !== 'read_file') continue;
      const path = readFilePath(call.function.arguments);
      if (path !== undefined) readPathById.set(call.id, path);
    }
  }
  if (readPathById.size === 0) return messages;

  // Track which paths have already been completely read.
  const seenPaths = new Set<string>();

  let changed = false;
  const result = messages.map((message) => {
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
