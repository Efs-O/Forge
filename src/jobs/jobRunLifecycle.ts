/**
 * The per-job run-lifecycle leaf functions of the scheduler, extracted from
 * `JobScheduler` (pure move — no behaviour change). These are the three
 * concerns `runJob` delegates to that are distinct from the tick/lease core:
 * running a check, applying backoff after a failure, and the D6 sleep-if-idle
 * re-suspend. Each takes only the injected deps it needs (the scheduler's
 * fields are private, so the class passes them at the call site).
 */

import type { Job, JobFile, RunRow } from './jobSchema';
import type { JobStore } from './JobStore';
import type { JobDelivery } from './JobDelivery';
import { nextDue } from './schedule';
import { runCheck, buildCheckContext } from './checks/runCheck';
import { releaseObservationSchema } from './checks/github';
import { parseJsonValue } from '../util/jsonInput';
import { getLogger } from '../util/logger';
import { describeError, errorMessage } from '../util/describeError';
import { nextDueWithBackoff, BACKOFF_THRESHOLD } from './backoff';
import {
  shouldSleepIfIdle,
  acquireWakeHold,
  type JobPowerControl,
  type PowerControl,
  type SleepIfIdleInput,
} from '../system/PowerControl';
import type { LlamacppAction } from './actions/llamacppAction';
import type { PendingModelAction } from './jobModelLane';
import type { JobsFetchCacheEntry } from './jobsFetch';
import { pendingOccurrencePatch, resolveOccurrence } from './jobTiming';

export interface ScheduledJobRunDeps {
  store: JobStore;
  power: JobPowerControl;
  delivery: JobDelivery;
  now: () => Date;
  runCheck: (jobFile: JobFile) => Promise<CheckOutcome>;
  applyBackoff: (jobFile: JobFile, message: string) => Promise<void>;
  hasModelRunner: (jobFile: JobFile) => boolean;
  queueModelAction: (candidate: PendingModelAction) => void;
}

/** The result of running a job's check. */
export interface CheckOutcome {
  observation: string | null;
  changed: boolean;
  summary: string;
}

/** Run the check. Returns the observation, whether it changed, and a summary. */
export async function runJobCheck(
  getConfig: () => { allowedHosts: readonly string[]; maxConcurrent: number },
  etagCache: Map<string, JobsFetchCacheEntry>,
  llamacpp: LlamacppAction | undefined,
  jobFile: JobFile,
): Promise<CheckOutcome> {
  const { job } = jobFile;
  const { allowedHosts } = getConfig();
  const ctx = buildCheckContext(allowedHosts, job.id, etagCache);
  let checkResult = await runCheck(jobFile, ctx);

  // A mutating action (llamacpp_update) runs when the check reports a change
  // (B5). It is the only action that mutates the machine; a failure here is a
  // failed run and backs off like any other. It needs a github_release check
  // (the tag comes from the observation) and the action to be wired.
  if (checkResult.changed && job.action?.kind === 'llamacpp_update') {
    if (job.check.kind === 'github_release' && llamacpp) {
      // The type is nullable; never parse a null observation before a machine mutation.
      const tag =
        checkResult.observation === null
          ? undefined
          : releaseObservationSchema.parse(parseJsonValue(checkResult.observation)).tag;
      if (typeof tag === 'string' && tag.length > 0) {
        const stage = await llamacpp.stage(job.action, job.id, job.check.repo, tag);
        checkResult = { ...checkResult, summary: stage.summary };
      }
    }
  }

  return checkResult;
}

/** Run one bounded check and hand any model work to the scheduler's lane. */
export async function executeScheduledJob(
  jobFile: JobFile,
  isResume: boolean,
  runNow: boolean,
  deps: ScheduledJobRunDeps,
): Promise<void> {
  const { job, state } = jobFile;
  const now = deps.now();
  const wasLate = isResume && state.next_due_at !== null && state.next_due_at < now.getTime();
  let hold: ReturnType<PowerControl['holdAwake']> | undefined;
  try {
    const wake = acquireWakeHold(deps.power, `job ${job.id}`, job.wake);
    hold = wake.hold;
    const pendingTask =
      state.task_pending && (job.action?.kind === 'agent_task' || job.action?.kind === 'retitle');
    const result = pendingTask
      ? {
          observation: state.task_pending_observation ?? state.last_observation,
          changed: true,
          summary: 'retrying pending task',
        }
      : await deps.runCheck(jobFile);
    const modelAction =
      job.action?.kind === 'agent_task'
        ? 'agent_task'
        : job.action?.kind === 'retitle'
          ? 'retitle'
          : undefined;
    if (result.changed && modelAction) {
      await handToModelLane(jobFile, wasLate, runNow, now, result, modelAction, deps);
      return;
    }
    await recordHealthyRun(jobFile, wasLate, now, result, wake.holdError, deps);
  } catch (err) {
    await recordFailedRun(jobFile, wasLate, now, errorMessage(err), deps);
  } finally {
    hold?.dispose();
  }
}

/** A model action is the scheduler's lane, not this bounded run: mark the occurrence
 *  pending and hand it over. When this window has no runner for the action, the run is
 *  recorded as failed instead. */
async function handToModelLane(
  jobFile: JobFile,
  wasLate: boolean,
  runNow: boolean,
  now: Date,
  result: CheckOutcome,
  modelAction: 'agent_task' | 'retitle',
  deps: ScheduledJobRunDeps,
): Promise<void> {
  const { job, state } = jobFile;
  const fresh = await deps.store.load(job.id);
  if (!fresh || (!fresh.job.enabled && !runNow)) return;
  if (!deps.hasModelRunner(fresh)) {
    const error =
      modelAction === 'agent_task'
        ? 'agent_task runner not wired (no host facade or backend pool)'
        : 'retitle runner not wired (no storage folder for this workspace)';
    await recordUnwiredActionRun(deps.store, deps.delivery, deps.now, jobFile, wasLate, error);
    return;
  }
  const occurrence = pendingOccurrencePatch(resolveOccurrence(fresh.state, runNow));
  const pendingSince = state.task_pending_since ?? now.getTime();
  const pendingState: JobFile = {
    ...fresh,
    state: {
      ...fresh.state,
      ...occurrence,
      last_observation: result.observation,
      task_pending: true,
      task_pending_reason: fresh.state.task_pending_reason ?? 'waiting for model admission',
      task_pending_since: pendingSince,
      task_pending_observation: result.observation,
    },
  };
  deps.store.patchState(job.id, {
    ...occurrence,
    task_pending: true,
    task_pending_reason: pendingState.state.task_pending_reason,
    task_pending_since: pendingSince,
    task_pending_observation: result.observation,
  });
  deps.queueModelAction({
    jobFile: pendingState,
    wasLate,
    runNow,
    orderAt:
      state.task_pending && state.task_pending_since !== null
        ? state.task_pending_since
        : (state.next_due_at ?? now.getTime()),
  });
}

/** A check that came back clean: deliver what changed, write the run row, and
 *  reschedule the job. */
async function recordHealthyRun(
  jobFile: JobFile,
  wasLate: boolean,
  now: Date,
  result: CheckOutcome,
  holdError: string | undefined,
  deps: ScheduledJobRunDeps,
): Promise<void> {
  const { job, state } = jobFile;
  // The check was async: re-read the definition so a job the owner changed
  // mid-check is reported as it now reads, not as it read when the run began.
  const fresh = await deps.store.load(job.id);
  if (!fresh) return;
  let delivered = 0;
  let deliveryError: string | undefined;
  let nextSummaryPending = state.summary_pending;
  let summaryDelivered = false;
  try {
    const change = await deps.delivery.deliverForChange(fresh.job, result);
    delivered = change.delivered;
    if (
      state.consecutive_failures >= BACKOFF_THRESHOLD &&
      job.action?.kind !== 'agent_task' &&
      job.action?.kind !== 'retitle'
    ) {
      // A fact about the CHECK, so it goes only where check notifications are
      // still wanted (`check: none` delivers nothing; an action report does not
      // ask, and is delivered under `action.report` regardless).
      const checkTarget = await deps.delivery.liveCheckTarget(job.id);
      if (checkTarget) {
        await deps.delivery.deliver(
          checkTarget,
          `recovered after ${state.consecutive_failures} consecutive failures`,
        );
        delivered++;
      }
    }
    if (result.changed) nextSummaryPending = change.summaryPending;
    // A change that reached the owner shows the model works: the failure count of
    // an earlier outage ends here, so the next outage notices its first failure.
    if (result.changed && !change.summaryPending) summaryDelivered = true;
  } catch (err) {
    // The check itself succeeded, so the run stays `ok` and the job does not
    // back off: only the notice failed. It is named in the row below, and the
    // new observation is deliberately not saved (see the patch), so the next
    // run still sees the change and delivers what this one could not.
    deliveryError = `could not deliver the notice (${errorMessage(err)})`;
  }
  const notes = [holdError, deliveryError].filter((note): note is string => note !== undefined);
  const row: RunRow = {
    at: now.getTime(),
    late: wasLate,
    outcome: 'ok',
    changed: result.changed,
    summary: notes.length > 0 ? `${result.summary}; ${notes.join('; ')}` : result.summary,
    delivered,
    ...(notes.length > 0 ? { error: notes.join('; ') } : {}),
  };
  await deps.store.appendRun(job.id, row);
  deps.store.patchState(job.id, {
    last_run_at: now.getTime(),
    last_ok_at: now.getTime(),
    // A change whose notice never left keeps the old observation, so the next
    // run compares against what was last delivered and reports it again.
    ...(deliveryError === undefined ? { last_observation: result.observation } : {}),
    consecutive_failures: 0,
    next_due_at: nextDue(fresh.job.schedule, now).getTime(),
    summary_pending: nextSummaryPending,
    ...(summaryDelivered ? { summary_failures: 0, summary_retry_at: null } : {}),
  });
}

/** A run that threw: its audit row, then the shared backoff. Both are best effort —
 *  the run already failed, and losing either is a log line, not a second failure. */
async function recordFailedRun(
  jobFile: JobFile,
  wasLate: boolean,
  now: Date,
  message: string,
  deps: ScheduledJobRunDeps,
): Promise<void> {
  const { job } = jobFile;
  await deps.store
    .appendRun(job.id, {
      at: now.getTime(),
      late: wasLate,
      outcome: 'failed',
      changed: false,
      summary: 'run failed',
      error: message,
      delivered: 0,
    })
    .catch((logError: unknown) => {
      // The run already failed; this was its audit row, and it is lost.
      getLogger().warn(
        `[jobs] failed-run row for ${job.id} could not be written: ${describeError(logError)}`,
      );
    });
  await deps.applyBackoff(jobFile, message).catch((backoffError: unknown) => {
    // The run already failed; without the backoff the next attempt is due
    // immediately, so a persistently failing check retries at full rate.
    getLogger().warn(
      `[jobs] backoff for ${job.id} could not be written: ${describeError(backoffError)}`,
    );
  });
}

/**
 * An action whose runner is absent in this window (no host facade, no storage
 * folder, or a build too old to know the action): one failed run row naming
 * what is missing, then the shared backoff. Written once because `agent_task`
 * and `retitle` need exactly the same thing, and two copies would drift.
 */
export async function recordUnwiredActionRun(
  store: JobStore,
  delivery: JobDelivery,
  now: () => Date,
  jobFile: JobFile,
  wasLate: boolean,
  error: string,
): Promise<void> {
  await store.appendRun(jobFile.job.id, {
    at: now().getTime(),
    late: wasLate,
    outcome: 'failed',
    changed: true,
    summary: error,
    error,
    delivered: 0,
  });
  await applyJobBackoff(store, delivery, now, jobFile, error);
}

/** Apply backoff after a failure: double the interval up to 24 h (B.3). */
export async function applyJobBackoff(
  store: JobStore,
  delivery: JobDelivery,
  now: () => Date,
  jobFile: JobFile,
  message: string,
): Promise<void> {
  const { job, state } = jobFile;
  const count = state.consecutive_failures + 1;
  const at = now();
  const nextDueAt = nextDueWithBackoff(job.schedule, at, count);
  store.patchState(job.id, {
    last_run_at: at.getTime(),
    next_due_at: nextDueAt,
    consecutive_failures: count,
  });
  // Not yet backed off: that was just a normal reschedule.
  if (count < BACKOFF_THRESHOLD) return;
  // Report once, on the run that crosses the threshold. Later
  // failures keep extending the backoff silently; the recovery (a success
  // after backoff) is reported by the next successful run.
  // The definition in hand can predate the run that failed, so it is re-read:
  // a check-only job the owner switched to `none` (or paused, or deleted) owes
  // no `failing:` notice. A job with an action still reports, because the
  // failure may belong to the action, and action reports are never suppressed
  // by `check: none`.
  let reportTarget: Job | undefined;
  try {
    reportTarget = await delivery.liveCheckTarget(job.id);
  } catch {
    reportTarget = job; // the store could not answer: report on the definition in hand
  }
  if (!reportTarget && job.action) reportTarget = job;
  const delivered =
    count === BACKOFF_THRESHOLD && reportTarget
      ? await delivery.tryDeliver(reportTarget, `failing: ${message}`)
      : 0;
  await store.appendRun(job.id, {
    at: at.getTime(),
    late: false,
    outcome: 'skipped',
    changed: false,
    summary: `backed off after ${count} failures: ${message}`,
    delivered,
  });
}

/** D6: suspend again after a wake if a job asked to and nothing is busy. */
export async function sleepIfIdleIfRequested(
  busy: () => string | undefined,
  runningJobs: Set<string>,
  power: JobPowerControl,
  jobs: readonly JobFile[],
): Promise<void> {
  if (busy() !== undefined) return;
  // A running agent task is busy even when no turn streams (a tool may be
  // mid-download); `runningJobs` holds it for the whole detached run (AC11).
  if (runningJobs.size > 0) return;
  const anySleepIfIdle = jobs.some((jf) => jf.job.enabled && jf.job.after === 'sleep_if_idle');
  if (!anySleepIfIdle) return;
  const msSinceInput = await power.idleSinceResume();
  if (msSinceInput === null) return;
  // Anchor on the last input: untouched since the resume, the machine may sleep again.
  const input: SleepIfIdleInput = {
    msSinceResume: 0,
    msSinceInput,
    busy: busy(),
  };
  if (shouldSleepIfIdle(input)) {
    await power.suspend().catch((error: unknown) => {
      // The machine stays up until the next idle pass; the refusal is said.
      getLogger().warn(`[jobs] sleep_if_idle suspend failed: ${describeError(error)}`);
    });
  }
}
