/**
 * A one-shot prompt against the active model, outside any conversation.
 *
 * Used where Forge needs prose from the model rather than a turn: the `/compact`
 * summary, the `/review` scan. No transcript, no tools, no checkpoint — and the
 * result is returned rather than streamed to the webview. A caller can attach
 * it to a conversation (compaction does) so that conversation's Stop action
 * can cancel the otherwise out-of-band request.
 */

import * as vscode from 'vscode';
import type { BackendController } from '../backend/BackendController';
import type { ForgeConfig, ModelConfig } from '../config/types';
import type { ChatCompletionRequest, ChatMessage, ToolCall, ToolDefinition } from '../llm/types';
import type { IBackendPool } from '../backend/BackendPool';
import type { TemplateEngine } from '../llm/TemplateEngine';
import type { ForgeInstructionsLoader } from '../llm/ForgeInstructionsLoader';
import { loadCodingTips } from '../llm/codingTips';
import type { SidebarProviderEvents } from './AgentLoop';
import type { HostToWebview } from './messageBridge';
import { streamModelChatCompletion } from '../llm/ChatClient';
import { toolCallProgressMsg } from './toolCallProgress';
import { injectSystemPrompt } from '../llm/SystemPromptInjector';
import { mergeSampling } from '../llm/SamplingMerge';
import { normalizeRequestForModel } from '../llm/RequestNormalizer';
import { resolveRequestModel } from '../config/ConfigResolver';
import { isCloudProvider } from '../llm/CloudProviders';
import { resolveCloudRequestTarget } from '../llm/CloudRequestResolver';
import {
  buildTemplateContext,
  sanitizeText,
  shouldStripThinking,
  thinkingOffFields,
} from './turn/turnModelBehavior';
import { reasoningReserve } from '../util/contextBudget';
import { getLogger } from '../util/logger';
import { isJsonObject, parseJson } from '../util/jsonInput';
import { errorMessage } from '../util/describeError';

const log = getLogger();

export interface PromptRunContext {
  getConfig: () => ForgeConfig;
  pool: IBackendPool;
  events: SidebarProviderEvents;
  /** Holds cloud provider tokens; a cloud model's run needs one. */
  secrets?: vscode.SecretStorage;
  templateEngine?: TemplateEngine;
  forgeLoader?: ForgeInstructionsLoader;
  /** Publishes the controller so a global or owning-conversation cancel can abort this run. */
  setController: (ctrl: AbortController, conversationId?: string) => void;
  /** Clears it again, but only if a later run has not already replaced it. */
  releaseController: (ctrl: AbortController) => void;
  /** Conversation-owned prompt runs publish their cancelled terminal state. */
  post?: (message: HostToWebview) => void;
}

/** Optional per-caller request overrides; existing callers pass none.
 * Compaction may choose a minimal prompt and low reasoning without changing normal coding effort.
 */
export interface PromptRunOptions {
  /** Model to serve this run. Defaults to `config.active_model`. */
  modelName?: string;
  /** Template rendered as the ONLY system message — no execute persona, no
   *  FORGE.md, no workspace facts. Sent in `replace` mode. */
  systemPromptTemplate?: string;
  /** Literal replacement system prompt, used by isolated contact requests. */
  systemPromptText?: string;
  /** Output room ON TOP of the model's reasoning reserve. Thinking spends from
   *  the same budget, so a bare 4096 can be exhausted before any prose. */
  outputTokens?: number;
  /** Honor outputTokens even when model sampling.max_tokens is larger. */
  strictOutputTokens?: boolean;
  /** Strip thinking channels regardless of `model.think`. A `<think>` block
   *  arriving as `content` would otherwise be stored verbatim. */
  alwaysStripThinking?: boolean;
  /** Require an explicit stop finish before returning generated prose. */
  requireComplete?: boolean;
  /** With `requireComplete`, attach the text written before an incomplete
   *  finish to the thrown PromptIncompleteError, for a caller that can check
   *  and keep it. Other callers never see partial text. */
  partialOnIncomplete?: boolean;
  /** Per-request reasoning level; leaves the model's configured default intact. */
  reasoningEffort?: ChatCompletionRequest['reasoning_effort'];
  /** Turn thinking off where the provider has a known off switch
   *  (`thinkingOffFields`); `reasoningEffort` still applies where it has none. */
  disableThinking?: boolean;
  /** Already-held backend for host-owned non-evicting runs. */
  backend?: BackendController;
  /** Narrow, caller-owned tools for an isolated prompt. */
  contactTools?: readonly ToolDefinition[];
  /** Dispatches only the narrow tools advertised in `contactTools`. */
  dispatchContactTool?: (name: string, args: Record<string, unknown>) => Promise<string>;
  /** Maximum tool rounds for an isolated prompt. Defaults to three. */
  maxContactToolRounds?: number;
  /** Optional caller abort signal; aborting it cancels this prompt run alongside Stop. */
  signal?: AbortSignal;
  /** The chat this run is made for, as `strataLaneLabel` names it. Sent only to a local
   *  Strata engine (`ChatClient` gates it), so the Monitor shows the run under that chat's
   *  letter. Absent for a run with no chat behind it. */
  laneLabel?: string;
}

export class PromptIncompleteError extends Error {
  constructor(
    readonly finishReason: string | null,
    /** Set only when the caller asked for it with `partialOnIncomplete`. */
    readonly partialContent?: string,
  ) {
    super(
      finishReason
        ? `Summarization ended with finish_reason=${finishReason}; generated text is incomplete.`
        : 'Summarization ended without a trustworthy finish reason; generated text is incomplete.',
    );
    this.name = 'PromptIncompleteError';
  }
}

/**
 * The system message for a run that replaces the agent persona.
 *
 * Throws rather than falling back to the persona: silently reinstating it is
 * the exact defect this option exists to remove, and it is the failure mode
 * that made a model answer a summarization request with a `read_file` tool
 * call.
 */
function renderReplacementPrompt(ctx: PromptRunContext, template: string): string {
  if (!ctx.templateEngine) {
    throw new Error(`Forge: no template engine available to render '${template}'.`);
  }
  const rendered = ctx.templateEngine.render(template, {}).trim();
  if (!rendered) throw new Error(`Forge: template '${template}' rendered empty.`);
  return rendered;
}

function replacementPrompt(ctx: PromptRunContext, options: PromptRunOptions): string | undefined {
  if (options.systemPromptText !== undefined) {
    const text = options.systemPromptText.trim();
    if (!text) throw new Error('Forge: replacement system prompt is empty.');
    return text;
  }
  return options.systemPromptTemplate
    ? renderReplacementPrompt(ctx, options.systemPromptTemplate)
    : undefined;
}

/**
 * `max_tokens` for a run that asked for `outputTokens` of prose.
 *
 * Thinking uses the same output budget, so add the reasoning reserve. Cloud models lack a configured reserve; use their output cap when larger.
 */
function outputBudget(
  model: ReturnType<typeof resolveRequestModel>,
  outputTokens: number,
  strict = false,
): number {
  const reserve = reasoningReserve(model);
  if (strict || reserve > 0 || model.think === false) return reserve + outputTokens;
  return Math.max(model.sampling?.max_tokens ?? 0, outputTokens);
}

interface RunTarget {
  baseUrl: string;
  loadedModel: string | null;
  apiKey?: string;
}

/**
 * Where the run's request goes. A cloud model has no local server: acquiring
 * one from the pool tried to spawn llama-server for it, so `/compact` on a
 * Cerebras chat failed with "missing gguf_path for llama.cpp".
 */
async function resolveRunTarget(
  ctx: PromptRunContext,
  model: ReturnType<typeof resolveRequestModel>,
  reserved: BackendController | undefined,
  /** The run's cancel signal, so a Stop cuts a waiting desktop `/ensure` rather
   *  than leaving `/compact` hung for the full starter timeout. */
  signal?: AbortSignal,
): Promise<RunTarget> {
  if (!reserved && isCloudProvider(model.provider)) {
    const { baseUrl, apiKey } = await resolveCloudRequestTarget(
      model,
      ctx.secrets,
      signal,
      undefined,
      // A managed external server (Strata) frees this window's local models
      // first, exactly as the pool does when it loads one itself.
      (m) => ctx.pool.prepareExternal?.(m.name),
    );
    return { baseUrl, apiKey, loadedModel: model.name };
  }
  const backend = reserved ?? (await ctx.pool.acquire(model.name));
  if (!backend.isReady()) {
    if (reserved) throw new Error('Forge: reserved contact backend is not ready.');
    await backend.start();
  }
  return { baseUrl: backend.baseUrl(), loadedModel: backend.loadedModel() };
}

function buildInitialPromptMessages(
  ctx: PromptRunContext,
  text: string,
  config: ForgeConfig,
  selectedModel: ModelConfig,
  options: PromptRunOptions,
): ChatMessage[] {
  const activeFile = vscode.window.activeTextEditor?.document.uri.fsPath;
  const replacement = replacementPrompt(ctx, options);
  if (replacement) {
    return injectSystemPrompt(
      [{ role: 'user', content: text }],
      undefined,
      undefined,
      replacement,
      'replace',
    );
  }
  return injectSystemPrompt(
    [{ role: 'user', content: text }],
    ctx.templateEngine,
    buildTemplateContext(config, ctx.forgeLoader, activeFile, {
      // Built once here and captured in `messages`: a one-shot run keeps the
      // same system prompt for every round it spends, exactly as a turn does.
      // `?.()` rather than `()` because a caller may hand a bare render stub
      // as the engine (several prompt-shape tests do), and a missing catalog
      // is the same as no catalog: no block, no skills.
      skillsCatalog: ctx.templateEngine?.skillsCatalogFor?.(undefined),
      // A one-shot has no rounds before its own system prompt is captured, so a
      // live read here is already frozen for every round it spends.
      codingTips: loadCodingTips(ctx.forgeLoader?.root)?.text,
    }),
    selectedModel.system_prompt,
    selectedModel.system_prompt_mode,
  );
}

function buildPromptRequest(
  selectedModel: ModelConfig,
  messages: ChatMessage[],
  options: PromptRunOptions,
): ChatCompletionRequest {
  const base: ChatCompletionRequest = {
    model: selectedModel.name,
    messages,
    stream: true,
    // Set BEFORE mergeSampling, which never overwrites a field already on the
    // request. The reserve is added rather than subtracted: the model spends
    // its thinking out of max_tokens, so a bare 2048 leaves a thinking model
    // nothing to answer with.
    ...(options.outputTokens !== undefined
      ? {
          max_tokens: outputBudget(selectedModel, options.outputTokens, options.strictOutputTokens),
        }
      : {}),
    ...(options.reasoningEffort !== undefined ? { reasoning_effort: options.reasoningEffort } : {}),
    ...(options.disableThinking ? thinkingOffFields(selectedModel) : {}),
    ...(options.contactTools && options.dispatchContactTool
      ? { tools: [...options.contactTools] }
      : {}),
  };
  return normalizeRequestForModel(
    mergeSampling(base, selectedModel, { allowPreserveThinking: false }),
    selectedModel,
  );
}

interface PromptRoundResult {
  content: string;
  reasoningChars: number;
  finishReason: string | null;
  toolCalls: ToolCall[];
}

async function streamPromptRound(
  ctx: PromptRunContext,
  target: { baseUrl: string; apiKey?: string },
  request: ChatCompletionRequest,
  selectedModel: ModelConfig,
  ctrl: AbortController,
  conversationId: string | undefined,
  laneLabel: string | undefined,
): Promise<PromptRoundResult> {
  let content = '';
  let reasoningChars = 0;
  let finishReason: string | null = null;
  let toolCalls: ToolCall[] = [];
  await new Promise<void>((resolve, reject) => {
    void Promise.resolve(
      streamModelChatCompletion(
        target.baseUrl,
        request,
        selectedModel,
        {
          onToken: (token) => {
            content += token;
          },
          onReasoning: (token) => {
            reasoningChars += token.length;
          },
          onDone: (reason) => {
            finishReason = reason;
            resolve();
          },
          onError: reject,
          onToolCalls: (calls) => {
            toolCalls = calls;
          },
          onToolCallProgress: (progress) => {
            const msg = conversationId ? toolCallProgressMsg(progress, conversationId) : undefined;
            if (msg) ctx.post?.(msg);
          },
        },
        ctrl.signal,
        target.apiKey,
        laneLabel,
      ),
    ).catch(reject);
  });
  return { content, reasoningChars, finishReason, toolCalls };
}

function validatePromptRoundResult(
  selectedModel: ModelConfig,
  config: ForgeConfig,
  request: ChatCompletionRequest,
  round: PromptRoundResult,
  options: PromptRunOptions,
): void {
  const canContinueWithTools =
    round.toolCalls.length > 0 && Boolean(options.contactTools && options.dispatchContactTool);
  if (options.requireComplete === true && !canContinueWithTools && round.finishReason !== 'stop') {
    const strip = markerMatchThinking(round, options, selectedModel, config);
    throw new PromptIncompleteError(
      round.finishReason,
      options.partialOnIncomplete === true
        ? sanitizeText(round.content, strip, new Set())
        : undefined,
    );
  }
  if (!round.content.trim() && round.reasoningChars > 0 && round.finishReason === 'length') {
    // An empty answer otherwise reaches the caller as "no summary", which
    // names neither the cause nor the fix; retrying just repeats it.
    throw new Error(
      `"${selectedModel.name}" spent its whole ${request.max_tokens ?? 'default'}-token output ` +
        'budget thinking and wrote no answer. Raise its sampling.max_tokens in config.yaml.',
    );
  }
}

async function runContactToolCalls(
  toolCalls: ToolCall[],
  dispatchContactTool: NonNullable<PromptRunOptions['dispatchContactTool']>,
): Promise<ChatMessage[]> {
  const toolMessages: ChatMessage[] = [];
  for (const call of toolCalls) {
    let result: string;
    try {
      const parsed = parseJson(call.function.arguments);
      if (!parsed.ok || !isJsonObject(parsed.value)) {
        throw parsed.ok ? new Error('Tool arguments are not a JSON object') : parsed.error;
      }
      result = await dispatchContactTool(call.function.name, parsed.value);
    } catch (error) {
      result = `Contact web tool failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    toolMessages.push({
      role: 'tool',
      tool_call_id: call.id,
      name: call.function.name,
      content: result,
    });
  }
  return toolMessages;
}

function shouldFinishPromptRun(
  round: PromptRoundResult,
  options: PromptRunOptions,
  toolRound: number,
  maxToolRounds: number,
): boolean {
  return (
    round.toolCalls.length === 0 ||
    !options.contactTools ||
    !options.dispatchContactTool ||
    toolRound >= maxToolRounds
  );
}

function sanitizePromptOutput(
  round: PromptRoundResult,
  selectedModel: ModelConfig,
  config: ForgeConfig,
  options: PromptRunOptions,
): string {
  const strip = markerMatchThinking(round, options, selectedModel, config);
  // Tools here are native only, so no ```json block in the answer is a call.
  return sanitizeText(round.content, strip, new Set());
}

/** Whether to marker-match thinking out of the accumulated answer. Once the
 * engine sent reasoning_content the round is already split, and marker matching
 * would re-split it: a quoted tag in the answer would flip the channel. */
function markerMatchThinking(
  round: PromptRoundResult,
  options: PromptRunOptions,
  selectedModel: ModelConfig,
  config: ForgeConfig,
): boolean {
  return (
    (options.alwaysStripThinking === true || shouldStripThinking(selectedModel, config)) &&
    round.reasoningChars === 0
  );
}

function linkAbortSignal(signal: AbortSignal | undefined, ctrl: AbortController): () => void {
  if (!signal) return () => undefined;
  const onAbort = (): void => ctrl.abort(signal.reason);
  if (signal.aborted) {
    onAbort();
    return () => undefined;
  }
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

export async function runPromptToMarkdown(
  ctx: PromptRunContext,
  text: string,
  conversationId?: string,
  options: PromptRunOptions = {},
): Promise<string> {
  const config = ctx.getConfig();
  const requested = options.modelName ?? config.active_model;
  if (!requested) throw new Error('Forge: no active model selected.');
  // Request-time resolution (defaults + base + @profile, F6).
  const selectedModel = resolveRequestModel(config, requested, (m) => log.info(m));

  let messages = buildInitialPromptMessages(ctx, text, config, selectedModel, options);
  // Published before the backend wait, so a Stop during a cold load cancels
  // the run instead of letting it start once the model is up (U12-01).
  const ctrl = new AbortController();
  const unlinkSignal = linkAbortSignal(options.signal, ctrl);
  ctx.setController(ctrl, conversationId);
  const maxToolRounds = Math.max(0, Math.min(options.maxContactToolRounds ?? 3, 3));
  try {
    const target = await resolveRunTarget(ctx, selectedModel, options.backend, ctrl.signal);
    if (ctrl.signal.aborted) throw new Error('Forge: the run was cancelled before it started.');
    ctx.events.onBackendReady?.(target.loadedModel);
    for (let toolRound = 0; ; toolRound += 1) {
      const request = buildPromptRequest(selectedModel, messages, options);
      ctx.events.onGenerationStarted?.(selectedModel.name);
      const round = await streamPromptRound(
        ctx,
        target,
        request,
        selectedModel,
        ctrl,
        conversationId,
        options.laneLabel,
      );
      // PromptRun has no conversation outcome; the stream resolved successfully.
      ctx.events.onGenerationFinished?.(target.loadedModel, undefined, undefined, 'completed');
      validatePromptRoundResult(selectedModel, config, request, round, options);
      if (
        !options.dispatchContactTool ||
        shouldFinishPromptRun(round, options, toolRound, maxToolRounds)
      ) {
        return sanitizePromptOutput(round, selectedModel, config, options);
      }
      messages = [
        ...messages,
        { role: 'assistant', content: round.content || null, tool_calls: round.toolCalls },
        ...(await runContactToolCalls(round.toolCalls, options.dispatchContactTool)),
      ];
    }
  } catch (err) {
    // Preserve setup/render failures for the caller's visible error path.
    if (!ctrl.signal.aborted) ctx.events.onBackendError?.(errorMessage(err));
    throw err;
  } finally {
    if (ctrl.signal.aborted && conversationId) {
      ctx.post?.({ type: 'done', conversationId, finishReason: 'cancelled' });
    }
    unlinkSignal();
    ctx.releaseController(ctrl);
  }
}
