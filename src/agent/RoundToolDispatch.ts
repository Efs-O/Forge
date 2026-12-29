import { randomUUID } from 'node:crypto';
import type { ChatMessage, ToolCall } from '../llm/types';
import type { StreamedAssistantTurn } from './StreamedAssistantTurn';
import {
  loopRecoveryNudge,
  MAX_LOOP_RECOVERIES,
  ToolLoopDetectedError,
  ToolLoopGuard,
} from './ToolLoopGuard';
import { estimateReasoningTokens, ThinkingLoopGuard } from './ThinkingLoopGuard';
import type { ToolCallingLoopOptions } from './toolCallingLoopTypes';

/**
 * One tool-calling round that ended in tool calls: complete the assistant turn,
 * narrate it, dispatch the calls, run the repetition guard over the results,
 * then drain any tells waiting for a safe gap.
 *
 * The guard and its recovery counter are this round's state alone, so they live
 * here rather than in the loop that decides whether the turn goes on.
 */
export class RoundToolDispatch {
  private loopGuard = new ToolLoopGuard();
  private loopRecoveries = 0;
  // Own counts, beside the loop guard: a recovery or a nudge in one must not
  // reset the other (plan 2026-12-15-thinking-loop-guard, criterion 7).
  private thinkingGuard = new ThinkingLoopGuard();

  constructor(private readonly options: ToolCallingLoopOptions) {}

  /** Fold this round's tool calls and results into the transcript. */
  async run(
    streamedAssistant: StreamedAssistantTurn,
    calls: ToolCall[],
    assistantContent: string,
    assistantReasoning: string,
  ): Promise<void> {
    // Carry this round's reasoning on the tool-call turn. rawReasoning resets
    // every round, so dropping it here discarded the model's thinking for every
    // round that ended in a tool call — only the final round's survived, and
    // the sidebar's reasoning bubbles collapsed to one when the turn ended.
    // A model may narrate its next action before emitting the tool call. That
    // commentary has already streamed into the sidebar, so retain it on the
    // protocol turn as well; otherwise the next session sync replaces the
    // live row with `content: null` and the visible text disappears.
    makeCallIdsUnique(calls, this.options.messages);
    streamedAssistant.completeToolCall(calls, assistantContent, assistantReasoning);
    this.options.onMessagesChanged?.();
    // A question is the boundary of this round. Keep any pre-question
    // commentary in the transcript, but do not send it as a separate remote
    // notification while the user is waiting for the question itself. Only a
    // round that is *purely* a question suppresses the narration: a mixed
    // round (e.g. write_file + ask_user) did real work the user should hear
    // about, so its commentary still reaches remote surfaces.
    const isQuestionOnlyRound = calls.every((call) => call.function.name === 'ask_user');
    if (assistantContent.trim() && !isQuestionOnlyRound)
      this.options.onRoundNarration?.(assistantContent);
    const beforeDispatch = this.options.messages.length;
    const mutatingSucceeded = await this.dispatchRound(calls);
    let recoverLoop = false;
    try {
      this.loopGuard.afterRound(
        calls,
        this.options.messages.slice(beforeDispatch),
        this.options.isMutatingTool,
      );
    } catch (error) {
      if (error instanceof ToolLoopDetectedError && this.loopRecoveries < MAX_LOOP_RECOVERIES) {
        this.loopRecoveries++;
        this.loopGuard = new ToolLoopGuard();
        // Internal: the model and the session log need it; the sidebar must not
        // render Forge's nudge as something the user typed, and a plain user row
        // opens a turn in the control server's counters for a turn that is still
        // running.
        this.options.messages.push({
          role: 'user',
          content: loopRecoveryNudge(error.message, MAX_LOOP_RECOVERIES - this.loopRecoveries),
          internal: true,
        });
        recoverLoop = true;
      } else {
        if (error instanceof ToolLoopDetectedError) this.options.onRepeatedCall?.();
        throw error;
      }
    } finally {
      // The guard may prepend a warning to a tool result. Persist after that
      // mutation so the session row matches the result the next request sees.
      this.options.onMessagesChanged?.();
    }
    // Heavy thinking without a mutation nudges, never stops: the nudge is an
    // internal user message on the same channel as the loop guard's recovery
    // nudge, so it reaches the model and the session log, not a person.
    this.nudgeThinking(assistantReasoning, mutatingSucceeded);
    if (recoverLoop) return;
    const drained = await this.options.drainTells?.();
    if (drained && drained.messages.length > 0) {
      this.options.messages.push(...drained.messages);
      this.options.onMessagesChanged?.();
    }
    // Settle always runs when present, even with no messages: a failing tell
    // source yields no messages but still must surface its error, so the
    // rethrow from settle cannot be skipped by an empty drain. When messages
    // were pushed, persist ran above, so the claim is settled only once the
    // injected turn is durable; if that persist threw we never reach here and
    // the record stays `running` for the store's restart recovery.
    await drained?.settle?.();
  }

  /** Dispatch the round's calls and report whether a mutating tool succeeded.
   * A void result (a caller that answers nothing) reads as no mutation. */
  private async dispatchRound(calls: ToolCall[]): Promise<boolean> {
    const dispatchResult = await this.options.dispatchToolCalls(calls, this.options.messages);
    return dispatchResult?.mutatingSucceeded === true;
  }

  /** Push the thinking nudge when the guard says one is due (never stops, never throws). */
  private nudgeThinking(assistantReasoning: string, mutatingSucceeded: boolean): void {
    const nudge = this.thinkingGuard.afterRound(
      estimateReasoningTokens(assistantReasoning),
      mutatingSucceeded,
    );
    if (!nudge) return;
    this.options.messages.push({ role: 'user', content: nudge, internal: true });
    this.options.onMessagesChanged?.();
  }
}

/**
 * Give every call an id no earlier call in the conversation used. Some engines
 * number calls per reply (Strata-Lean `call_0`, Ollama `call_ollama_0`), while
 * Forge pairs results, stale-read notes, diffs and questions by id across the
 * whole conversation. Runs before the turn is stored or dispatched, so the
 * transcript, the cards and the results all carry the new id, and it never
 * changes again (the engine's prompt cache sees a stable history).
 */
export function makeCallIdsUnique(calls: ToolCall[], messages: ChatMessage[]): void {
  const used = new Set<string>();
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) used.add(call.id);
  }
  for (const call of calls) {
    if (!call.id || used.has(call.id)) call.id = `call_${randomUUID()}`;
    used.add(call.id);
  }
}
