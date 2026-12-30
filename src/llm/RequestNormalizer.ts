import type { ModelConfig } from '../config/types';
import type { ChatCompletionRequest } from './types';
import { neutralizeMediaMarkers } from './mediaMarkerGuard';

function ollamaReasoningEffort(
  model: ModelConfig,
): ChatCompletionRequest['reasoning_effort'] | undefined {
  if (model.think === false) return 'none';
  if (model.think === true) return model.reasoning_effort ?? 'medium';
  return model.reasoning_effort;
}

/** A request that turns thinking off on purpose: a recovery round or a summary step
 *  sends an explicit `enable_thinking: false`. */
function turnsThinkingOff(request: ChatCompletionRequest): boolean {
  return request.chat_template_kwargs?.enable_thinking === false;
}

/**
 * The llama.cpp rule (and the benchmark arm's), applied last on the llama.cpp path
 * of `normalizeRequestForModel`: a body that turns thinking off carries no
 * reasoning_effort, top level or in the template kwargs. The caller's explicit
 * thinking-off wins over the model's configured effort, because the caller meant
 * it (a recovery round, a summary step). Strata answers the pair with HTTP 400
 * "Conflicting thinking settings: enable_thinking=false with reasoning_effort=xhigh".
 *
 * The OpenAI route does not use this function: it uses
 * `withoutEffortWhenThinkingOffOpenAi` below, which keeps a top-level `none`.
 */
export function withoutEffortWhenThinkingOff(body: ChatCompletionRequest): ChatCompletionRequest {
  if (!turnsThinkingOff(body)) return body;
  const out: ChatCompletionRequest = { ...body };
  delete out.reasoning_effort;
  if (body.chat_template_kwargs && 'reasoning_effort' in body.chat_template_kwargs) {
    const kwargs = { ...body.chat_template_kwargs };
    delete kwargs.reasoning_effort;
    out.chat_template_kwargs = kwargs;
  }
  return out;
}

/**
 * The OpenAI-route variant of `withoutEffortWhenThinkingOff`. Beside
 * `enable_thinking:false` it keeps a top-level `none`: Strata accepts that pair
 * (live 200), and a cloud route with a kwargs path otherwise reaches the provider
 * with no off-switch at all. Every other effort is still stripped, because Strata
 * answers `low` and `xhigh` beside `enable_thinking:false` with HTTP 400.
 */
function withoutEffortWhenThinkingOffOpenAi(body: ChatCompletionRequest): ChatCompletionRequest {
  const stripped = withoutEffortWhenThinkingOff(body);
  if (!turnsThinkingOff(body) || body.reasoning_effort !== 'none') return stripped;
  return { ...stripped, reasoning_effort: 'none' };
}

function normalizeLlamaCppRequest(
  request: ChatCompletionRequest,
  model: ModelConfig,
): ChatCompletionRequest {
  // Be explicit rather than relying on a llama-server build's default. Long
  // agent turns append a small tool result each round, so their stable
  // prefix should remain in the slot cache instead of being re-prefilled.
  // A llama-server media marker quoted as text poisons the chat for good
  // (HTTP 400 "Failed to tokenize prompt"); see mediaMarkerGuard.ts.
  const cachedRequest = {
    ...request,
    messages: neutralizeMediaMarkers(request.messages),
    cache_prompt: request.cache_prompt ?? true,
  };
  // The model flag is only the default: a recovery round sends an explicit
  // `enable_thinking: false`, and overriding it here re-enabled the thinking
  // that ate the budget the retry exists to reclaim.
  const chatTemplateKwargs = model.chat_template_thinking
    ? {
        ...cachedRequest.chat_template_kwargs,
        enable_thinking:
          cachedRequest.chat_template_kwargs?.enable_thinking ?? model.think !== false,
      }
    : cachedRequest.chat_template_kwargs;
  // Qwen 3.8's GGUF Jinja template defaults to xhigh unless this kwarg is
  // present. llama-server forwards chat_template_kwargs directly to it.
  if (
    model.think !== true ||
    (model.reasoning_effort === undefined && request.reasoning_effort === undefined)
  ) {
    if (chatTemplateKwargs === undefined) return cachedRequest;
    return { ...cachedRequest, chat_template_kwargs: chatTemplateKwargs };
  }
  return {
    ...cachedRequest,
    chat_template_kwargs: {
      ...chatTemplateKwargs,
      reasoning_effort: request.reasoning_effort ?? model.reasoning_effort,
    },
  };
}

function normalizeOpenAiRouteRequest(
  request: ChatCompletionRequest,
  model: ModelConfig,
): ChatCompletionRequest {
  // OpenAI-route providers (Strata, Cerebras, OpenRouter, OpenAI) take a
  // top-level reasoning_effort. Forward it only when configured: a server's
  // own default (Strata's is xhigh) is the user's choice until they set one.
  if (
    request.reasoning_effort !== undefined ||
    model.reasoning_effort === undefined ||
    model.think === false
  ) {
    return request;
  }
  return { ...request, reasoning_effort: model.reasoning_effort };
}

function normalizeOllamaRequest(
  request: ChatCompletionRequest,
  model: ModelConfig,
): ChatCompletionRequest & { think?: boolean } {
  // Ollama's body has no template kwargs, so the thinking-off check reads the
  // input request: a turn that switches thinking off sends no effort.
  const reasoningEffort = turnsThinkingOff(request) ? undefined : ollamaReasoningEffort(model);
  // Ollama's native chat body is the shared request shape plus its `think` flag.
  // Building it field by field, each optional one spread only when set, is what
  // keeps that extra field honest: the old code filtered an object and asserted
  // the result, which hid both the `think` key and every `undefined`.
  return {
    model: request.model,
    messages: request.messages,
    stream: request.stream,
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.top_p !== undefined ? { top_p: request.top_p } : {}),
    ...(request.top_k !== undefined ? { top_k: request.top_k } : {}),
    ...(request.min_p !== undefined ? { min_p: request.min_p } : {}),
    ...(request.max_tokens !== undefined ? { max_tokens: request.max_tokens } : {}),
    ...(request.seed !== undefined ? { seed: request.seed } : {}),
    ...(request.frequency_penalty !== undefined
      ? { frequency_penalty: request.frequency_penalty }
      : {}),
    ...(request.presence_penalty !== undefined
      ? { presence_penalty: request.presence_penalty }
      : {}),
    ...(request.repetition_penalty !== undefined
      ? { repetition_penalty: request.repetition_penalty }
      : {}),
    ...(request.repeat_penalty !== undefined ? { repeat_penalty: request.repeat_penalty } : {}),
    ...(request.repeat_last_n !== undefined ? { repeat_last_n: request.repeat_last_n } : {}),
    ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
    ...(turnsThinkingOff(request) ? { think: false } : {}),
    ...(request.stop ? { stop: request.stop } : {}),
    ...(request.tools ? { tools: request.tools } : {}),
  };
}

export function normalizeRequestForModel(
  request: ChatCompletionRequest,
  model: ModelConfig | undefined,
): ChatCompletionRequest {
  if (!model) {
    return request;
  }

  const provider = model.provider ?? 'llama.cpp';
  if (provider === 'llama.cpp') {
    return withoutEffortWhenThinkingOff(normalizeLlamaCppRequest(request, model));
  }
  if (provider === 'ollama') {
    return normalizeOllamaRequest(request, model);
  }
  return withoutEffortWhenThinkingOffOpenAi(normalizeOpenAiRouteRequest(request, model));
}
