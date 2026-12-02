import { endpointHostOf, isLoopbackHost } from '../config/policyYamlNodes';
import type { ModelConfig } from '../config/types';
import type { ChatMessage } from '../llm/types';

/** Preserve local-model reasoning in subsequent prompts for cache alignment; `false` opts out, and named cloud providers never receive it. */
const PRESERVING_PROVIDERS = new Set(['llama.cpp', 'openai-compatible']);

/**
 * On unless the model says otherwise: llama.cpp (Forge spawns it on this
 * machine), and an openai-compatible server on this machine (Strata, Maya). A
 * remote openai-compatible endpoint stays opt-in: strict APIs reject the field.
 */
function onByDefault(model: ModelConfig): boolean {
  const provider = model.provider ?? 'llama.cpp';
  if (provider === 'llama.cpp') return true;
  if (provider !== 'openai-compatible') return false;
  const host = endpointHostOf(model.endpoint);
  return host !== undefined && isLoopbackHost(host);
}

export function preservesThinking(model: ModelConfig): boolean {
  return (
    PRESERVING_PROVIDERS.has(model.provider ?? 'llama.cpp') &&
    (model.sampling?.preserve_thinking ?? onByDefault(model))
  );
}

/**
 * The template's `preserve_thinking` kwarg for this model: the explicit flag
 * for any provider, else `true` where thinking is preserved by default.
 */
export function templatePreserveThinking(model: ModelConfig): boolean | undefined {
  return model.sampling?.preserve_thinking ?? (onByDefault(model) ? true : undefined);
}

/** Model-facing copy with `reasoning_content` set on every assistant turn that has thinking. */
export function attachReasoning(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) =>
    m.role === 'assistant' && m.reasoning?.trim() ? { ...m, reasoning_content: m.reasoning } : m,
  );
}

/**
 * Drop the first `count` sent reasoning turns, oldest-first. The caller owns
 * the monotonic count so later rounds do not recalculate a moving fit point.
 */
export function dropOldestReasoning(messages: ChatMessage[], count: number): ChatMessage[] {
  if (count <= 0) return messages;
  let dropped = 0;
  const current = messages.map((message) => {
    if (dropped >= count || message.reasoning_content === undefined) return message;
    dropped += 1;
    const rest = { ...message };
    delete rest.reasoning_content;
    return rest;
  });
  if (dropped === 0) {
    return messages;
  }
  return current;
}
