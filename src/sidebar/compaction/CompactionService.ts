/**
 * Compaction execution: turning a conversation into a summary + verbatim tail.
 *
 * Sole owner of *how* a compaction is produced. `compactionWindow.ts` owns how
 * the recorded result is applied at request time; this file owns choosing the
 * cut point, building the summarization prompt, and running it.
 */

import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import type { CompactionAttemptLogEntry } from '../conversation/SessionLogger';
import type {
  CompactionDeps,
  CompactionOptions,
  CompactionOutcome,
  CompactionTrigger,
} from './compactionServiceTypes';
import { logAttemptSafely, runCompactionWithPolicy } from './compactionAttemptPolicy';
import { compactionRefusalNotice } from './compactionRefusal';
import { capSummary, unusableSummaryReason } from './compactionPrompt';
import { compactionBudget } from './compactionBudget';
import { COMPACTION_CHARS_PER_TOKEN } from '../../util/tokenEstimate';
import {
  CompactionFailure,
  compactionFailureCategory,
  type CompactionFailureCategory,
  type InvalidSummaryDetail,
} from './compactionFailure';
import { PromptIncompleteError, type PromptRunOptions } from '../PromptRun';
import { getLogger } from '../../util/logger';
import { floorModeSplit, selectCompactionSplit } from './compactionSplit';
import { reportedContextTokens } from '../../util/contextBudget';
import { compactionWindowChars } from './compactionWindow';
import {
  MIN_WINDOW_CHARS_FOR_FIT_GUARD,
  runCompactionStage,
  type CompactionStageResult,
} from './compactionStage';
import { resetContextTrimState } from '../../agent/toolResultContext';
import { forgetResultSchemaGroups } from '../../tools/lazyToolGroups';

const log = getLogger();

export type {
  CompactionDeps,
  CompactionEvent,
  CompactionOptions,
  CompactionOutcome,
  CompactionTrigger,
} from './compactionServiceTypes';

/** Neutral user-role trigger. Task state lives in the replacement context;
 * references to a "checkpoint" or a possibly absent section caused prior
 * agents to hunt for nonexistent state after compaction. */
export const RESUME_PROMPT = 'Continue the active task from the compacted context.';

/** Consecutive auto-resumes allowed without an intervening user prompt. */
export const MAX_CONSECUTIVE_AUTO_CONTINUES = 2;

export { MIN_WINDOW_CHARS_FOR_FIT_GUARD } from './compactionStage';

/** What the floor-mode retry gave up, for its one notice. */
function reducedModeNote(shed: readonly string[]): string {
  return ['no recent messages kept verbatim', 'older history condensed', ...shed].join(', ');
}

/**
 * Runs one compaction against the active conversation.
 *
 * `auto` changes the messaging (an automatic compaction the user did not ask
 * for should not pop modal-ish information toasts) and applies the automatic
 * retry-after-failure policy.
 */
export function runCompaction(
  deps: CompactionDeps,
  conversationId: string,
  options: CompactionOptions = { auto: false },
): Promise<CompactionOutcome> {
  return runCompactionWithPolicy(deps, conversationId, options, compactOnce);
}

/** Uses the shared automatic policy and streaming-safe path between tool rounds. */
export function runMidTurnCompaction(
  deps: CompactionDeps,
  conversationId: string,
  decisionTokens?: number,
): Promise<CompactionOutcome> {
  return runCompaction(deps, conversationId, {
    auto: true,
    trigger: 'auto',
    midTurn: true,
    ...(decisionTokens !== undefined ? { decisionTokens } : {}),
  });
}

async function compactOnce(
  deps: CompactionDeps,
  conversationId: string,
  options: CompactionOptions,
): Promise<CompactionOutcome> {
  const trigger: CompactionTrigger = options.trigger ?? 'sidebar';
  const callerCategory = options.onFailureCategory;
  let attemptCategory: CompactionFailureCategory | undefined;
  let attemptCalls: number | undefined;
  let attemptFinish: string | undefined;
  let attemptSalvaged = false;
  let attemptRepairedSections: string[] | undefined;
  let attemptCandidateChars: number | undefined;
  let attemptInvalid: InvalidSummaryDetail | undefined;
  let attemptHostFields: Partial<CompactionAttemptLogEntry> = {};
  options = {
    ...options,
    onFailureCategory: (category) => {
      attemptCategory = category;
      callerCategory?.(category);
    },
  };
  const remoteOrigin = options.trigger === 'remote' ? options.remoteOrigin : undefined;
  const midTurn = options.midTurn === true;
  if (!midTurn && deps.isStreaming(conversationId)) {
    void vscode.window.showInformationMessage(
      'Forge: wait for the current response to finish before compacting.',
    );
    return 'skipped';
  }
  const conv = deps.getConversation(conversationId);
  if (!conv) {
    deps.post({
      type: 'error',
      message: 'Forge: the conversation to compact is no longer open.',
      conversationId,
    });
    return 'failed';
  }
  // Only summarize what the model is actually still being sent: re-compacting
  // must not re-summarize turns already folded into the previous summary.
  const from = conv.compaction ? Math.min(conv.compaction.fromIndex, conv.messages.length) : 0;
  const pending = conv.messages.slice(from);
  const beforeChars = compactionWindowChars(conv.messages, conv.compaction);
  const metrics = deps.compactionMetrics?.(conv);
  const modelMax = metrics?.max ?? 0;
  const thinkingTokens = metrics?.reasoningReserve ?? 0;
  // The tail allowance does not depend on the measured ratio's host share, so
  // the default ratio picks the split; the stage recomputes the rest.
  const { tailMaxChars } = compactionBudget(
    reportedContextTokens(conv),
    beforeChars,
    modelMax,
    thinkingTokens,
    undefined,
    modelMax,
  );
  const split = selectCompactionSplit(pending, tailMaxChars);
  if (!split) {
    if (!options.auto) {
      void vscode.window.showInformationMessage(
        'Forge: not enough conversation history to compact.',
      );
    }
    return 'skipped';
  }

  deps.post({ type: 'notice', message: 'Compacting conversation…', conversationId: conv.id });
  // The webview treats the conversation as streaming between these two, so a
  // prompt typed during the summarization is queued and flushed after it rather
  // than racing the cut point.
  if (!midTurn) deps.post({ type: 'generationStarted', conversationId: conv.id });
  const release = midTurn ? () => undefined : deps.beginCompaction(conv.id);
  // 'started' only after the split is valid — pre-start skips/failures (no
  // conversation, not enough history, still streaming) emit nothing, so the
  // remote layer never reports progress for a compaction that never began.
  deps.emitCompactionEvent?.({
    conversationId: conv.id,
    phase: 'started',
    trigger,
    ...(remoteOrigin ? { remoteOrigin } : {}),
  });
  const attemptId = randomUUID();
  const usedAtStart = reportedContextTokens(conv);
  const logAttempt = (
    entry: Pick<CompactionAttemptLogEntry, 'phase'> & Partial<CompactionAttemptLogEntry>,
  ): void =>
    logAttemptSafely(deps, conv, {
      attemptId,
      trigger,
      usedTokens: usedAtStart,
      maxTokens: modelMax,
      windowChars: beforeChars,
      ...entry,
    });
  logAttempt({
    phase: 'start',
    ...(options.decisionTokens !== undefined ? { decisionTokens: options.decisionTokens } : {}),
  });
  let stage: Extract<CompactionStageResult, { kind: 'summarized' }>;
  let floorMode = false;
  let outcome: CompactionOutcome = 'failed';
  try {
    try {
      // Keep the conversation busy while the bounded snapshot runs. Awaiting it
      // before beginCompaction left a window in which a new turn could start and
      // invalidate the cut point we just selected.
      let repoState: string | undefined;
      if (deps.snapshotRepoState) {
        try {
          repoState = await deps.snapshotRepoState();
        } catch (err) {
          // Evidence is optional even when an injected implementation is faulty.
          // The real snapshotter already catches its own git errors; this guard
          // preserves CompactionDeps' promise that it can never block compaction.
          log.info(`[compact] repo snapshot unavailable — ${(err as Error).message}`);
        }
      }
      const outputLimitTokens = metrics?.outputLimitTokens ?? 0;
      const stageInput = {
        deps,
        conv,
        pending,
        from,
        beforeChars,
        modelMax,
        thinkingTokens,
        outputLimitTokens,
        repoState,
        runPrompt: async (text: string, id: string, promptOptions: PromptRunOptions) => {
          try {
            return await deps.runPromptToMarkdown(text, id, promptOptions);
          } catch (err) {
            // Preserve the finish reason in the durable attempt record.
            if (err instanceof PromptIncompleteError) attemptFinish = err.finishReason ?? 'none';
            throw err;
          }
        },
        onCalls: (issued: number) => {
          attemptCalls = issued;
        },
        onHostFields: (fields: Partial<CompactionAttemptLogEntry>) => {
          attemptHostFields = fields;
        },
      };
      let result: CompactionStageResult;
      try {
        result = await runCompactionStage({ ...stageInput, split, floorMode: false });
      } catch (err) {
        // One retry, only for a size refusal raised before any summarizer call:
        // no retained tail, required host facts at their floors, and the older
        // transcript shed up front. A refusal after a call is the model's
        // output, which a smaller request does not fix.
        if (compactionFailureCategory(err) !== 'budget-refusal' || attemptCalls !== undefined)
          throw err;
        log.info(`[compact] ${(err as Error).message} — retrying once in floor mode`);
        floorMode = true;
        result = await runCompactionStage({
          ...stageInput,
          split: floorModeSplit(pending),
          floorMode: true,
        });
      }
      if (result.kind === 'not-smaller') {
        deps.post({
          type: 'notice',
          message: compactionRefusalNotice(result.floorChars, beforeChars, midTurn),
          conversationId: conv.id,
        });
        options.onFailureCategory?.('budget-refusal');
        return 'failed';
      }
      stage = result;
    } finally {
      release();
      if (!midTurn) deps.post({ type: 'done', finishReason: 'stop', conversationId: conv.id });
    }

    const { budget, groupsNote, summary } = stage;
    const proposed = groupsNote ? `${summary.trim()}\n\n${groupsNote}` : summary.trim();
    // The summary was fitted to the ceiling less this note, so the joined
    // text is measured against the ceiling itself, not the allowance.
    if (proposed.length > budget.summaryCeilingChars) {
      throw new CompactionFailure(
        'budget-refusal',
        `Summary exceeds its ${budget.summaryCeilingChars}-character allocation within the whole-replacement budget; previous context kept.`,
      );
    }
    const trimmed = capSummary(proposed, budget.summaryCeilingChars);
    const unusable = unusableSummaryReason(trimmed);
    if (unusable !== undefined) {
      attemptInvalid = {
        invalid_reason: 'unusable',
        invalid_check: unusable,
        written_chars: trimmed.length,
      };
      log.info(`[compact] rejected unusable summary (${trimmed.length} chars)`);
      options.onFailureCategory?.('invalid-summary');
      void vscode.window.showWarningMessage(
        trimmed
          ? 'Forge: compaction produced no usable summary — context is unchanged.'
          : 'Forge: compaction returned no summary.',
      );
      return 'failed';
    }

    // Non-destructive: record the summary and the cut point instead of
    // overwriting the transcript. conv.messages stays whole, so the sidebar
    // scrollback and the persisted record survive; only what the model is sent
    // shrinks (see applyCompactionWindow).
    // Read before the assignment below overwrites conv.compaction, and shared
    // with the log row so the two can never disagree about which generation
    // this was.
    const previousDividers =
      conv.compaction?.dividers ??
      (conv.compaction
        ? [
            {
              generation: conv.compaction.generation ?? 1,
              fromIndex: conv.compaction.fromIndex,
            },
          ]
        : []);
    const generation =
      Math.max(
        conv.compaction?.generation ?? 0,
        ...previousDividers.map((item) => item.generation),
      ) + 1;
    const candidate = stage.hostContext.candidate(trimmed);

    // Does the candidate actually shrink the window?
    //
    // The returned summary can be long enough to undo the estimated reduction.
    const afterChars = compactionWindowChars(conv.messages, candidate);
    attemptCandidateChars = afterChars;
    if (afterChars > budget.replacementMaxChars) {
      throw new CompactionFailure(
        'budget-refusal',
        `Replacement context needs an estimated ${afterChars} characters, above its ${budget.replacementMaxChars}-character budget; previous context kept.`,
      );
    }
    if (beforeChars >= MIN_WINDOW_CHARS_FOR_FIT_GUARD && afterChars >= beforeChars) {
      log.info(
        `[compact] candidate window is not smaller (~${afterChars} vs ~${beforeChars} chars) — keeping the previous state`,
      );
      deps.post({
        type: 'notice',
        message: compactionRefusalNotice(afterChars, beforeChars, midTurn),
        conversationId: conv.id,
      });
      options.onFailureCategory?.('budget-refusal');
      return 'failed';
    }
    log.info(
      `[compact] replacement~${Math.ceil(afterChars / COMPACTION_CHARS_PER_TOKEN)} estimated tokens, summary=${trimmed.length} chars, omitted-source=${stage.summaryPrompt.includes('omitted for space')}`,
    );

    // Non-destructive: recorded only once the candidate is known to be better.
    // A loaded group whose schemas lived only in a `load_tool_group` result
    // deactivates here: the summary does not carry them, so the model loads the
    // group again and gets them again.
    forgetResultSchemaGroups(conv.id);
    conv.compaction = {
      ...candidate,
      generation,
      dividers: [
        ...previousDividers,
        {
          generation,
          fromIndex: stage.fromIndex,
          source: trigger === 'auto' || trigger === 'admission' ? 'auto' : 'manual',
        },
      ],
    };
    resetContextTrimState(conv);
    conv.updatedAt = Date.now();
    // Before invalidateExactTokenBudget below: that deletes the very counters
    // this row exists to preserve.
    const usedBefore = reportedContextTokens(conv);
    conv.compaction.resumeNote = {
      generation,
      usedTokens: usedBefore,
      ...(metrics && metrics.max > 0 ? { maxTokens: metrics.max } : {}),
    };
    deps.logCompaction?.(conv, {
      generation,
      fromIndex: stage.fromIndex,
      usedTokens: usedBefore,
      maxTokens: metrics?.max ?? 0,
      summaryChars: trimmed.length,
      summary: trimmed,
      trigger,
      ...(metrics?.threshold !== undefined ? { threshold: metrics.threshold } : {}),
    });
    deps.invalidateExactTokenBudget(conv);
    deps.persistSession();
    deps.postSessionSync();
    deps.postTokenBudget(conv);
    // The size at the cut, because nothing else can show it: the token bar has
    // just been reset to `0 / max` by invalidateExactTokenBudget above, so the
    // moment a compaction lands is the moment the number that triggered it
    // stops being visible anywhere. Both figures are exact — `usedBefore` is
    // the server's own count, read before the counters were cleared. Omitted
    // rather than guessed when the model has no configured window.
    const atSize =
      metrics && metrics.max > 0
        ? ` at ${usedBefore.toLocaleString()} / ${metrics.max.toLocaleString()}`
        : '';
    deps.post({
      type: 'notice',
      message: floorMode
        ? `Conversation compacted in reduced mode${atSize}: ${reducedModeNote(stage.shed)}. Chat history is unchanged.`
        : `Conversation compacted${atSize}. Chat history is unchanged.`,
      conversationId: conv.id,
    });
    if (!options.auto) {
      void vscode.window.showInformationMessage(
        'Forge: context compacted. Your chat history is unchanged.',
      );
    }
    outcome = 'compacted';
    // A kept cut-off summary records the finish it really had, so the log
    // tells a salvage apart from a clean stop.
    attemptSalvaged = stage.salvagedFromLength;
    attemptRepairedSections = stage.repairedSections;
    attemptFinish = attemptSalvaged ? 'length' : 'stop';
    return outcome;
  } catch (err) {
    const category = compactionFailureCategory(err);
    if (err instanceof PromptIncompleteError) attemptFinish = err.finishReason ?? 'none';
    if (err instanceof CompactionFailure) attemptInvalid = err.invalidSummary;
    options.onFailureCategory?.(category);
    deps.post({
      type: 'error',
      message: `Forge: compaction failed — ${(err as Error).message}`,
      conversationId: conv.id,
    });
    return 'failed';
  } finally {
    // Every started compaction has one terminal event, including failures while
    // applying or persisting an otherwise usable summary.
    logAttempt({
      phase: 'finished',
      outcome,
      ...(attemptCategory ? { category: attemptCategory } : {}),
      ...(attemptCalls !== undefined ? { calls: attemptCalls } : {}),
      ...(attemptFinish ? { finishReason: attemptFinish } : {}),
      ...(attemptCandidateChars !== undefined ? { candidateChars: attemptCandidateChars } : {}),
      ...attemptHostFields,
      ...(attemptInvalid ? { invalidSummary: attemptInvalid } : {}),
      ...(floorMode ? { floorMode: true } : {}),
      ...(attemptSalvaged ? { salvagedFromLength: true } : {}),
      ...(attemptRepairedSections?.length ? { repairedSections: attemptRepairedSections } : {}),
    });
    deps.emitCompactionEvent?.({
      conversationId: conv.id,
      phase: 'finished',
      outcome,
      trigger,
      ...(remoteOrigin ? { remoteOrigin } : {}),
    });
  }
}

export {
  RETAINED_TAIL_MAX_CHARS,
  selectCompactionSplit,
  type CompactionSplit,
} from './compactionSplit';
