import { randomUUID } from 'crypto';
import type { JobStore } from './JobStore';
import type { JobFile, JobState, OccurrenceTiming, RunRow } from './jobSchema';
import type { TaskRunMarker } from './jobStatePatch';
import { nextDue } from './schedule';
import { nextDueWithBackoff } from './backoff';

export function completionState(
  jobFile: JobFile,
  fresh: JobFile,
  failed: boolean,
  skipped: boolean,
  now: number,
): NonNullable<TaskRunMarker['finished_state']> {
  const consecutive = failed ? fresh.state.consecutive_failures + 1 : 0;
  return {
    last_run_at: now,
    ...(failed || skipped
      ? {}
      : { last_ok_at: now, last_observation: jobFile.state.last_observation }),
    next_due_at: failed
      ? nextDueWithBackoff(jobFile.job.schedule, new Date(now), consecutive)
      : nextDue(jobFile.job.schedule, new Date(now)).getTime(),
    consecutive_failures: consecutive,
  };
}

export function resolveOccurrence(state: JobState, runNow = false): OccurrenceTiming {
  const due = state.task_run_id
    ? state.task_scheduled_due_at
    : runNow && !state.task_pending
      ? null
      : state.next_due_at;
  const reason = state.task_pending_reason;
  return {
    run_id: state.task_run_id ?? randomUUID(),
    ...(due === null ? {} : { scheduled_due_at: due }),
    ...(reason && reason !== 'waiting for model admission' ? { deferral_reason: reason } : {}),
  };
}

export function pendingOccurrencePatch(timing: OccurrenceTiming): Partial<JobState> {
  return {
    task_run_id: timing.run_id ?? null,
    task_scheduled_due_at: timing.scheduled_due_at ?? null,
  };
}

export function admittedTiming(
  timing: OccurrenceTiming,
  attempt: number,
  admitted: number,
): OccurrenceTiming {
  return {
    ...timing,
    admission_attempt_at: attempt,
    admitted_at: admitted,
    ...(timing.scheduled_due_at === undefined
      ? {}
      : { overdue_ms: Math.max(0, admitted - timing.scheduled_due_at) }),
  };
}

export const RETIRE_PENDING = {
  task_pending: false,
  task_pending_reason: null,
  task_pending_since: null,
  task_pending_observation: null,
  task_run_id: null,
  task_scheduled_due_at: null,
} as const;

export function persistSkippedOccurrence(
  store: JobStore,
  jobFile: JobFile,
  row: RunRow,
  timing: OccurrenceTiming,
  completedAt: number,
): Promise<void> {
  return persistRunCompletion(
    store,
    jobFile.job.id,
    { ...row, ...timing, completed_at: completedAt },
    {
      next_due_at: nextDue(jobFile.job.schedule, new Date(row.at)).getTime(),
    },
  );
}

/** A finished marker owns cleanup until its exact row is durably appended. */
export async function persistRunCompletion(
  store: JobStore,
  id: string,
  row: RunRow,
  cleanup: NonNullable<TaskRunMarker['finished_state']>,
  marker?: TaskRunMarker,
): Promise<void> {
  const snapshot: TaskRunMarker = {
    ...marker,
    started_at: marker?.started_at ?? row.at,
    conversation_id: marker?.conversation_id ?? null,
    heartbeat_at: row.completed_at ?? row.at,
    finished_row: row,
    finished_state: cleanup,
    ...(row.run_id ? { run_id: row.run_id } : {}),
  };
  if (marker) {
    if (!store.patchTaskRun(id, snapshot, marker.started_at))
      throw new Error('Scheduled run lost its durable marker before completion was recorded.');
  } else store.patchState(id, { task_run: snapshot });
  await store.appendRunOnce(id, row);
  const patch: Partial<JobState> = { ...RETIRE_PENDING };
  Object.assign(
    patch,
    Object.fromEntries(Object.entries(cleanup).filter(([, value]) => value !== undefined)),
  );
  store.finishTaskRun(id, snapshot.started_at, patch);
}
