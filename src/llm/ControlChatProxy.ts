import type * as vscode from 'vscode';
import type { ForgeConfig, ModelConfig } from '../config/types';
import { errorMessage } from '../util/describeError';
import type { ChatMessage } from './types';
import { streamModelChatCompletion } from './ChatClient';
import { isCloudProvider } from './CloudProviders';
import { resolveCloudRequestTarget } from './CloudRequestResolver';
import type { IBackendPool } from '../backend/poolTypes';
import { mergeSampling } from './SamplingMerge';
import { resolveRequestModel } from '../config/ConfigResolver';
import type { ChatCompletionRequest, ToolCall, ToolDefinition } from './types';

/** A single buffered (non-streaming) chat request handled inside the extension
 *  host. Used by ControlServer's POST /chat so external orchestrators can reach
 *  cloud-provider workers whose API key only lives in SecretStorage. */
interface ChatProxyRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  reasoning_effort?: 'xhigh' | 'high' | 'medium' | 'low' | 'none';
  stop?: string | string[];
  /** When set, the model may emit tool_calls — Relay reuses this for full agentic cloud workers. */
  tools?: ToolDefinition[];
  signal?: AbortSignal;
}

interface ChatProxyResult {
  content: string;
  reasoning: string;
  finishReason: string | null;
  /** Buffered tool calls from the completed stream, when the model emitted any. */
  toolCalls?: ToolCall[];
}

/** Carries an HTTP status so the route can map proxy failures faithfully. */
export class ProxyError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ProxyError';
  }
}

export type ChatProxyFn = (req: ChatProxyRequest) => Promise<ChatProxyResult>;

/**
 * Builds the chatProxy function injected into ControlServer. Closes over a
 * config getter (so reloads are picked up) and SecretStorage. Routes only
 * cloud-provider models; local models must use /ensure (they have a real port).
 */
export function buildControlChatProxy(
  getConfig: () => ForgeConfig,
  secrets: vscode.SecretStorage | undefined,
  /** This window's pool: a request to a managed external server (Strata) frees
   *  the local models first. Absent means this proxy has no pool to free. */
  pool?: IBackendPool,
): ChatProxyFn {
  return async (req: ChatProxyRequest): Promise<ChatProxyResult> => {
    // Request-time resolution: req.model may be `base@profile` (F6). The profile
    // contributes sampling / reasoning_effort defaults; cloud key + provider come
    // from the flattened base facts.
    let model: ModelConfig;
    try {
      model = resolveRequestModel(getConfig(), req.model);
    } catch (err) {
      throw new ProxyError(404, errorMessage(err));
    }
    // A CLI agent is neither cloud nor local-servable: it is an external CLI
    // Forge spawns inside a chat, so calling it a "local model" and sending
    // the caller to /ensure would be a second wrong answer.
    if (model.provider === 'cli') {
      throw new ProxyError(
        422,
        `"${req.model}" is a CLI agent (provider: cli). It runs only inside a Forge chat, so /chat cannot serve it.`,
      );
    }
    if (!isCloudProvider(model.provider)) {
      throw new ProxyError(
        422,
        `"${req.model}" is a local model — POST /ensure to load it and call its baseUrl directly. ` +
          `/chat only serves cloud-provider models.`,
      );
    }

    let baseUrl: string;
    let apiKey: string;
    try {
      ({ baseUrl, apiKey } = await resolveCloudRequestTarget(
        model,
        secrets,
        undefined,
        'chat',
        (m) => pool?.prepareExternal?.(m.name),
      ));
    } catch (err) {
      throw new ProxyError(422, errorMessage(err));
    }

    // Apply the model's config defaults (sampling + reasoning_effort) — Relay's
    // direct-to-baseUrl dispatch bypassed this, which is the F1 root cause.
    // Build with conditional spreads so no key is set to an explicit undefined
    // (exactOptionalPropertyTypes), which would shadow the merged defaults.
    const base: ChatCompletionRequest = {
      model: model.name,
      messages: req.messages,
      stream: true,
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.top_p !== undefined ? { top_p: req.top_p } : {}),
      ...(req.max_tokens !== undefined ? { max_tokens: req.max_tokens } : {}),
      // Request wins; otherwise fall back to the resolved profile/base default (F6).
      ...(req.reasoning_effort !== undefined
        ? { reasoning_effort: req.reasoning_effort }
        : model.reasoning_effort !== undefined
          ? { reasoning_effort: model.reasoning_effort }
          : {}),
      ...(req.stop !== undefined ? { stop: req.stop } : {}),
      ...(req.tools !== undefined ? { tools: req.tools } : {}),
    };
    // Cloud-only route: chat_template_kwargs is a llama.cpp field that strict APIs reject.
    const request = mergeSampling(base, model, { allowPreserveThinking: false });

    let content = '';
    let reasoning = '';
    let toolCalls: ToolCall[] | undefined;
    return new Promise<ChatProxyResult>((resolve, reject) => {
      void streamModelChatCompletion(
        baseUrl,
        request,
        model,
        {
          onToken: (t) => {
            content += t;
          },
          onReasoning: (t) => {
            reasoning += t;
          },
          onToolCalls: (calls) => {
            toolCalls = calls;
          },
          onDone: (finishReason) =>
            resolve({ content, reasoning, finishReason, ...(toolCalls ? { toolCalls } : {}) }),
          onError: (err) => reject(err),
        },
        req.signal,
        apiKey,
      ).catch(reject);
    });
  };
}
