import type { ChatMessage, ContentPart } from '../llm/types';
import type { RegisteredTool, ToolHandlerContext } from './ToolRegistry';
import { DEFAULT_TOOL_OUTPUT_LIMITS } from './toolOutputLimits';

const MAX_TOOL_RESULT_READ_CEILING = 24_000;

const MODE_GUIDANCE =
  'Use exactly one mode: tool_call_id (an exact id, a unique prefix of 8 or more characters, or a tool name), query to search, or message_index for an exact user/assistant message.';

function rawResult(
  messages: readonly ChatMessage[] | undefined,
  toolCallId: string,
): { toolCallId: string; text: string; matchedBy?: string } | undefined {
  const results =
    messages?.filter(
      (message) =>
        message.role === 'tool' &&
        typeof message.tool_call_id === 'string' &&
        typeof message.content === 'string',
    ) ?? [];
  const exact = results.find((message) => message.tool_call_id === toolCallId);
  if (exact && typeof exact.tool_call_id === 'string' && typeof exact.content === 'string') {
    return { toolCallId: exact.tool_call_id, text: exact.content };
  }
  if (toolCallId.length < 8) return undefined;
  const matches = results.filter(
    (message) =>
      typeof message.tool_call_id === 'string' && message.tool_call_id.startsWith(toolCallId),
  );
  const match = matches.length === 1 ? matches[0] : undefined;
  if (match && typeof match.tool_call_id === 'string' && typeof match.content === 'string') {
    return { toolCallId: match.tool_call_id, text: match.content };
  }
  // A tool NAME where an id belongs: `{"tool_call_id": "read_file"}` (measured
  // 2026-11-22, session cf3c7470-749c-4de5-b7ff-f4de886edc62.jsonl row 372,
  // after the model had just read code with read_file). The name is what the
  // model has, so answer it with the last result that tool produced and say so
  // in the header — the id it read is named there, so nothing is hidden.
  const byName = results.filter((message) => message.name === toolCallId);
  const last = byName[byName.length - 1];
  return last && typeof last.tool_call_id === 'string' && typeof last.content === 'string'
    ? {
        toolCallId: last.tool_call_id,
        text: last.content,
        matchedBy: `the most recent ${toolCallId} result`,
      }
    : undefined;
}

function modeError(detail: string): string {
  return `Error: ${detail} ${MODE_GUIDANCE}`;
}

function hasMode(args: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(args, key);
}

function textContent(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is ContentPart & { type: 'text' } => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

function rangeOptions(
  args: Record<string, unknown>,
  limit: number,
): { offset: number; maxChars: number; clamped: boolean } | string {
  const offset = args['offset'] ?? 0;
  const maxChars = args['max_chars'] ?? limit;
  if (!Number.isInteger(offset) || (offset as number) < 0) {
    return modeError('The offset must be a non-negative integer.');
  }
  if (!Number.isInteger(maxChars) || (maxChars as number) < 1) {
    return modeError(`max_chars must be a positive integer, capped at ${limit}.`);
  }
  return {
    offset: offset as number,
    maxChars: Math.min(maxChars as number, limit),
    clamped: (maxChars as number) > limit,
  };
}

function readRange(args: Record<string, unknown>, context?: ToolHandlerContext): string {
  const toolCallId = args['tool_call_id'];
  if (typeof toolCallId !== 'string' || toolCallId.length === 0) {
    return modeError('tool_call_id must be a non-empty string.');
  }
  const limit =
    context?.outputLimits?.resultPageChars ?? DEFAULT_TOOL_OUTPUT_LIMITS.resultPageChars;
  const range = rangeOptions(args, limit);
  if (typeof range === 'string') return range;
  const result = rawResult(context?.conversationMessages, toolCallId);
  if (result === undefined) {
    // A bare "not found" left an agent passing a background execution id here and
    // then retrying it, so name the two ways an id misses and the way back.
    return (
      `Error: no text tool result with call ID "${toolCallId}" exists in this conversation. ` +
      'The id must be a `tool_call_id` from a result still in this conversation — a background ' +
      'execution id (`exec-…`) is not one, use `list_executions` or `monitor_execution` for ' +
      'those. To find an earlier result, call `read_tool_result` with `query`, or re-run the ' +
      'tool you need.'
    );
  }
  const canonicalToolCallId = result.toolCallId;
  const text = result.text;
  const clampNote = range.clamped
    ? `max_chars clamped to ${String(limit)}; use offset to page further.\n`
    : '';
  if (range.offset >= text.length) {
    return `${clampNote}Tool result ${canonicalToolCallId}: requested offset ${range.offset} is beyond its ${text.length} characters.`;
  }
  const end = Math.min(text.length, range.offset + range.maxChars);
  const matched = result.matchedBy ? ` (${result.matchedBy})` : '';
  return `${clampNote}Tool result ${canonicalToolCallId}${matched}, chars ${range.offset}-${end} of ${text.length}:\n${text.slice(range.offset, end)}`;
}

function readMessage(
  args: Record<string, unknown>,
  messages: readonly ChatMessage[],
  limit: number,
): string {
  const index = args['message_index'];
  if (!Number.isInteger(index) || (index as number) < 0) {
    return modeError('message_index must be a non-negative integer.');
  }
  const messageIndex = index as number;
  const message = messages[messageIndex];
  if (!message) return modeError(`message_index ${messageIndex} is outside this conversation.`);
  if (message.role === 'tool') {
    if (typeof message.tool_call_id !== 'string' || message.tool_call_id.length === 0) {
      return modeError(
        `message_index ${messageIndex} is a tool result; use its tool_call_id "${message.tool_call_id ?? ''}" instead.`,
      );
    }
    return readRange(
      {
        tool_call_id: message.tool_call_id,
        ...(args['offset'] !== undefined ? { offset: args['offset'] } : {}),
        ...(args['max_chars'] !== undefined ? { max_chars: args['max_chars'] } : {}),
      },
      {
        beforeMutate: () => undefined,
        conversationMessages: messages,
        outputLimits: { ...DEFAULT_TOOL_OUTPUT_LIMITS, resultPageChars: limit },
      },
    );
  }
  if (message.role !== 'user' && message.role !== 'assistant') {
    return modeError(`message_index ${messageIndex} is not a user or assistant message.`);
  }
  const range = rangeOptions(args, limit);
  if (typeof range === 'string') return range;
  const text = textContent(message.content);
  if (range.offset >= text.length) {
    return `Message ${messageIndex}: requested offset ${range.offset} is beyond its ${text.length} characters.`;
  }
  const end = Math.min(text.length, range.offset + range.maxChars);
  return `Message ${messageIndex} (${message.role}), chars ${range.offset}-${end} of ${text.length}:\n${text.slice(range.offset, end)}`;
}

interface SearchHit {
  role: ChatMessage['role'];
  messageIndex: number;
  toolCallId?: string;
  offset: number;
  excerpt: string;
}

const SEARCH_EXCERPT_CHARS = 300;

function caseInsensitiveOffset(text: string, query: string): number {
  const folded = text.toLowerCase();
  const foldedOffset = folded.indexOf(query.toLowerCase());
  if (foldedOffset < 0 || folded.length === text.length) return foldedOffset;

  const originalOffsets: number[] = [];
  for (let originalOffset = 0; originalOffset < text.length; ) {
    const codePoint = text.codePointAt(originalOffset);
    if (codePoint === undefined) break;
    const character = String.fromCodePoint(codePoint);
    for (let index = 0; index < character.toLowerCase().length; index += 1) {
      originalOffsets.push(originalOffset);
    }
    originalOffset += character.length;
  }
  return originalOffsets[foldedOffset] ?? -1;
}

function searchHits(messages: readonly ChatMessage[], query: string): SearchHit[] {
  const hits: SearchHit[] = [];
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const message = messages[messageIndex];
    if (
      !message ||
      message.internal === true ||
      (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'tool')
    ) {
      continue;
    }
    const text = textContent(message.content);
    const offset = caseInsensitiveOffset(text, query);
    if (offset < 0) continue;
    const start = Math.max(0, offset - Math.floor((SEARCH_EXCERPT_CHARS - query.length) / 2));
    const end = Math.min(text.length, start + SEARCH_EXCERPT_CHARS);
    const adjustedStart = Math.max(0, end - SEARCH_EXCERPT_CHARS);
    hits.push({
      role: message.role,
      messageIndex,
      ...(message.role === 'tool' && typeof message.tool_call_id === 'string'
        ? { toolCallId: message.tool_call_id }
        : {}),
      offset,
      excerpt: text.slice(adjustedStart, end),
    });
  }
  return hits;
}

function renderHit(hit: SearchHit): string {
  const toolId =
    hit.toolCallId === undefined ? '' : `, tool_call_id ${JSON.stringify(hit.toolCallId)}`;
  return `[${hit.role} message_index ${hit.messageIndex}${toolId}, character offset ${hit.offset}]\n${hit.excerpt}`;
}

function readSearch(
  args: Record<string, unknown>,
  messages: readonly ChatMessage[],
  limit: number,
): string {
  const query = args['query'];
  if (typeof query !== 'string' || query.length < 2 || query.length > 200) {
    return modeError('query must contain between 2 and 200 characters.');
  }
  const maxMatches = args['max_matches'] ?? 6;
  if (!Number.isInteger(maxMatches) || (maxMatches as number) < 1) {
    return modeError('max_matches must be an integer from 1 to 10.');
  }
  const hits = searchHits(messages, query);
  if (hits.length === 0) {
    return `No matches for ${JSON.stringify(query)}. Use tool_call_id to read an exact tool result or message_index to read an exact user/assistant message.`;
  }

  const base = `Search results for ${JSON.stringify(query)} (newest first):`;
  let selected = hits.slice(0, Math.min(maxMatches as number, 10));
  const render = (): string => {
    const omitted = hits.length - selected.length;
    const notice =
      omitted > 0
        ? `\n\n${omitted} of ${hits.length} matching messages not shown; use a narrower query to see more.`
        : '';
    return `${base}\n${selected.map(renderHit).join('\n\n')}${notice}`;
  };
  while (selected.length > 0 && render().length > limit) {
    selected = selected.slice(0, -1);
  }
  if (selected.length === 0) {
    return `Search found ${hits.length} matching messages, but none fit within the output limit; ${hits.length} matches not shown. Use a narrower query.`;
  }
  return render();
}

function readToolResult(args: Record<string, unknown>, context?: ToolHandlerContext): string {
  const modes = ['tool_call_id', 'query', 'message_index'].filter((key) => hasMode(args, key));
  const messages = context?.conversationMessages ?? [];
  const limit =
    context?.outputLimits?.resultPageChars ?? DEFAULT_TOOL_OUTPUT_LIMITS.resultPageChars;
  if (modes.length === 2 && modes.includes('query') && modes.includes('message_index')) {
    // `message_index` is often added as an attempted search scope. Search can
    // answer that request directly and still returns the matching index.
    return readSearch(args, messages, limit);
  }
  if (modes.length !== 1) return modeError(`Received ${modes.length} modes;`);
  switch (modes[0]) {
    case 'tool_call_id':
      return readRange(args, context);
    case 'query':
      return readSearch(args, messages, limit);
    case 'message_index':
      return readMessage(args, messages, limit);
    default:
      return modeError('No supported mode was selected.');
  }
}

/** Read or search earlier conversation content, including text before compaction. */
export function makeReadToolResultTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'read_tool_result',
        description:
          'Search and read earlier text in this conversation, including messages before a compaction. ' +
          'Use exactly one mode: query (literal search), tool_call_id (an exact id, a unique ' +
          'prefix of 8 or more, or a tool name), ' +
          'or message_index (any message or tool row by its zero-based index).',
        parameters: {
          type: 'object',
          properties: {
            tool_call_id: {
              type: 'string',
              minLength: 1,
              description:
                'Tool-result mode: the exact id, a unique prefix of 8 or more characters, or the ' +
                "tool's name — the name reads that tool's most recent result. Refused when a " +
                'prefix is shorter than 8 or matches more than one result, or when nothing here ' +
                'matches.',
            },
            query: {
              type: 'string',
              minLength: 2,
              maxLength: 200,
              description: 'Search mode: literal case-insensitive text to find.',
            },
            message_index: {
              type: 'integer',
              minimum: 0,
              description:
                'Exact-message mode: zero-based conversation message index, including tool results.',
            },
            max_matches: {
              type: 'integer',
              minimum: 1,
              maximum: 10,
              description: 'Search result limit (1 to 10); defaults to 6.',
            },
            offset: {
              type: 'integer',
              minimum: 0,
              description: 'Exact-mode zero-based character offset.',
            },
            max_chars: {
              type: 'integer',
              minimum: 1,
              maximum: MAX_TOOL_RESULT_READ_CEILING,
              description:
                "Exact-mode characters to return; the default scales with the model's context.",
            },
          },
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    autoApprove: true,
    handler: async (args, context) => readToolResult(args, context),
  };
}
