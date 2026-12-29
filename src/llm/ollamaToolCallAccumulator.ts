import type { ToolCall } from './types';
import { parseJson } from '../util/jsonInput';
import type { OllamaToolCallChunk } from './ollamaResponse';

/** One tool call being rebuilt from stream frames. */
export interface OllamaToolCallAccumulator {
  name: string;
  arguments: string;
}

/**
 * True when `value` is a whole argument object rather than a text fragment.
 *
 * Ollama's native API hands back parsed arguments (`map[string]any` in its own
 * `api.ToolCallFunction`), so an object means "this frame carries whole
 * arguments", while a string is what a fragmenting provider sends. That
 * difference is what makes a repeated tool name tellable apart from a new call.
 */
function argumentsAreWhole(value: unknown): boolean {
  return typeof value === 'object' && value !== null;
}

/** True when accumulated text is a complete, non-empty argument object. */
function argumentsAreComplete(argumentsText: string): boolean {
  if (!argumentsText || argumentsText === '{}') return false;
  return parseJson(argumentsText).ok;
}

/** Detect a new call when Ollama reuses an index; repeated partial headers remain the same call. */
function opensNewCall(
  acc: OllamaToolCallAccumulator,
  incomingName: string | undefined,
  incomingArguments: unknown,
): boolean {
  if (incomingName && acc.name && acc.name !== incomingName) return true;
  return (
    argumentsAreWhole(incomingArguments) &&
    argumentsAreComplete(acc.arguments) &&
    JSON.stringify(incomingArguments) !== acc.arguments
  );
}

/** Next slot key past `from` that no accumulated call occupies. */
function freeSlotKey(toolAccum: Map<number, OllamaToolCallAccumulator>, from: number): number {
  let key = from;
  while (toolAccum.has(key)) key += 1;
  return key;
}

// Ollama-native delivers whole tool arguments, so there are no argument deltas
// to report through onToolCallProgress.
export function accumulateToolCalls(
  chunks: OllamaToolCallChunk[] | undefined,
  toolAccum: Map<number, OllamaToolCallAccumulator>,
): void {
  if (!chunks?.length) return;
  const seenInFrame = new Set<string>();
  chunks.forEach((toolCall, position) => {
    const incomingName = toolCall.function?.name;
    const incomingArguments = toolCall.function?.arguments;
    const declaredIndex = toolCall.function?.index ?? position;
    const occurrence = `${declaredIndex}:${JSON.stringify([incomingName, incomingArguments])}`;
    const repeatedInFrame = seenInFrame.has(occurrence);
    seenInFrame.add(occurrence);
    let key = declaredIndex;
    const current = toolAccum.get(key);
    if (current && (repeatedInFrame || opensNewCall(current, incomingName, incomingArguments))) {
      key = freeSlotKey(toolAccum, declaredIndex);
    }
    let acc = toolAccum.get(key);
    if (!acc) {
      acc = { name: '', arguments: '' };
      toolAccum.set(key, acc);
    }
    // Only `arguments` fragments across frames; the name arrives whole in the
    // frame that opens the call. Appending every name frame assumed otherwise,
    // so a provider that repeats the name produced "search_codesearch_code" —
    // an unknown tool, every time. Genuine fragmentation still concatenates:
    // only a repeat of what is already accumulated is dropped.
    if (incomingName && !acc.name.includes(incomingName)) acc.name += incomingName;
    if (incomingArguments !== undefined) {
      if (typeof incomingArguments === 'string') {
        acc.arguments += incomingArguments;
      } else {
        // Whole-object arguments repair or confirm the slot, never concatenate:
        // two `{...}` payloads glued together are not parseable JSON.
        const incomingText = JSON.stringify(incomingArguments);
        if (!argumentsAreComplete(acc.arguments) || incomingText === acc.arguments) {
          acc.arguments = incomingText;
        }
      }
    }
  });
}

export function flushToolCalls(
  toolAccum: Map<number, OllamaToolCallAccumulator>,
  onToolCalls: ((calls: ToolCall[]) => void) | undefined,
): void {
  if (!onToolCalls || toolAccum.size === 0) return;
  const calls: ToolCall[] = [...toolAccum.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, acc]) => ({
      id: `call_ollama_${index}`,
      type: 'function',
      function: {
        name: acc.name,
        arguments: acc.arguments,
      },
    }));
  onToolCalls(calls);
}
