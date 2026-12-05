/**
 * Where to cut a conversation, and the measurements taken at that moment.
 *
 * Chosen once, before any summarizer call, and read unchanged by every later
 * phase: the stage needs the transcript slice and the budget facts, and the
 * apply step needs the window size its candidate is compared against. Taking
 * them together is the point — re-measuring after the summarization would move
 * the cut under a turn that arrived meanwhile (see `compactionStage.ts`).
 */

import * as vscode from 'vscode';
import type { ChatMessage } from '../../llm/types';
import type { ConversationRuntime } from '../conversation/sessionTypes';
import type { CompactionDeps } from './compactionServiceTypes';
import { compactionBudget } from './compactionBudget';
import { reportedContextTokens } from '../../util/contextBudget';
import { compactionWindowChars } from './compactionWindow';
import { selectCompactionSplit, type CompactionSplit } from './compactionSplit';

/** Per-slot window and thresholds, as the host reported them for this conversation. */
type CompactionMetrics = NonNullable<ReturnType<Required<CompactionDeps>['compactionMetrics']>>;

/** What this compaction will cut, and what the budget looked like when it chose. */
export interface CompactionCut {
  /** Index of `pending[0]` in `conv.messages`. */
  from: number;
  /** The messages still being sent to the model, snapshotted while choosing. */
  pending: ChatMessage[];
  /** Estimated characters of the window before any replacement. */
  beforeChars: number;
  /** Absent when the caller supplies no metrics sink. */
  metrics?: CompactionMetrics | undefined;
  /** Per-slot window, 0 when the model has no configured context. */
  modelMax: number;
  /** Tokens held back for reasoning. */
  thinkingTokens: number;
  /** The summarizer's output cap, in tokens. */
  outputLimitTokens: number;
  /** The chosen boundary: what gets summarized, what stays verbatim. */
  split: CompactionSplit;
}

/**
 * Picks the cut point, or returns `null` when there is not enough history to
 * compact. The user-facing notice for that case is this function's, because it
 * is the only reason a compaction stops here rather than later.
 */
export function planCompactionCut(
  deps: CompactionDeps,
  conv: ConversationRuntime,
  auto: boolean,
): CompactionCut | null {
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
    if (!auto) {
      void vscode.window.showInformationMessage(
        'Forge: not enough conversation history to compact.',
      );
    }
    return null;
  }
  return {
    from,
    pending,
    beforeChars,
    metrics,
    modelMax,
    thinkingTokens,
    outputLimitTokens: metrics?.outputLimitTokens ?? 0,
    split,
  };
}
