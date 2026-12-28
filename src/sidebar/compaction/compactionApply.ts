/**
 * Applying a summary that the model already produced: fit the text, check the
 * replacement it would make, and only then write it to the conversation.
 *
 * Split out of `CompactionService.ts`. Nothing here asks the model anything; it
 * owns the durable write. The order of its three steps is the contract:
 * `fitSummaryText` may throw a budget refusal, `measureReplacementCandidate`
 * reads `conv.compaction` before `commitCompaction` overwrites it, and the
 * conversation changes only once the candidate is known to be better.
 */

import { bumpTranscriptEpoch } from '../conversation/transcriptTail';
import * as vscode from 'vscode';
import type { ConversationRuntime } from '../conversation/sessionTypes';
import type { CompactionAttempt } from './compactionAttemptState';
import type { CompactionCut } from './compactionCutPlan';
import type {
  CompactionDeps,
  CompactionOutcome,
  CompactionTrigger,
} from './compactionServiceTypes';
import type { CompactionStageResult } from './compactionStage';
import type { CompactionDivider, CompactionState } from './compactionTypes';
import { COMPACTION_CHARS_PER_TOKEN } from '../../util/tokenEstimate';
import { reportedContextTokens } from '../../util/contextBudget';
import { resetContextTrimState } from '../../agent/toolResultContext';
import { appendDisplayNotice } from '../conversation/displayNotices';
import { capSummary, unusableSummaryReason } from './compactionPrompt';
import { compactionRefusalNotice } from './compactionRefusal';
import { CompactionFailure } from './compactionFailure';
import { MIN_WINDOW_CHARS_FOR_FIT_GUARD } from './compactionStage';
import { compactionWindowChars } from './compactionWindow';
import { getLogger } from '../../util/logger';

const log = getLogger();

/** What the summary became after the resume note was joined and it was capped. */
type FittedSummary = { kind: 'ok'; trimmed: string } | { kind: 'unusable' };

/** The replacement context, ready to write: state, generation and boundaries. */
interface Replacement {
  candidate: CompactionState;
  generation: number;
  dividers: CompactionDivider[];
}

export interface ApplyCompactionInput {
  deps: CompactionDeps;
  conv: ConversationRuntime;
  cut: CompactionCut;
  stage: Extract<CompactionStageResult, { kind: 'summarized' }>;
  attempt: CompactionAttempt;
  trigger: CompactionTrigger;
  midTurn: boolean;
  /** What the user asked for, not what the attempt did: the notices read this. */
  auto: boolean;
  /**
   * The size the compaction decided on, when the trigger forecast it (a
   * mid-turn decision over the untrimmed history). Optional: manual and
   * post-turn compactions have no separate forecast.
   */
  decisionTokens?: number | undefined;
}

/**
 * Writes the summary in, or returns `'failed'` when a check refused it. A
 * refusal posts its own notice; an over-long result throws, and the service
 * turns that into the failure notice and the terminal attempt row.
 */
export function applyCompaction(input: ApplyCompactionInput): CompactionOutcome {
  const fitted = fitSummaryText(input.stage, input.attempt);
  if (fitted.kind === 'unusable') return 'failed';
  const measured = measureReplacementCandidate(input, fitted.trimmed);
  if (measured.kind === 'refused') return 'failed';
  return commitReplacement(input, fitted.trimmed, measured.replacement);
}

/** Join the resume note, cap to the ceiling, and reject a summary with no content. */
function fitSummaryText(
  stage: Extract<CompactionStageResult, { kind: 'summarized' }>,
  attempt: CompactionAttempt,
): FittedSummary {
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
  if (unusable === undefined) return { kind: 'ok', trimmed };
  attempt.invalidSummary = {
    invalid_reason: 'unusable',
    invalid_check: unusable,
    written_chars: trimmed.length,
  };
  log.info(`[compact] rejected unusable summary (${trimmed.length} chars)`);
  attempt.reportCategory('invalid-summary');
  void vscode.window.showWarningMessage(
    trimmed
      ? 'Forge: compaction produced no usable summary — context is unchanged.'
      : 'Forge: compaction returned no summary.',
  );
  return { kind: 'unusable' };
}

/**
 * Build the replacement state and check that it really shrinks the window.
 *
 * `conv.compaction` is read here, before the commit overwrites it, and shared
 * with the log row so the two can never disagree about which generation this
 * was.
 */
function measureReplacementCandidate(
  input: ApplyCompactionInput,
  trimmed: string,
): { kind: 'ok'; replacement: Replacement } | { kind: 'refused' } {
  const { deps, conv, cut, stage, trigger, midTurn, attempt } = input;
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
    Math.max(conv.compaction?.generation ?? 0, ...previousDividers.map((item) => item.generation)) +
    1;
  const candidate = stage.hostContext.candidate(trimmed);

  // Does the candidate actually shrink the window?
  //
  // The returned summary can be long enough to undo the estimated reduction.
  const afterChars = compactionWindowChars(conv.messages, candidate);
  attempt.candidateChars = afterChars;
  if (afterChars > stage.budget.replacementMaxChars) {
    throw new CompactionFailure(
      'budget-refusal',
      `Replacement context needs an estimated ${afterChars} characters, above its ${stage.budget.replacementMaxChars}-character budget; previous context kept.`,
    );
  }
  if (cut.beforeChars >= MIN_WINDOW_CHARS_FOR_FIT_GUARD && afterChars >= cut.beforeChars) {
    log.info(
      `[compact] candidate window is not smaller (~${afterChars} vs ~${cut.beforeChars} chars) — keeping the previous state`,
    );
    deps.post({
      type: 'notice',
      message: compactionRefusalNotice(afterChars, cut.beforeChars, midTurn),
      conversationId: conv.id,
    });
    attempt.reportCategory('budget-refusal');
    return { kind: 'refused' };
  }
  log.info(
    `[compact] replacement~${Math.ceil(afterChars / COMPACTION_CHARS_PER_TOKEN)} estimated tokens, summary=${trimmed.length} chars, omitted-source=${stage.summaryPrompt.includes('omitted for space')}`,
  );
  return {
    kind: 'ok',
    replacement: {
      candidate,
      generation,
      dividers: [
        ...previousDividers,
        {
          generation,
          fromIndex: stage.fromIndex,
          source: trigger === 'auto' || trigger === 'admission' ? 'auto' : 'manual',
        },
      ],
    },
  };
}

/** What the floor-mode retry gave up, for its one notice. */
function reducedModeNote(shed: readonly string[]): string {
  return ['no recent messages kept verbatim', 'older history condensed', ...shed].join(', ');
}

/** Write the replacement in, record it, and tell both the host and the user. */
function commitReplacement(
  input: ApplyCompactionInput,
  trimmed: string,
  replacement: Replacement,
): CompactionOutcome {
  const { deps, conv, cut, stage, attempt, trigger, auto, decisionTokens } = input;
  // Non-destructive: recorded only once the candidate is known to be better.
  // A loaded group whose schemas lived only in a `load_tool_group` result
  // deactivates here: the summary does not carry them, so the model loads the
  // group again and gets them again.
  deps.lazyToolGroups?.forgetResultSchemaGroups(conv.id);
  conv.compaction = {
    ...replacement.candidate,
    generation: replacement.generation,
    dividers: replacement.dividers,
  };
  // A divider moved into the middle of the transcript: the panel's held rows are stale.
  bumpTranscriptEpoch(conv);
  resetContextTrimState(conv);
  conv.updatedAt = Date.now();
  // Before invalidateExactTokenBudget below: that deletes the very counters
  // this row exists to preserve.
  const usedBefore = reportedContextTokens(conv);
  conv.compaction.resumeNote = {
    generation: replacement.generation,
    usedTokens: usedBefore,
    ...(cut.metrics && cut.metrics.max > 0 ? { maxTokens: cut.metrics.max } : {}),
    ...(decisionTokens !== undefined ? { decisionTokens } : {}),
  };
  deps.logCompaction?.(conv, {
    generation: replacement.generation,
    fromIndex: stage.fromIndex,
    usedTokens: usedBefore,
    maxTokens: cut.metrics?.max ?? 0,
    summaryChars: trimmed.length,
    summary: trimmed,
    trigger,
    ...(cut.metrics?.threshold !== undefined ? { threshold: cut.metrics.threshold } : {}),
    ...(decisionTokens !== undefined ? { decisionTokens } : {}),
  });
  deps.invalidateExactTokenBudget(conv);
  // The size at the cut, because nothing else can show it: the token bar has
  // just been reset to `0 / max` by invalidateExactTokenBudget above, so the
  // moment a compaction lands is the moment the number that triggered it
  // stops being visible anywhere. Both figures are exact — `usedBefore` is
  // the server's own count, read before the counters were cleared. Omitted
  // rather than guessed when the model has no configured window. When the
  // trigger decided on a larger untrimmed forecast, that forecast leads: the
  // owner read the trimmed figure as "compacted at 70% instead of ~85%".
  const atSize =
    cut.metrics && cut.metrics.max > 0
      ? decisionTokens !== undefined && decisionTokens > usedBefore
        ? ` at ${decisionTokens.toLocaleString()} / ${cut.metrics.max.toLocaleString()}` +
          ` (${usedBefore.toLocaleString()} sent after trimming)`
        : ` at ${usedBefore.toLocaleString()} / ${cut.metrics.max.toLocaleString()}`
      : '';
  const noticeText = attempt.floorMode
    ? `Conversation compacted in reduced mode${atSize}: ${reducedModeNote(stage.shed)}. Chat history is unchanged.`
    : `Conversation compacted${atSize}. Chat history is unchanged.`;
  appendDisplayNotice(conv, noticeText);
  deps.persistSession();
  deps.postSessionSync();
  deps.postTokenBudget(conv);
  if (!auto) {
    void vscode.window.showInformationMessage(
      'Forge: context compacted. Your chat history is unchanged.',
    );
  }
  // A kept cut-off summary records the finish it really had, so the log
  // tells a salvage apart from a clean stop.
  attempt.salvagedFromLength = stage.salvagedFromLength;
  attempt.repairedSections = stage.repairedSections;
  attempt.finishReason = stage.salvagedFromLength ? 'length' : 'stop';
  return 'compacted';
}
