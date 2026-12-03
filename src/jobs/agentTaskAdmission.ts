import type { JobStore } from './JobStore';
import type { IBackendPool } from '../backend/poolTypes';
import { nextDue } from './schedule';
import type { JobFile, Schedule } from './jobSchema';
import type { SharedModelSlots } from '../backend/strataStatus';
import type { ExternalTurnHold } from '../backend/SharedRuntimeRegistry';
import {
  pendingOccurrencePatch,
  persistRunCompletion,
  resolveOccurrence,
  RETIRE_PENDING,
} from './jobTiming';

export interface ModelJobAdmission {
  /** Called exactly once after every gate passes and before the job starts. */
  onAdmitted?: () => void;
  /** A consumed run_now request may run a disabled job. */
  allowDisabled?: boolean;
  runNow?: boolean;
}

/** Everything the slot check reads: the job's target, this window's live
 * streaming state, and the shared-server facts that only a fresh status call
 * can supply. One object because the gates share no order — a caller that
 * forgot which positional slot `slots` sat in admitted a job onto a busy box. */
export interface StartNowOptions {
  jobModel: string;
  ownConversationId: string | null;
  pool: IBackendPool;
  streamingConversationIds: readonly string[];
  /** Live shared-server slots; absent when the model has no shared server. */
  sharedSlots?: SharedModelSlots | undefined;
  /** Live managed-external turn holds — see `blockingExternalHolds`. */
  externalHolds?: readonly ExternalTurnHold[] | undefined;
  /** Streaming remains true during ask_user, but that wait has no model demand.
   *  Defaults to `streamingConversationIds`. */
  modelDemandConversationIds?: readonly string[] | undefined;
  /** Do not infer a shared server's spare slots from config if its status is unknown. */
  requireVerifiedSharedSlots?: boolean;
}

/**
 * Decide whether a slot is free for the job to start now (step 1). The job does
 * not wait for full idle: it starts when its model is usable, enough parallel
 * slots are free, and its own conversation is not streaming.
 */
export function canStartNow(options: StartNowOptions): { start: boolean; reason: string } {
  const {
    jobModel,
    ownConversationId,
    pool,
    streamingConversationIds,
    sharedSlots,
    externalHolds,
    requireVerifiedSharedSlots,
  } = options;
  const modelDemandConversationIds = options.modelDemandConversationIds ?? streamingConversationIds;
  const streaming = sharedSlots
    ? Math.max(sharedSlots.inFlight, modelDemandConversationIds.length)
    : modelDemandConversationIds.length;
  const others = pool.loadedModelsExcept(jobModel);

  // Hard wait: its own chat is busy (two turns in one conversation interleave).
  if (ownConversationId !== null && streamingConversationIds.includes(ownConversationId)) {
    return { start: false, reason: 'its own conversation is streaming' };
  }
  // Do not unload another model during a chat turn or load a job model beside it.
  if (others.length > 0 && modelDemandConversationIds.length > 0) {
    return { start: false, reason: `another model (${others.join(', ')}) is in use` };
  }
  // Hard wait: a chat is holding a managed server this job would have to
  // unload, and a hold belonging to ANOTHER window is not in
  // `streamingConversationIds` — that list is only this window's chats. Without
  // shared slots step 3 unloads everything this window can see, so a live hold
  // means the turn waiting on that server would be cut off (BL-025).
  const held = externalHolds ? blockingExternalHolds(externalHolds, jobModel) : [];
  if (!sharedSlots && others.length > 0 && held.length > 0) {
    return {
      start: false,
      reason: holdWaitReason(held[0]!),
    };
  }
  const baseModel = jobModel.split('@')[0];
  const sameModelHeld = externalHolds?.some((hold) => hold.model === baseModel) ?? false;
  if (
    requireVerifiedSharedSlots &&
    !sharedSlots &&
    (modelDemandConversationIds.length > 0 || sameModelHeld)
  ) {
    return {
      start: false,
      reason: `cannot verify shared serving capacity for "${baseModel}" while a turn is active`,
    };
  }
  // Nothing else streams: step 3 unloads every other model before the turn.
  const capacity = sharedSlots?.capacity ?? pool.parallelCapacity(jobModel);
  if (streaming >= capacity) {
    return { start: false, reason: `all ${capacity} parallel slot(s) are streaming` };
  }
  return { start: true, reason: '' };
}

/** Preserve every live managed-external turn hold except one on this job's target model.
 * Do not filter by process or streaming state; holds precede streaming and span windows.
 * Compare base model names and defer conservatively when an alias resolves elsewhere.
 */
export function blockingExternalHolds(
  holds: readonly ExternalTurnHold[],
  jobModel: string,
): ExternalTurnHold[] {
  const base = jobModel.split('@')[0];
  return holds.filter((hold) => hold.model !== base);
}

/** The deferral reason, naming the server and the chat that is holding it. */
export function holdWaitReason(hold: ExternalTurnHold): string {
  return `"${hold.model}" is held for a turn by chat '${hold.title}'`;
}

/**
 * How long the user's own chats must have been quiet before a job may start.
 * `canStartNow` only sees a turn while it streams; between two turns of a long
 * session the box looks idle, and a job that starts there holds the model (or
 * swaps it) under the user's next message.
 */
export const USER_QUIET_MS = 10 * 60_000;

/**
 * The reason to wait when a conversation that is not a job's own was updated
 * within `USER_QUIET_MS`, or undefined when the user has been quiet long enough.
 */
export function userQuietGate(
  conversations: readonly { id: string; updatedAt: number }[],
  jobConversationIds: ReadonlySet<string>,
  now: number,
): string | undefined {
  let last = 0;
  for (const c of conversations) {
    if (!jobConversationIds.has(c.id) && c.updatedAt > last) last = c.updatedAt;
  }
  const ago = now - last;
  if (ago >= USER_QUIET_MS) return undefined;
  return `the user was active ${Math.floor(ago / 60_000)} min ago`;
}

/** The nominal period between ticks (ms) — the `task_pending` TTL bound. */
export function schedulePeriodMs(schedule: Schedule, now: number): number {
  switch (schedule.kind) {
    case 'interval':
      return schedule.minutes * 60_000;
    case 'daily':
    case 'weekly':
      return Math.max(60_000, nextDue(schedule, new Date(now)).getTime() - now);
  }
}

/** The state patch that clears the `task_pending` bookkeeping fields. */
export const CLEAR_PENDING = RETIRE_PENDING;

/**
 * The busy branch of the runner's `run()`: when the slot is not free, either
 * drop a pending task older than one schedule period (the `task_pending` TTL)
 * or defer it, recording the observation for the next tick. Always ends the
 * run (the caller returns after this).
 */
export async function deferBusyTask(
  store: JobStore,
  jobFile: JobFile,
  startedAt: number,
  wasLate: boolean,
  reason: string,
  runNow = false,
): Promise<void> {
  const { job, state } = jobFile;
  const occurrence = resolveOccurrence(state, runNow);
  // Drop a pending task older than one schedule period (the task_pending TTL).
  if (state.task_pending && state.task_pending_since !== null) {
    const period = schedulePeriodMs(job.schedule, startedAt);
    if (startedAt - state.task_pending_since >= period) {
      // Advance to the next scheduled time, or the very next tick re-checks,
      // pends again and the TTL never takes effect.
      await persistRunCompletion(
        store,
        job.id,
        {
          ...occurrence,
          admission_attempt_at: startedAt,
          completed_at: startedAt,
          deferral_reason: reason,
          at: startedAt,
          late: wasLate,
          outcome: 'skipped',
          changed: false,
          summary: `skipped: busy (pending ${Math.round((startedAt - state.task_pending_since) / 60000)} min; ${reason})`,
          delivered: 0,
        },
        { next_due_at: nextDue(job.schedule, new Date(startedAt)).getTime() },
      );
      return;
    }
  }
  store.patchState(job.id, {
    ...pendingOccurrencePatch(occurrence),
    task_pending: true,
    task_pending_reason: reason,
    task_pending_since: state.task_pending ? state.task_pending_since : startedAt,
    // The observation handed over by this tick: the fresh check's, or on a
    // retry the one saved here when the task was first deferred.
    task_pending_observation: state.last_observation,
  });
}
