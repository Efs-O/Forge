/**
 * Compaction between two rounds of a running turn.
 *
 * The post-turn trigger (`ContextBudgetPublisher.evaluateThresholds`) never sees
 * a long turn's growth: one turn can start at 60% and exhaust the window before
 * it ends, and the user got a failed turn, a "send a new instruction", and then
 * an automatic resume contradicting both. See docs/plans/MID_TURN_COMPACTION_PLAN.md.
 */

import type { ForgeConfig } from '../../config/types';
import type { ConversationRuntime } from '../conversation/sessionTypes';
import type { CompactionOutcome } from './CompactionService';
import { DEFAULT_AUTO_COMPACT_AT } from '../ContextBudgetPublisher';
import { formatCompactionResumeNote } from './compactionTypes';
import { getLogger } from '../../util/logger';

const log = getLogger();

/**
 * Appended after a mid-turn compaction. The compacted window ends on the
 * summary's assistant half whenever no tail was retained — and mid-turn one
 * almost never is — which llama-server would continue as a prefill. Neutral on
 * purpose, like RESUME_PROMPT: the task state lives in the compacted context.
 */
export const MID_TURN_RESUME_NUDGE =
  'Forge: the context was compacted mid-task to make room. Continue the active task from the compacted context.';

export interface MidTurnCompactionDeps {
  getConfig: () => ForgeConfig;
  /** Measured usage and per-slot window — the numbers the post-turn trigger reads. */
  snapshot: (conv: ConversationRuntime) => { used: number; max: number };
  compact: (
    conversationId: string,
    decisionTokens?: number,
    signal?: AbortSignal,
  ) => Promise<CompactionOutcome>;
}

function computeMidTurnDecision(
  used: number,
  request: {
    rawUsed?: number | undefined;
    trimmedUsed?: number | undefined;
    sentForecast?: number | undefined;
  },
) {
  const trimSaving =
    request.rawUsed !== undefined && request.trimmedUsed !== undefined
      ? Math.max(0, request.rawUsed - request.trimmedUsed)
      : 0;
  const forecast =
    request.sentForecast === undefined ? request.rawUsed : request.sentForecast + trimSaving;
  return {
    trimSaving,
    forecast,
    decisionTokens: Math.max(used, forecast ?? 0),
  };
}

function logMidTurnCompaction(
  used: number,
  max: number,
  request: { exhausted: boolean; rawUsed?: number | undefined; sentForecast?: number | undefined },
  decision: { trimSaving: number; forecast: number | undefined; decisionTokens: number },
): void {
  if (max > 0) {
    log.info(
      `[auto-compact] mid-turn at ${Math.round((decision.decisionTokens / max) * 100)}% ` +
        `(forecast=${decision.forecast ?? 'unknown'} sent=${request.sentForecast ?? 'unknown'} ` +
        `trimSaving=${decision.trimSaving} reported=${used} raw=${request.rawUsed ?? 'unknown'}) — compacting`,
    );
  } else if (request.exhausted) {
    log.info('[auto-compact] next round cannot fit — compacting mid-turn');
  } else {
    log.info('[auto-compact] context trim advanced — compacting');
  }
}

/** Resolves true only when the conversation was compacted. */
export async function compactMidTurn(
  deps: MidTurnCompactionDeps,
  conv: ConversationRuntime,
  request: {
    exhausted: boolean;
    rawUsed?: number | undefined;
    trimmedUsed?: number | undefined;
    sentForecast?: number | undefined;
    trimAdvanced?: boolean;
  },
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const auto = deps.getConfig().auto_compact;
  // `resume: false` opts out of Forge continuing a task on its own after a
  // compaction, which is exactly what compacting mid-turn does.
  if (auto?.enabled !== true || auto.resume === false) return false;
  const { used, max } = deps.snapshot(conv);
  const decision = computeMidTurnDecision(used, request);
  if (
    !request.exhausted &&
    !request.trimAdvanced &&
    (max <= 0 || decision.decisionTokens / max < (auto.at ?? DEFAULT_AUTO_COMPACT_AT))
  ) {
    return false;
  }
  logMidTurnCompaction(used, max, request, decision);
  const outcome = signal
    ? await deps.compact(conv.id, decision.decisionTokens, signal)
    : await deps.compact(conv.id, decision.decisionTokens);
  signal?.throwIfAborted();
  if (outcome !== 'compacted') return false;
  const resumeNote = conv.compaction?.resumeNote;
  const content = resumeNote
    ? `${MID_TURN_RESUME_NUDGE}\n\n${formatCompactionResumeNote(resumeNote)}`
    : MID_TURN_RESUME_NUDGE;
  conv.messages.push({ role: 'user', content, internal: true });
  if (resumeNote && conv.compaction) delete conv.compaction.resumeNote;
  return true;
}
