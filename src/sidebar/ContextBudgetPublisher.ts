/**
 * Publishes how full the model's context window is: the sidebar bar, the
 * HalluMeter bridge file, the 85% warning, and the auto-compact trigger.
 *
 * Split out of `SidebarProvider`. All of it hangs off one number, and all of it
 * has to agree about which conversation and which model that number describes.
 *
 * That number is `reportedContextTokens(conv)` — prompt + completion as the
 * inference server counted them. This used to fall back to a chars-per-token
 * estimate of the transcript whenever an exact figure was missing, which meant
 * the bar, the bridge, and the compaction trigger could all be acting on a
 * guess whose known residual error was the whole system prompt. Before the
 * first response there is no measurement, so `used` is 0 and the bar reads
 * `0 / max`; it is never backfilled with an approximation.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ForgeConfig } from '../config/types';
import type { HostToWebview } from './messageBridge';
import type { ConversationRuntime, SidebarRuntime } from './conversation/sessionTypes';
import { perSlotContext, reportedContextTokens } from '../util/contextBudget';
import { mergeGroupsIntoModel } from '../config/ConfigResolver';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import { isContextExhaustionReason } from '../agent/truncationRecovery';
import type { RequestChainContext } from './RequestChainLifecycle';
import type { UserPromptOptions } from './transcriptMutations';
import type { CompactionOutcome } from './compaction/compactionServiceTypes';

/** Result of the pre-turn context check; `blocked` means no model request may be made. */
export type AdmissionDecision = { kind: 'proceed' } | { kind: 'blocked'; reason: string };

const log = getLogger();

/** Minimum gap between mid-turn context recomputations. */
const CONTEXT_TICK_THROTTLE_MS = 500;

/** Fraction of the window that triggers the manual-compaction warning. */
const WARN_AT = 0.85;

/** Default fraction that triggers auto-compaction when it is enabled. */
export const DEFAULT_AUTO_COMPACT_AT = 0.85;

function writeForgeBridge(model: string, usedTokens: number, maxTokens: number): void {
  try {
    const dir = path.join(os.homedir(), '.forge');
    fs.mkdirSync(dir, { recursive: true });
    const payload = JSON.stringify({
      model,
      used_tokens: usedTokens,
      max_tokens: maxTokens,
      timestamp_ms: Date.now(),
    });
    fs.writeFileSync(path.join(dir, 'hallumeter-bridge.json'), payload, 'utf8');
  } catch (err) {
    // The bridge file is all HalluMeter reads: a lost write leaves it showing
    // the previous turn's numbers with nothing to say why.
    log.warn(`[ContextBudgetPublisher] bridge write failed: ${describeError(err)}`);
  }
}

export interface ContextBudgetDeps {
  getConfig: () => ForgeConfig;
  getSidebar: () => SidebarRuntime;
  post: (msg: HostToWebview) => void;
  /** Strips @profile and expands aliases to the base model name (F6). */
  baseOf: (id: string | null | undefined) => string | null;
  /** Runs the threshold-triggered compaction (and its resume). */
  autoCompact: (
    conv: ConversationRuntime,
    chain: RequestChainContext,
  ) => Promise<ContextThresholdAction | undefined>;
  /** Runs a user-accepted `/compact` from the 85% warning. */
  manualCompact: () => void;
  /** Compacts prior history before a new user prompt is admitted. */
  admissionCompact?: (conv: ConversationRuntime) => Promise<CompactionOutcome>;
  /** A preflight context failure can need compaction even when the last server
   * usage frame was still below the normal threshold. */
  incompleteTurnReason?: (convId: string) => string | undefined;
}

export interface ContextThresholdAction {
  kind: 'continue';
  text: string;
  options?: UserPromptOptions;
}

export class ContextBudgetPublisher {
  private readonly warningShown = new Set<string>();
  private readonly lastTickAt = new Map<string, number>();
  private readonly tickTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: ContextBudgetDeps) {}

  /** A new prompt starts a fresh warning cycle. */
  resetWarning(conversationId: string): void {
    this.warningShown.delete(conversationId);
  }

  /** Cancels a pending throttled tick so a disposed provider is not published to. */
  dispose(): void {
    for (const timer of this.tickTimers.values()) clearTimeout(timer);
    this.tickTimers.clear();
    this.lastTickAt.clear();
  }

  /**
   * Recomputes and posts the budget for `conv`.
   *
   * This is display-only. Addressed threshold action lives in
   * `evaluateAfterTurn`, so opening or switching a conversation can refresh the
   * numbers without compacting it.
   */
  publish(conv: ConversationRuntime): void {
    const config = this.deps.getConfig();
    // The bar renders only the active conversation, and letting a background
    // turn write the bridge would point HalluMeter at a model the user is not
    // looking at. Switching tabs republishes, so the number is refreshed on
    // arrival either way.
    if (conv.id !== this.deps.getSidebar().activeConversationId) {
      return;
    }
    // The model the user is actually talking to lives on the conversation; the
    // config-level active_model is only a fallback default. Reading the config
    // alone measured the budget for the wrong model whenever the two differed —
    // and wrote (or skipped) the HalluMeter bridge on that wrong model's ctx.
    const activeSelection = conv.active_model ?? config.active_model;
    const activeBase = this.deps.baseOf(activeSelection);
    const activeModel = this.resolveModel(config, activeBase);
    // `max` is the PER-SLOT window: --ctx-size is the total and --parallel
    // divides it, so every n_parallel > 1 model used to report several times
    // the context it actually had, here and on the HalluMeter bridge.
    const max = activeModel
      ? perSlotContext(activeModel, config.llama_server, activeModel.provider ?? 'llama.cpp')
      : 0;
    const used = reportedContextTokens(conv);
    this.deps.post({
      type: 'tokenBudget',
      used,
      max,
      ...(config.auto_compact?.enabled === true
        ? { compactAt: config.auto_compact.at ?? DEFAULT_AUTO_COMPACT_AT }
        : {}),
    });
    if (activeSelection && max > 0) {
      // Write the BASE name, not the raw selection: an `@profile` suffix would
      // never match a curve id on HalluMeter's side and would churn its session id.
      writeForgeBridge(activeBase ?? activeSelection, used, max);
    } else if (activeSelection) {
      // Fail loudly: this previously skipped in silence, so a config change that
      // stranded num_ctx took the context warning and the bridge down with it.
      log.warn(
        `token budget unavailable for '${activeSelection}' — no num_ctx on the model or its group(s); context warning and HalluMeter bridge disabled`,
      );
    }
  }

  /**
   * The same two numbers `publish` renders, for a caller that needs to record
   * them rather than display them.
   *
   * Kept here rather than recomputed at the call site so the per-slot division
   * and the group-inheritance resolution keep one owner — reading `num_ctx`
   * directly is what used to over-report every multi-slot model.
   */
  snapshot(conv: ConversationRuntime): { used: number; max: number } {
    return this.resolvedSnapshot(conv) ?? { used: reportedContextTokens(conv), max: 0 };
  }

  /**
   * `snapshot`, but undefined when the conversation's model cannot be resolved
   * — the remote meter reports "unknown" for that rather than `used / 0`.
   */
  resolvedSnapshot(conv: ConversationRuntime): { used: number; max: number } | undefined {
    const config = this.deps.getConfig();
    const selection = conv.active_model ?? config.active_model;
    const model = this.resolveModel(config, this.deps.baseOf(selection));
    if (!model) return undefined;
    return {
      used: reportedContextTokens(conv),
      max: perSlotContext(model, config.llama_server, model.provider ?? 'llama.cpp'),
    };
  }

  /**
   * Before a new user prompt joins the transcript: a turn that was stopped,
   * interrupted, or cut by a reload never reaches the post-turn check, so the
   * configured threshold is enforced here instead. The prompt is not yet in
   * `conv.messages`, so only prior history is compacted, and no resume is run.
   */
  async evaluateAtAdmission(conv: ConversationRuntime): Promise<AdmissionDecision> {
    const config = this.deps.getConfig();
    const auto = config.auto_compact;
    if (auto?.enabled !== true || !this.deps.admissionCompact) return { kind: 'proceed' };
    const selection = conv.active_model ?? config.active_model;
    const model = this.resolveModel(config, this.deps.baseOf(selection));
    const max = model
      ? perSlotContext(model, config.llama_server, model.provider ?? 'llama.cpp')
      : 0;
    if (max <= 0) return { kind: 'proceed' };
    const fraction = reportedContextTokens(conv) / max;
    if (fraction < (auto.at ?? DEFAULT_AUTO_COMPACT_AT)) return { kind: 'proceed' };
    const percent = Math.round(fraction * 100);
    log.info(`[auto-compact] context at ${percent}% at admission — compacting`);
    let outcome: CompactionOutcome | 'threw';
    try {
      outcome = await this.deps.admissionCompact(conv);
    } catch (err) {
      log.warn(`[auto-compact] admission compaction threw — ${(err as Error).message}`);
      outcome = 'threw';
    }
    if (outcome === 'compacted') return { kind: 'proceed' };
    const why =
      outcome === 'skipped'
        ? 'automatic compaction did not run (it is on hold after a recent failure, or there is too little history to compact)'
        : 'automatic compaction failed';
    return {
      kind: 'blocked',
      reason:
        `Forge: context is ${percent}% full and ${why}, so your message was not sent. ` +
        'It is back in the input box. Run /compact (a successful manual compaction lifts the hold), then send it again, or start a new chat.',
    };
  }

  /** Evaluate the completed conversation even when another tab is active. */
  async evaluateAfterTurn(
    conv: ConversationRuntime,
    chain: RequestChainContext,
  ): Promise<ContextThresholdAction | undefined> {
    const config = this.deps.getConfig();
    const selection = conv.active_model ?? config.active_model;
    const model = this.resolveModel(config, this.deps.baseOf(selection));
    const max = model
      ? perSlotContext(model, config.llama_server, model.provider ?? 'llama.cpp')
      : 0;
    const used = reportedContextTokens(conv);
    const action = await this.evaluateThresholds(config, conv, used, max, chain);
    // Publication remains active-tab-only, independently of evaluation.
    this.publish(conv);
    return action;
  }

  /**
   * Mid-turn tick, throttled leading+trailing.
   *
   * Called when the server reports usage for a round. `publish` writes the
   * HalluMeter bridge with a synchronous `writeFileSync`, and a round of
   * parallel tool calls can fire this several times in a few milliseconds —
   * doing that on the extension host thread each time would stall the UI it is
   * meant to keep current.
   */
  onTurnContextChanged(convId: string): void {
    const elapsed = Date.now() - (this.lastTickAt.get(convId) ?? 0);
    if (elapsed >= CONTEXT_TICK_THROTTLE_MS) {
      this.lastTickAt.set(convId, Date.now());
      this.publishFor(convId);
      return;
    }
    if (this.tickTimers.has(convId)) return;
    const timer = setTimeout(() => {
      this.tickTimers.delete(convId);
      this.lastTickAt.set(convId, Date.now());
      this.publishFor(convId);
    }, CONTEXT_TICK_THROTTLE_MS - elapsed);
    this.tickTimers.set(convId, timer);
  }

  /**
   * Resolve group inheritance before reading num_ctx: models that take their ctx
   * from a group (`group: llamacpp-qwen3`) have no num_ctx of their own, and
   * reading the raw entry yielded 0 — silently disabling the budget and the
   * HalluMeter bridge for every such model.
   */
  private resolveModel(
    config: ForgeConfig,
    base: string | null,
  ): ReturnType<typeof mergeGroupsIntoModel> | undefined {
    const raw = config.models.find((m) => m.name === base);
    return raw ? mergeGroupsIntoModel(config, raw) : undefined;
  }

  private publishFor(convId: string): void {
    const conv = this.deps.getSidebar().conversations.find((c) => c.id === convId);
    // Mid-turn ticks never evaluate thresholds: /compact refuses to run while
    // streaming, and compacting the transcript the tool loop is iterating would
    // corrupt the turn. Auto-compact stays in the post-turn path.
    if (conv) this.publish(conv);
  }

  private async evaluateThresholds(
    config: ForgeConfig,
    conv: ConversationRuntime,
    used: number,
    max: number,
    chain: RequestChainContext,
  ): Promise<ContextThresholdAction | undefined> {
    // Opt-in automatic compaction. Only reached post-turn, so compaction's
    // not-while-streaming guard is already satisfied. It is non-destructive —
    // the transcript is kept, only the model's window shrinks.
    const auto = config.auto_compact;
    if (
      auto?.enabled === true &&
      isContextExhaustionReason(this.deps.incompleteTurnReason?.(conv.id))
    ) {
      log.info('[auto-compact] next request cannot fit — compacting before resume');
      return this.deps.autoCompact(conv, chain);
    }
    // An explicit provider exhaustion is authoritative even if this model's
    // configured window cannot be resolved. Percentage thresholds need max;
    // recovery from a known failed request does not.
    if (max <= 0) return undefined;
    const fraction = used / max;
    if (auto?.enabled === true && fraction >= (auto.at ?? DEFAULT_AUTO_COMPACT_AT)) {
      log.info(`[auto-compact] context at ${Math.round(fraction * 100)}% — compacting`);
      return this.deps.autoCompact(conv, chain);
    }
    if (
      fraction >= WARN_AT &&
      conv.id === this.deps.getSidebar().activeConversationId &&
      !this.warningShown.has(conv.id)
    ) {
      this.warningShown.add(conv.id);
      void vscode.window
        .showWarningMessage(
          'Forge: context window is 85% full — run /compact to keep the agent coherent.',
          'Run /compact',
        )
        .then((choice) => {
          if (choice === 'Run /compact') this.deps.manualCompact();
        });
    }
    return undefined;
  }
}
