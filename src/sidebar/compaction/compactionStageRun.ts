/**
 * The summarizing phase of one compaction: snapshot evidence, run the stage,
 * and retry it once in floor mode when the first run is refused for size.
 *
 * Split out of `CompactionService.ts`. The service owns when a compaction runs
 * and what is done with the result; `compactionStage.ts` owns producing a
 * summary for one split; this file owns the one request-and-retry sequence
 * around it, including the bracket that keeps the conversation busy for its
 * duration — the release belongs with the request it guards, so both stay here.
 */

import type { ConversationRuntime } from '../conversation/sessionTypes';
import type { CompactionAttemptLogEntry } from '../conversation/SessionLogger';
import type { CompactionAttempt } from './compactionAttemptState';
import type { CompactionCut } from './compactionCutPlan';
import type { CompactionDeps } from './compactionServiceTypes';
import { runCompactionStage, type CompactionStageResult } from './compactionStage';
import { PromptIncompleteError, type PromptRunOptions } from '../PromptRun';
import { floorModeSplit } from './compactionSplit';
import { compactionFailureCategory } from './compactionFailure';
import { getLogger } from '../../util/logger';
import { compactionRefusalNotice } from './compactionRefusal';
import { errorMessage } from '../../util/describeError';
import { strataLaneLabel } from '../../llm/strataLane';

const log = getLogger();

export interface SummarizeStageInput {
  deps: CompactionDeps;
  conv: ConversationRuntime;
  cut: CompactionCut;
  /** Reports the call count, the provider finish reason and the host facts. */
  attempt: CompactionAttempt;
  /** A mid-turn compaction must not touch the turn's streaming bubble. */
  midTurn: boolean;
  /** Releases the busy mark taken before the summarization began. */
  release: () => void;
  /** Optional turn abort signal so Stop cancels summarization promptly. */
  signal?: AbortSignal | undefined;
}

export type SummarizeStageOutcome =
  /** No summary could shrink this window; the notice was already posted. */
  | { kind: 'refused' }
  | {
      kind: 'summarized';
      stage: Extract<CompactionStageResult, { kind: 'summarized' }>;
      /** The attempt succeeded on its floor-mode retry. */
      floorMode: boolean;
    };

/**
 * Asks the model for the summary, then releases the conversation and closes the
 * generation bubble — in that order, before anything is written to the
 * transcript, so a prompt typed during the summarization is queued and flushed
 * after the cut rather than racing it.
 */
export async function runSummarizeStage(
  input: SummarizeStageInput,
): Promise<SummarizeStageOutcome> {
  const { deps, conv, cut, attempt, midTurn, release } = input;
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
        log.info(`[compact] repo snapshot unavailable — ${errorMessage(err)}`);
      }
    }
    input.signal?.throwIfAborted();
    const stageInput = {
      deps,
      conv,
      pending: cut.pending,
      from: cut.from,
      beforeChars: cut.beforeChars,
      modelMax: cut.modelMax,
      thinkingTokens: cut.thinkingTokens,
      outputLimitTokens: cut.outputLimitTokens,
      repoState,
      runPrompt: async (text: string, id: string, promptOptions: PromptRunOptions) => {
        try {
          // The summary is made for this chat, so the local Strata engine files it
          // under the chat's letter, like the chat's own turns.
          return await deps.runPromptToMarkdown(text, id, {
            ...promptOptions,
            laneLabel: strataLaneLabel(conv),
            ...(input.signal ? { signal: input.signal } : {}),
          });
        } catch (err) {
          // Preserve the finish reason in the durable attempt record.
          if (err instanceof PromptIncompleteError)
            attempt.finishReason = err.finishReason ?? 'none';
          throw err;
        }
      },
      onCalls: (issued: number) => {
        attempt.calls = issued;
      },
      onHostFields: (fields: Partial<CompactionAttemptLogEntry>) => {
        attempt.hostFields = fields;
      },
    };
    let floorMode = false;
    let result: CompactionStageResult;
    try {
      result = await runCompactionStage({ ...stageInput, split: cut.split, floorMode: false });
    } catch (err) {
      // One retry, only for a size refusal raised before any summarizer call:
      // no retained tail, required host facts at their floors, and the older
      // transcript shed up front. A refusal after a call is the model's
      // output, which a smaller request does not fix.
      if (compactionFailureCategory(err) !== 'budget-refusal' || attempt.calls !== undefined)
        throw err;
      log.info(`[compact] ${errorMessage(err)} — retrying once in floor mode`);
      floorMode = true;
      attempt.floorMode = true;
      result = await runCompactionStage({
        ...stageInput,
        split: floorModeSplit(cut.pending),
        floorMode: true,
      });
    }
    if (result.kind === 'not-smaller') {
      deps.post({
        type: 'notice',
        message: compactionRefusalNotice(result.floorChars, cut.beforeChars, midTurn),
        conversationId: conv.id,
      });
      attempt.reportCategory('budget-refusal');
      return { kind: 'refused' };
    }
    return { kind: 'summarized', stage: result, floorMode };
  } finally {
    release();
    if (!midTurn) deps.post({ type: 'done', finishReason: 'stop', conversationId: conv.id });
  }
}
