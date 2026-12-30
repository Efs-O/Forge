/** Reconcile only an owner's successful manual close of a failed job run.
 * Match conversation, cleared task marker, attended chat, and start time; leave green runs and clean skips unchanged.
 * Update run status only; preserve schedule state and do not send a duplicate Telegram notice.
 * Fire-and-forget with logged failures; the new last row makes reconciliation one-shot.
 */
import type { ContextThresholdAction } from '../sidebar/ContextBudgetPublisher';
import type { RequestChainContext } from '../sidebar/RequestChainLifecycle';
import type { ConversationRuntime } from '../sidebar/conversation/sessionTypes';
import type { ForgeTurnOutcome } from '../sidebar/turn/turnOutcome';
import { unattendedConversations } from '../chat/unattendedConversations';
import { getLogger } from '../util/logger';
import { JobStore } from './JobStore';
import { truncate } from './jobDescribe';
import type { JobFile, JobState, RunRow } from './jobSchema';
import { logDetachedRejection } from '../util/detachedPromise';

/** The prefix every reconciled row carries, so the card says how it went green. */
export const RESUMED_RUN_SUMMARY_PREFIX = 'resumed by the owner after a failed run: ';

/** What a turn that answered with nothing contributes to that summary. */
export const RESUMED_RUN_NO_REPLY = '(no reply text)';

/** The longest first line a reconciled summary keeps (the panel shows 120). */
export const RESUMED_RUN_SUMMARY_MAX_CHARS = 200;

/** What a reconciliation writes: the row to append and the state to patch. */
export interface ResumedRunDecision {
  /** `at` is the owner's turn start, not the failed run's, so the log stays ordered. */
  row: RunRow;
  /** Exactly `consecutive_failures`, `last_ok_at` and `last_run_at` — nothing else. */
  patch: Partial<JobState>;
}

/** The first line of a turn's answer, trimmed for the summary, or the no-reply text. */
export function resumedRunSummary(finalText: string): string {
  for (const line of finalText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    return RESUMED_RUN_SUMMARY_PREFIX + truncate(trimmed, RESUMED_RUN_SUMMARY_MAX_CHARS);
  }
  return RESUMED_RUN_SUMMARY_PREFIX + RESUMED_RUN_NO_REPLY;
}

/**
 * The pure half: given what the store says about one job and what just happened
 * in a chat, decide whether that turn closes that job's failed run. Returns
 * `null` for every case where it does not, so the caller writes nothing.
 *
 * `finalText` is the owner's turn answer (the row's summary comes from it) and
 * `now` is the clock the state patch stamps; both are parameters rather than
 * reads so a test can pin them instead of racing a wall clock.
 */
export function resumedRunDecision(
  jobFile: JobFile,
  lastRow: RunRow | null,
  conversationId: string,
  turnStartedAt: number,
  finalText: string,
  now: number = Date.now(),
): ResumedRunDecision | null {
  // A failed run, for any cause — cancelled, interrupted, a stopped or
  // unloaded model server, a cap timeout, a stream-stall watchdog, a
  // `RESULT: failed` report, or anything else that threw. A skip counts only
  // while the job still carries a failure streak: a clean skip means the job
  // is already fine and this turn has nothing to repair.
  if (!lastRow) return null;
  const failingStreak = jobFile.state.consecutive_failures > 0;
  if (lastRow.outcome !== 'failed' && !(lastRow.outcome === 'skipped' && failingStreak)) {
    return null;
  }
  // The chat must be the one this job owns, and the job must have no run in
  // flight: a `task_run` means the job's own turn is running (or its stale
  // heartbeat is), and that turn must never close its own failed row.
  if (jobFile.state.conversation_id !== conversationId) return null;
  if (jobFile.state.task_run !== null) return null;
  // The same thing said a second way, for the window where the marker outlives
  // the state read: an unattended chat is a job run, not an owner finishing up.
  if (unattendedConversations.has(conversationId)) return null;
  // The turn has to start after the failed run's row, or it is that run itself.
  if (!(turnStartedAt > lastRow.at)) return null;
  return {
    row: {
      at: turnStartedAt,
      late: false,
      outcome: 'ok',
      changed: true,
      summary: resumedRunSummary(finalText),
      delivered: 0,
      resumed: true,
    },
    patch: { consecutive_failures: 0, last_ok_at: now, last_run_at: now },
  };
}

/** Re-read job and run state before writing to avoid racing a delete or scheduler start.
 * Never throw; log failures with the job id and leave the card unchanged.
 */
export async function recordResumedRun(
  store: JobStore,
  conversationId: string,
  turnStartedAt: number,
  finalText: string,
  now: number = Date.now(),
): Promise<void> {
  const log = getLogger();
  let jobId: string | undefined;
  try {
    for (const listed of await store.loadAll()) {
      if (listed.state.conversation_id !== conversationId) continue;
      jobId = listed.job.id;
      const runs = await store.readRuns(listed.job.id);
      const decision = resumedRunDecision(
        listed,
        runs.length > 0 ? runs[runs.length - 1] : null,
        conversationId,
        turnStartedAt,
        finalText,
        now,
      );
      if (!decision) return;
      const fresh = await store.load(listed.job.id);
      if (!fresh) return; // deleted since the listing: nothing left to reconcile
      const freshRuns = await store.readRuns(listed.job.id);
      const stillOpen = resumedRunDecision(
        fresh,
        freshRuns.length > 0 ? freshRuns[freshRuns.length - 1] : null,
        conversationId,
        turnStartedAt,
        finalText,
        now,
      );
      if (!stillOpen) return; // a newer row, or a run started in the meantime
      await store.appendRun(listed.job.id, decision.row);
      store.patchState(listed.job.id, decision.patch);
      return;
    }
  } catch (err) {
    log.error(
      `[resumedRun] could not close a failed run for chat ${conversationId}` +
        `${jobId ? ` (job ${jobId})` : ''}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** The store the sidebar reconciles through: the same `~/.forge/jobs` tree the
 *  panel, the scheduler and `manage_jobs` read. `JobStore` holds no cache —
 *  every read goes to disk — so a second instance in the same process cannot
 *  diverge from the one the panel holds, and the panel's own `fs.watch` on
 *  `runs/` is what turns the card green after this write. */
const sidebarJobsStore = new JobStore();

/** The post-turn context policy, as `SendPipeline` needs it wrapped. */
export interface AfterTurnPolicy {
  evaluateAfterTurn(
    conv: ConversationRuntime,
    chain: RequestChainContext,
  ): Promise<ContextThresholdAction | undefined>;
}

/**
 * The start of the turn that just finished. `SendPipeline` knows the prompt's
 * creation time, but `evaluateAfterTurn` is handed only the conversation, the
 * chain and the turn, and the transcript already carries that time on the
 * message the turn began with: the last user message. A record with no stamp
 * falls back to now, which still passes `turnStartedAt > lastRow.at` for a run
 * that stopped earlier.
 */
export function lastTurnStartAt(conv: ConversationRuntime): number {
  for (let index = conv.messages.length - 1; index >= 0; index--) {
    const message = conv.messages[index];
    if (message?.role !== 'user') continue;
    return typeof message.createdAt === 'number' ? message.createdAt : Date.now();
  }
  return Date.now();
}

/**
 * Wrap the post-turn context policy so a completed turn in a job's chat first
 * closes the failed run there. Only a `completed` turn counts: a
 * failed, cancelled or interrupted one has nothing to reconcile, and a job's
 * own turn is refused by the guards inside `resumedRunDecision` rather than by
 * a check here, so one decision answers both questions.
 */
export function withResumedRunReconciliation(
  policy: AfterTurnPolicy,
  store: JobStore = sidebarJobsStore,
): (
  conv: ConversationRuntime,
  chain: RequestChainContext,
  turn: ForgeTurnOutcome,
) => Promise<ContextThresholdAction | undefined> {
  return (conv, chain, turn) => {
    if (turn.kind === 'completed') {
      logDetachedRejection(
        recordResumedRun(store, conv.id, lastTurnStartAt(conv), turn.finalText),
        'jobs: record a resumed run',
      );
    }
    return policy.evaluateAfterTurn(conv, chain);
  };
}
