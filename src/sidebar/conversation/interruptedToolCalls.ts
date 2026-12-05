/** Close tool calls that were still running when Forge stopped, so restored transcripts are valid.
 * Re-export from `sessionPersistence.ts` for existing consumers.
 */
import type { ChatMessage } from '../../llm/types';

/** Result synthesized for a tool call interrupted by reload; classifiers must treat it as UNKNOWN.
 * It is neither a failure prefix nor evidence of completion.
 */
export const TOOL_INTERRUPTED_RESULT =
  'Forge was reloaded while this tool call was running. Its result is unknown; inspect the workspace before deciding whether to rerun it.';

/**
 * A reload can occur after the assistant has announced tool calls but before
 * the host has appended every result. Close those calls with an explicit
 * unknown outcome so strict chat templates remain valid and the next turn does
 * not pretend the tool completed.
 */
export function repairInterruptedToolCalls(messages: ChatMessage[]): ChatMessage[] {
  const answered = new Set<string>();
  for (const message of messages) {
    if (message.role === 'tool' && typeof message.tool_call_id === 'string') {
      answered.add(message.tool_call_id);
    }
  }
  const repaired: ChatMessage[] = [];
  for (const message of messages) {
    repaired.push(message);
    if (message.role !== 'assistant' || !message.tool_calls?.length) continue;
    for (const call of message.tool_calls) {
      if (answered.has(call.id)) continue;
      repaired.push({
        role: 'tool',
        content: TOOL_INTERRUPTED_RESULT,
        tool_call_id: call.id,
        name: call.function.name,
      });
    }
  }
  return repaired;
}
