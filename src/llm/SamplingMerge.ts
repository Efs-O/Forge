import { templatePreserveThinking } from '../agent/preserveThinking';
import type { ChatCompletionRequest } from './types';
import type { ModelConfig } from '../config/types';

interface SamplingDefaults {
  temperature?: number;
  top_p?: number;
  top_k?: number;
  min_p?: number;
  max_tokens?: number;
  seed?: number;
  repeat_penalty?: number;
  repeat_last_n?: number;
  stop?: string | string[];
}

export interface MergeSamplingOptions {
  allowPreserveThinking?: boolean;
}

function modelSamplingOverrides(
  model: ModelConfig | undefined,
  opts: MergeSamplingOptions,
): Partial<ChatCompletionRequest> {
  // The thinking kwarg follows the model and the new default, not its `sampling`
  // block: a model that has no sampling block still gets it.
  const allowPreserveThinking = opts.allowPreserveThinking ?? true;
  const preserveThinkingKwarg =
    model && allowPreserveThinking ? templatePreserveThinking(model) : undefined;
  if (!model?.sampling) {
    return preserveThinkingKwarg === undefined
      ? {}
      : { chat_template_kwargs: { preserve_thinking: preserveThinkingKwarg } };
  }

  const {
    temperature,
    top_p,
    top_k,
    min_p,
    max_tokens,
    presence_penalty,
    frequency_penalty,
    seed,
    repetition_penalty,
    repeat_penalty,
    repeat_last_n,
    stop,
  } = model.sampling;

  const chatTemplateKwargs =
    preserveThinkingKwarg === undefined ? undefined : { preserve_thinking: preserveThinkingKwarg };

  return {
    ...(temperature !== undefined ? { temperature } : {}),
    ...(top_p !== undefined ? { top_p } : {}),
    ...(top_k !== undefined ? { top_k } : {}),
    ...(min_p !== undefined ? { min_p } : {}),
    ...(max_tokens !== undefined ? { max_tokens } : {}),
    ...(seed !== undefined ? { seed } : {}),
    ...(presence_penalty !== undefined ? { presence_penalty } : {}),
    ...(frequency_penalty !== undefined ? { frequency_penalty } : {}),
    ...(repetition_penalty !== undefined ? { repetition_penalty } : {}),
    ...(repeat_penalty !== undefined ? { repeat_penalty } : {}),
    ...(repeat_last_n !== undefined ? { repeat_last_n } : {}),
    ...(stop !== undefined ? { stop } : {}),
    ...(chatTemplateKwargs ? { chat_template_kwargs: chatTemplateKwargs } : {}),
  };
}

function getSamplingDefaults(model?: ModelConfig): SamplingDefaults {
  const baseDefaults: SamplingDefaults = {
    temperature: 0.6,
    top_p: 0.95,
    max_tokens: 4096,
  };

  const cloudLikeProviders = new Set(['openai', 'openai-compatible', 'openrouter']);
  if (cloudLikeProviders.has(model?.provider ?? '')) {
    return baseDefaults;
  }

  return {
    ...baseDefaults,
    top_k: 20,
    min_p: 0.05,
  };
}

/**
 * Merges sampling parameters in priority order:
 *   explicit request fields > model overrides > Forge defaults > nothing
 * Fields already set on the request are never overwritten.
 */
export function mergeSampling(
  request: ChatCompletionRequest,
  model?: ModelConfig,
  opts: MergeSamplingOptions = {},
): ChatCompletionRequest {
  const modelOverrides = modelSamplingOverrides(model, opts);
  // The request's own fields win, with every `undefined` dropped so it cannot
  // shadow a default below it; typing the filtered view as `Partial` of the
  // request is what lets the merge land without asserting the whole result.
  const fromRequest: Partial<ChatCompletionRequest> = Object.fromEntries(
    Object.entries(request).filter(([, value]) => value !== undefined),
  );
  return {
    ...getSamplingDefaults(model),
    ...modelOverrides,
    ...fromRequest,
    // The three required fields are never dropped by that filter; naming them
    // here is what proves the result is a request.
    model: request.model,
    messages: request.messages,
    stream: request.stream,
  };
}
