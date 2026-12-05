/**
 * One compaction attempt's own state, and the two writers that keep it whole.
 *
 * `compactOnce` runs as phases — choose the cut, summarize it, apply the
 * result — and each phase learns something the terminal attempt row has to
 * carry: the summarizer call count, the provider finish reason, the host facts
 * that were fitted, which check refused, whether the floor-mode retry was the
 * one that ran. Those were eight loose `attempt*` locals plus a `logAttempt`
 * closure and a wrapped `onFailureCategory`; this record is the same state
 * under one name, so a phase reports into the attempt it acted on instead of
 * re-deriving what the other phases saw.
 *
 * Nothing outside the attempt reads it back: it exists for the session log.
 */

import type { ConversationRuntime } from '../conversation/sessionTypes';
import type { CompactionAttemptLogEntry } from '../conversation/SessionLogger';
import { logAttemptSafely } from './compactionAttemptPolicy';
import type {
  CompactionDeps,
  CompactionOutcome,
  CompactionTrigger,
} from './compactionServiceTypes';
import type { CompactionFailureCategory, InvalidSummaryDetail } from './compactionFailure';

/** The header every row of one attempt carries, fixed when the attempt opens. */
export interface CompactionAttemptHeader {
  attemptId: string;
  trigger: CompactionTrigger;
  /** Exact server-reported context when the attempt began. */
  usedTokens: number;
  /** Per-slot window, 0 when the model has no configured context. */
  maxTokens: number;
  /** Estimated characters of the window being compacted, known at start. */
  windowChars: number;
}

/** One row of the attempt: the start row, or the terminal row. */
type AttemptLogEntry = Pick<CompactionAttemptLogEntry, 'phase'> &
  Partial<CompactionAttemptLogEntry>;

export interface CompactionAttempt {
  /** Which check ended the attempt, once one has reported it. */
  category?: CompactionFailureCategory;
  /** Summarizer calls issued so far, from the stage's `onCalls`. */
  calls?: number;
  /** Provider finish reason, kept so a salvage reads apart from a clean stop. */
  finishReason?: string;
  /** The attempt ran on its single floor-mode retry. */
  floorMode?: boolean;
  /** The summary was cut off by the output cap and its complete part was kept. */
  salvagedFromLength?: boolean;
  repairedSections?: string[];
  /** Estimated characters of the replacement window; unknown until one exists. */
  candidateChars?: number;
  /** Which check rejected the summary, with its fixed diagnostic labels. */
  invalidSummary?: InvalidSummaryDetail | undefined;
  /** Host-block facts, replaced wholesale when the stage fits them. */
  hostFields: Partial<CompactionAttemptLogEntry>;
  /** Write one row for this attempt, with the fixed header merged in. */
  log(entry: AttemptLogEntry): void;
  /** Record the failure category, then hand it to the caller's policy hook. */
  reportCategory(category: CompactionFailureCategory): void;
  /**
   * Write the terminal row: every fact the phases learned, mapped to the row's
   * keys in one place. A field that was never set is omitted, not written as
   * `undefined`, so an absent host fit and a zero host fit stay distinguishable.
   */
  finish(outcome: CompactionOutcome): void;
}

/**
 * Opens the record for one attempt: the header is fixed here, and every later
 * row of this attempt carries it unchanged.
 *
 * @param callerCategory The policy hook the compaction was called with (the
 * automatic retry-after-failure state), or none for a manual compaction.
 */
export function openCompactionAttempt(
  deps: CompactionDeps,
  conv: ConversationRuntime,
  header: CompactionAttemptHeader,
  callerCategory?: (category: CompactionFailureCategory) => void,
): CompactionAttempt {
  const attempt: CompactionAttempt = {
    hostFields: {},
    log: (entry) =>
      logAttemptSafely(deps, conv, {
        attemptId: header.attemptId,
        trigger: header.trigger,
        usedTokens: header.usedTokens,
        maxTokens: header.maxTokens,
        windowChars: header.windowChars,
        ...entry,
      }),
    reportCategory: (category) => {
      attempt.category = category;
      callerCategory?.(category);
    },
    finish: (outcome) => {
      attempt.log({
        phase: 'finished',
        outcome,
        ...(attempt.category ? { category: attempt.category } : {}),
        ...(attempt.calls !== undefined ? { calls: attempt.calls } : {}),
        ...(attempt.finishReason ? { finishReason: attempt.finishReason } : {}),
        ...(attempt.candidateChars !== undefined ? { candidateChars: attempt.candidateChars } : {}),
        ...attempt.hostFields,
        ...(attempt.invalidSummary ? { invalidSummary: attempt.invalidSummary } : {}),
        ...(attempt.floorMode ? { floorMode: true } : {}),
        ...(attempt.salvagedFromLength ? { salvagedFromLength: true } : {}),
        ...(attempt.repairedSections?.length ? { repairedSections: attempt.repairedSections } : {}),
      });
    },
  };
  return attempt;
}
