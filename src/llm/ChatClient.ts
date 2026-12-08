import type { ModelConfig } from '../config/types';
import { streamChatCompletion, type StreamHandlers } from './OpenAIClient';
import { localLlamaFetch } from './localLlamaFetch';
import { streamOllamaChatCompletion } from './OllamaNativeClient';
import type { ChatCompletionRequest } from './types';
import { isLocalStrataEngine } from './strataLane';

/** `provider: cli` models use the dedicated sidebar CLI-agent path. Reaching
 * this HTTP router is an internal routing error. */
export const CLI_MODEL_CHAT_ERROR =
  'Forge internal error: a CLI agent was routed through the HTTP chat client.';

/**
 * Routes a streaming chat request to the right client for the model's
 * provider. `baseUrl` is authoritative — for cloud providers the caller
 * resolves it via getCloudBaseUrl (AgentLoop owns that).
 */
export async function streamModelChatCompletion(
  baseUrl: string,
  request: ChatCompletionRequest,
  model: ModelConfig | undefined,
  handlers: StreamHandlers,
  signal?: AbortSignal,
  apiKey?: string,
  /** The chat this request came from. Sent only to a local Strata engine: this
   *  router is the place that knows which endpoint a model answers, and a chat
   *  title is private, so a cloud provider, Ollama or any other endpoint gets
   *  nothing. Requests with no chat (titles, summaries, jobs) pass none. */
  laneLabel?: string,
): Promise<void> {
  if (model?.provider === 'cli') {
    handlers.onError(new Error(CLI_MODEL_CHAT_ERROR));
    return;
  }
  if (model?.provider === 'ollama') {
    await streamOllamaChatCompletion(baseUrl, request, model, handlers, signal);
    return;
  }
  // Only local servers get the longer headers wait: llama.cpp, and one Forge
  // unloads (unload_path — Strata reloads before it answers). Cloud providers
  // keep the extension host's fetch. An unset provider means llama.cpp.
  const local =
    model !== undefined &&
    ((model.provider ?? 'llama.cpp') === 'llama.cpp' || model.unload_path !== undefined);
  await streamChatCompletion(
    baseUrl,
    request,
    handlers,
    signal,
    apiKey,
    local ? localLlamaFetch : undefined,
    // The label reaches a Strata engine on this machine and nowhere else.
    isLocalStrataEngine(model) ? laneLabel : undefined,
  );
}
