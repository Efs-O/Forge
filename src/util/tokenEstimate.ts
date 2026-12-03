import type { ChatMessage, ContentPart } from '../llm/types';

/** Conservative chars-per-token estimate for mixed prompts. Slight
 * overestimation is safer for compaction than understating context usage.
 */
export const CHARS_PER_TOKEN = 3.1;

/** Pessimistic conversion for a proposal that has not been tokenized yet. */
export const COMPACTION_CHARS_PER_TOKEN = 2.5;

/** Tool results use a separate conservative rate because source and JSON text
 * tokenize differently from assistant prose. Overestimation costs excerpting;
 * underestimation can overrun the context slot.
 */
const TOOL_RESULT_CHARS_PER_TOKEN = 3.4;

/** Floor for prompt content `estimateTokens` cannot see: the injected system
 * prompt plus chat-template framing. Large instruction files can exceed it.
 */
export const SYSTEM_AND_TEMPLATE_OVERHEAD = 900;

/** Measured image ceiling (~1,050 tokens); 1,100 covers rounding/tokenizer variation. */
export const IMAGE_PART_TOKENS = 1100;

/**
 * Character cost of one content part for char-measured budgets (compaction).
 * An image costs its token ceiling converted at the caller's rate, never its
 * base64 payload: a 300 KB photo is ~1,100 tokens to the model, not 410K chars.
 */
export function contentPartCostChars(part: ContentPart, charsPerToken: number): number {
  return part.type === 'image_url'
    ? Math.ceil(IMAGE_PART_TOKENS * charsPerToken)
    : part.text.length;
}

/** Chat-template delimiters for each message appended after a measured request. */
export const ADDED_MESSAGE_TOKENS = 16;

export function estimateTokenParts(messages: ChatMessage[]): { text: number; images: number } {
  let text = 0;
  let images = 0;
  for (const m of messages) {
    let chars = 0;
    if (typeof m.content === 'string') {
      chars += m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part.type === 'text') chars += part.text.length;
        else if (part.type === 'image_url') images += IMAGE_PART_TOKENS;
      }
    }
    if (m.tool_calls?.length) chars += JSON.stringify(m.tool_calls).length;
    // `reasoning` is deliberately NOT counted: it is kept on the message for the
    // sidebar's thinking pane and is not what gets sent. Counting it inflated
    // the estimate by the whole turn's thinking, since ToolCallingLoop attaches
    // reasoning to EVERY tool-call round. What IS sent under preserve_thinking
    // is `reasoning_content`, set only on the model-facing copy, so that counts.
    if (m.reasoning_content) chars += m.reasoning_content.length;
    const rate = m.role === 'tool' ? TOOL_RESULT_CHARS_PER_TOKEN : CHARS_PER_TOKEN;
    text += Math.ceil(chars / rate);
  }
  return { text, images };
}

export function estimateTokens(messages: ChatMessage[]): number {
  const { text, images } = estimateTokenParts(messages);
  return text + images;
}

/** Token cost of the tool schemas, which the chat template renders into every prompt. */
export function estimateToolTokens(definitions: unknown[]): number {
  return Math.ceil(JSON.stringify(definitions).length / CHARS_PER_TOKEN);
}

export interface EstimatedContextParts {
  instructions: number;
  tools: number;
  conversation: number;
}

/** Estimated composition of one model-facing request: system prompt, tool schemas, the rest. */
export function estimateContextParts(
  messages: ChatMessage[],
  toolTokens: number,
): EstimatedContextParts {
  return {
    instructions: estimateTokens(messages.filter((message) => message.role === 'system')),
    tools: toolTokens,
    conversation: estimateTokens(messages.filter((message) => message.role !== 'system')),
  };
}

/**
 * Attribute a measured context total by the proportions of an estimate. The
 * returned values always sum to the provider-reported total.
 */
export function scaleContextParts(
  parts: EstimatedContextParts,
  used: number,
): EstimatedContextParts {
  const totalEstimate = parts.instructions + parts.tools + parts.conversation;
  const measured = Math.max(0, Math.round(used));
  if (totalEstimate <= 0) return { instructions: 0, tools: 0, conversation: measured };
  const instructions = Math.floor((measured * parts.instructions) / totalEstimate);
  const tools = Math.floor((measured * parts.tools) / totalEstimate);
  return { instructions, tools, conversation: measured - instructions - tools };
}
