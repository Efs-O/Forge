import type { StreamHandlers } from './OpenAIClient';

export interface OllamaToolCallChunk {
  function?: {
    /** Ollama's own call slot. Unreliable: see `accumulateToolCalls`. */
    index?: number;
    name?: string;
    arguments?: Record<string, unknown> | string;
  };
}

export interface OllamaStreamChunk {
  message?: {
    content?: string;
    thinking?: string;
    tool_calls?: OllamaToolCallChunk[];
  };
  done?: boolean;
  done_reason?: string;
  error?: string;
  /** Ollama's own token counters, present on the `done: true` frame. */
  prompt_eval_count?: number;
  eval_count?: number;
  load_duration?: number;
  prompt_eval_duration?: number;
  eval_duration?: number;
  total_duration?: number;
}

/** Characters one frame streams (reasoning, content and tool-call arguments), for the Monitor's
 *  live speed. Ollama sends arguments as an object or a string: an object counts by its JSON text. */
export function streamedChars(message: NonNullable<OllamaStreamChunk['message']>): number {
  let chars =
    (typeof message.thinking === 'string' ? message.thinking.length : 0) +
    (typeof message.content === 'string' ? message.content.length : 0);
  for (const call of message.tool_calls ?? []) {
    const args = call.function?.arguments;
    if (typeof args === 'string') chars += args.length;
    else if (args) chars += JSON.stringify(args).length;
  }
  return chars;
}

export function safeResponseBody(body: string): string {
  return body
    .replace(/(authorization|api[_-]?key|token|secret)(["'\s:=]+)[^\s,"'}]+/gi, '$1$2[REDACTED]')
    .slice(0, 4_000);
}

/** Normalize Ollama's final counts into the shared OpenAI usage shape. */
export function reportOllamaUsage(
  chunk: OllamaStreamChunk,
  handlers: StreamHandlers,
): { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined {
  const prompt = chunk.prompt_eval_count;
  const completion = chunk.eval_count;
  if (prompt === undefined || completion === undefined) return undefined;
  if (!Number.isFinite(prompt) || !Number.isFinite(completion)) return undefined;
  const usage = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  };
  handlers.onUsage?.(usage);
  return usage;
}
