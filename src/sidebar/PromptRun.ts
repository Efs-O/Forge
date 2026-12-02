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
import type { ForgeConfig } from '../config/types';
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
import { isJsonObject, parseJson } from '../tools/jsonInput';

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

/**
 * Per-caller overrides. Every field is optional and every existing caller
 * passes none, so `/review`, `/initForge` and `commandHelpers` are unaffected.
 *
 * These exist because compaction needs a different request shape from the rest:
 * measured, not assumed — a minimal system prompt scored 1.00 written-file
 * recall against the agent persona's 0.81, with zero fabricated paths and no
 * run-to-run variance (docs/plans/COMPACTION_SUMMARIZER_REQUEST_PLAN.md).
 *
 * Compaction can choose low reasoning for this isolated request without
 * changing the model's normal coding effort.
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
 * Thinking spends from the same budget, so the model's reasoning reserve is
 * added on top. A cloud model has no `--reasoning-budget` to read that reserve
 * from, and its thinking is unbounded: on 2026-09-22 Cerebras Qwen spent all
 * 3,072 tokens of every compaction summary thinking, wrote nothing, and
 * auto-compaction retried it every round. A thinking model with no reserve gets
 * its own configured output cap instead, when that is larger.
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
    const { baseUrl, apiKey } = await resolveCloudRequestTarget(model, ctx.secrets, signal);
    return { baseUrl, apiKey, loadedModel: model.name };
  }
  const backend = reserved ?? (await ctx.pool.acquire(model.name));
  if (!backend.isReady()) {
    if (reserved) throw new Error('Forge: reserved contact backend is not ready.');
    await backend.start();
  }
  return { baseUrl: backend.baseUrl(), loadedModel: backend.loadedModel() };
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

  const activeFile = vscode.window.activeTextEditor?.document.uri.fsPath;
  const replacement = replacementPrompt(ctx, options);
  let messages: ChatMessage[] = replacement
    ? injectSystemPrompt(
        [{ role: 'user', content: text }],
        undefined,
        undefined,
        replacement,
        'replace',
      )
    : injectSystemPrompt(
        [{ role: 'user', content: text }],
        ctx.templateEngine,
        buildTemplateContext(
          config,
          ctx.forgeLoader,
          activeFile,
          undefined,
          // Built once here and captured in `messages`: a one-shot run keeps the
          // same system prompt for every round it spends, exactly as a turn does.
          // `?.()` rather than `()` because a caller may hand a bare render stub
          // as the engine (several prompt-shape tests do), and a missing catalog
          // is the same as no catalog: no block, no skills.
          ctx.templateEngine?.skillsCatalogFor?.(undefined),
          // A one-shot has no rounds before its own system prompt is captured, so a
          // live read here is already frozen for every round it spends.
          loadCodingTips(ctx.forgeLoader?.root)?.text,
        ),
        selectedModel.system_prompt,
        selectedModel.system_prompt_mode,
      );
  // Published before the backend wait, so a Stop during a cold load cancels
  // the run instead of letting it start once the model is up (U12-01).
  const ctrl = new AbortController();
  ctx.setController(ctrl, conversationId);
  const maxToolRounds = Math.max(0, Math.min(options.maxContactToolRounds ?? 3, 3));
  try {
    const target = await resolveRunTarget(ctx, selectedModel, options.backend, ctrl.signal);
    if (ctrl.signal.aborted) throw new Error('Forge: the run was cancelled before it started.');
    ctx.events.onBackendReady?.(target.loadedModel);
    for (let toolRound = 0; ; toolRound += 1) {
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
              max_tokens: outputBudget(
                selectedModel,
                options.outputTokens,
                options.strictOutputTokens,
              ),
            }
          : {}),
        ...(options.reasoningEffort !== undefined
          ? { reasoning_effort: options.reasoningEffort }
          : {}),
        ...(options.disableThinking ? thinkingOffFields(selectedModel) : {}),
        ...(options.contactTools && options.dispatchContactTool
          ? { tools: [...options.contactTools] }
          : {}),
      };
      const request = normalizeRequestForModel(
        mergeSampling(base, selectedModel, { allowPreserveThinking: false }),
        selectedModel,
      );

      ctx.events.onGenerationStarted?.(selectedModel.name);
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
                const msg = conversationId
                  ? toolCallProgressMsg(progress, conversationId)
                  : undefined;
                if (msg) ctx.post?.(msg);
              },
            },
            ctrl.signal,
            target.apiKey,
          ),
        ).catch(reject);
      });
      // PromptRun has no conversation outcome; the stream resolved successfully.
      ctx.events.onGenerationFinished?.(target.loadedModel, undefined, undefined, 'completed');
      if (
        options.requireComplete === true &&
        (toolCalls.length === 0 || !options.contactTools || !options.dispatchContactTool) &&
        finishReason !== 'stop'
      ) {
        throw new PromptIncompleteError(
          finishReason,
          options.partialOnIncomplete === true
            ? sanitizeText(
                content,
                options.alwaysStripThinking === true || shouldStripThinking(selectedModel, config),
                new Set(),
              )
            : undefined,
        );
      }
      if (!content.trim() && reasoningChars > 0 && finishReason === 'length') {
        // An empty answer otherwise reaches the caller as "no summary", which
        // names neither the cause nor the fix; retrying just repeats it.
        throw new Error(
          `"${selectedModel.name}" spent its whole ${request.max_tokens ?? 'default'}-token output ` +
            'budget thinking and wrote no answer. Raise its sampling.max_tokens in config.yaml.',
        );
      }
      if (
        toolCalls.length === 0 ||
        !options.contactTools ||
        !options.dispatchContactTool ||
        toolRound >= maxToolRounds
      ) {
        return sanitizeText(
          content,
          options.alwaysStripThinking === true || shouldStripThinking(selectedModel, config),
          // Tools here are native only, so no ```json block in the answer is a call.
          new Set(),
        );
      }
      messages = [
        ...messages,
        { role: 'assistant', content: content || null, tool_calls: toolCalls },
      ];
      for (const call of toolCalls) {
        let result: string;
        try {
          const parsed = parseJson(call.function.arguments);
          if (!parsed.ok || !isJsonObject(parsed.value)) {
            throw parsed.ok ? new Error('Tool arguments are not a JSON object') : parsed.error;
          }
          const args = parsed.value as Record<string, unknown>;
          result = await options.dispatchContactTool(call.function.name, args);
        } catch (error) {
          result = `Contact web tool failed: ${error instanceof Error ? error.message : String(error)}`;
        }
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          name: call.function.name,
          content: result,
        });
      }
    }
  } catch (err) {
    // Preserve setup/render failures for the caller's visible error path.
    if (!ctrl.signal.aborted) ctx.events.onBackendError?.((err as Error).message);
    throw err;
  } finally {
    if (ctrl.signal.aborted && conversationId) {
      ctx.post?.({ type: 'done', conversationId, finishReason: 'cancelled' });
    }
    ctx.releaseController(ctrl);
  }
}
