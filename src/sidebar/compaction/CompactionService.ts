/**
 * Compaction execution: turning a conversation into a summary + verbatim tail.
 *
 * Sole owner of *how* a compaction is produced, and of the order its phases run
 * in. `compactionWindow.ts` owns how the recorded result is applied at request
 * time. The steps live beside this file: `compactionCutPlan.ts` chooses the cut
 * point, `compactionStageRun.ts` asks the model and retries once in floor mode,
 * `compactionApply.ts` writes the replacement in, and `compactionAttemptState.ts`
 * holds what those phases report into the session log.
 */

import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import type {
  CompactionDeps,
  CompactionOptions,
  CompactionOutcome,
  CompactionTrigger,
} from './compactionServiceTypes';
import { runCompactionWithPolicy } from './compactionAttemptPolicy';
import { CompactionFailure, compactionFailureCategory } from './compactionFailure';
import { PromptIncompleteError } from '../PromptRun';
import { reportedContextTokens } from '../../util/contextBudget';
import { planCompactionCut } from './compactionCutPlan';
import { openCompactionAttempt } from './compactionAttemptState';
import { runSummarizeStage } from './compactionStageRun';
import { applyCompaction } from './compactionApply';
import { errorMessage } from '../../util/describeError';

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
  signal?: AbortSignal,
): Promise<CompactionOutcome> {
  return runCompaction(deps, conversationId, {
    auto: true,
    trigger: 'auto',
    midTurn: true,
    ...(decisionTokens !== undefined ? { decisionTokens } : {}),
    ...(signal ? { signal } : {}),
  });
}

/**
 * Runs one compaction against the active conversation.
 *
 * Four phases, in this order: `planCompactionCut` chooses the cut point,
 * `runSummarizeStage` asks the model for the summary while the conversation is
 * marked busy, `applyCompaction` writes the replacement in, and the `finally`
 * below closes the attempt. The record they report into is `attempt` — each
 * phase writes only what it learned, and only the terminal row reads it back.
 *
 * `auto` changes the messaging (an automatic compaction the user did not ask
 * for should not pop modal-ish information toasts) and applies the automatic
 * retry-after-failure policy.
 */
function recordCompactionFailure(
  deps: CompactionDeps,
  conversationId: string,
  attempt: ReturnType<typeof openCompactionAttempt>,
  err: unknown,
): 'failed' {
  const category = compactionFailureCategory(err);
  if (err instanceof PromptIncompleteError) attempt.finishReason = err.finishReason ?? 'none';
  if (err instanceof CompactionFailure) attempt.invalidSummary = err.invalidSummary;
  attempt.reportCategory(category);
  deps.post({
    type: 'error',
    message: `Forge: compaction failed — ${errorMessage(err)}`,
    conversationId,
  });
  return 'failed';
}

async function compactOnce(
  deps: CompactionDeps,
  conversationId: string,
  options: CompactionOptions,
): Promise<CompactionOutcome> {
  const trigger: CompactionTrigger = options.trigger ?? 'sidebar';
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
  const cut = planCompactionCut(deps, conv, options.auto);
  if (!cut) return 'skipped';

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
  const attempt = openCompactionAttempt(
    deps,
    conv,
    {
      attemptId: randomUUID(),
      trigger,
      usedTokens: reportedContextTokens(conv),
      maxTokens: cut.modelMax,
      windowChars: cut.beforeChars,
    },
    options.onFailureCategory,
  );
  attempt.log({
    phase: 'start',
    ...(options.decisionTokens !== undefined ? { decisionTokens: options.decisionTokens } : {}),
  });
  let outcome: CompactionOutcome = 'failed';
  try {
    options.signal?.throwIfAborted();
    const summarized = await runSummarizeStage({
      deps,
      conv,
      cut,
      attempt,
      midTurn,
      release,
      signal: options.signal,
    });
    options.signal?.throwIfAborted();
    if (summarized.kind === 'refused') return 'failed';
    outcome = applyCompaction({
      deps,
      conv,
      cut,
      stage: summarized.stage,
      attempt,
      trigger,
      midTurn,
      auto: options.auto,
      decisionTokens: options.decisionTokens,
    });
    return outcome;
  } catch (err) {
    if (options.signal?.aborted) throw err;
    return recordCompactionFailure(deps, conv.id, attempt, err);
  } finally {
    // Every started compaction has one terminal event, including failures while
    // applying or persisting an otherwise usable summary.
    attempt.finish(outcome);
    deps.emitCompactionEvent?.({
      conversationId: conv.id,
      phase: 'finished',
      outcome,
      trigger,
      ...(remoteOrigin ? { remoteOrigin } : {}),
    });
  }
}

export { RETAINED_TAIL_MAX_CHARS, selectCompactionSplit } from './compactionSplit';
