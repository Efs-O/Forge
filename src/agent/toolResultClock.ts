import type { ChatMessage } from '../llm/types';
import { localTimeOfDay } from '../util/localClock';

/** Stamp tool-result creation time into the model-facing copy so the model has a current clock.
 * Use fixed `stampedAt` and never modify the transcript; keep all round stamps for elapsed-time context.
 */
export function stampToolResultClocks(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((message) => {
    if (message.role !== 'tool' || typeof message.stampedAt !== 'number') return message;
    const stamp = `\n\n[tool result produced at ${localTimeOfDay(new Date(message.stampedAt))} local]`;
    if (typeof message.content === 'string') {
      return { ...message, content: `${message.content}${stamp}` };
    }
    // Image/multipart results: append a text part rather than reshaping the array.
    if (Array.isArray(message.content)) {
      return { ...message, content: [...message.content, { type: 'text' as const, text: stamp }] };
    }
    return message;
  });
}
