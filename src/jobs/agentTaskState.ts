import * as fs from 'fs';
import * as path from 'path';
import type { JobStore } from './JobStore';
import { writeOutboxItem } from './JobOutbox';
import { describeError } from '../util/describeError';
import { writeFileAtomic } from '../util/atomicWrite';
import { getLogger } from '../util/logger';
import { OccurrenceTimingSchema, type JobFile, type JobState, type RunRow } from './jobSchema';
import { randomUUID } from 'crypto';
import { persistRunCompletion } from './jobTiming';
import { nextDueWithBackoff } from './backoff';
import { logDetachedRejection } from '../util/detachedPromise';
import { errorCode } from '../util/errorCode';

/**
 * The durable state an agent-task run leaves behind: the config.yaml backup
 * and the `task_run` marker. Kept apart from the runner so the snapshot, the
 * phase-4 rollback and crash recovery all name one backup path.
 */

/** Where a run's config.yaml snapshot lives: `state/<id>.config.bak`. */
export function configBackupPath(store: JobStore, jobId: string): string {
  return backupInStateDir(path.join(store.root, 'state'), jobId);
}

function backupInStateDir(stateDir: string, jobId: string): string {
  return path.join(stateDir, `${jobId}.config.bak`);
}

/** Remove the agent-task config snapshot when its owning job is deleted. */
export async function removeConfigBackup(stateDir: string, jobId: string): Promise<void> {
  await fs.promises
    .unlink(backupInStateDir(stateDir, jobId))
    .catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
}

/**
 * Step 4: snapshot config.yaml's bytes to `state/<id>.config.bak` (the rollback
 * source for step 7). A missing config is not fatal; rollback simply has
 * nothing to restore. Any other failure throws: the task must not go on to
 * change config with no backup to roll back to.
 */
export async function snapshotConfig(
  store: JobStore,
  configPath: string | undefined,
  jobId: string,
): Promise<string | undefined> {
  if (!configPath) return undefined;
  const backupPath = configBackupPath(store, jobId);
  let bytes: Buffer;
  try {
    bytes = await fs.promises.readFile(configPath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw new Error(`Could not read config.yaml to back it up: ${describeError(error)}`);
  }
  try {
    await fs.promises.mkdir(path.dirname(backupPath), { recursive: true });
    await writeFileAtomic(backupPath, bytes);
  } catch (error) {
    throw new Error(`Could not back up config.yaml: ${describeError(error)}`);
  }
  return backupPath;
}

/** How often a running agent task refreshes `task_run.heartbeat_at`. */
const TASK_RUN_HEARTBEAT_MS = 30_000;
/** A `task_run` not refreshed for this long belongs to a window that died. */
const TASK_RUN_STALE_MS = 120_000;

/** Refresh `task_run` while it still names this run; leave absent or newer markers untouched.
 * Clear once more on successful stop to cover an in-flight beat; failed finish leaves recovery's marker.
 */
export function startTaskRunHeartbeat(
  store: JobStore,
  jobId: string,
  startedAt: number,
  conversationId: () => string | null,
  now: () => number,
): (finished?: boolean) => Promise<void> {
  let stopped = false;
  let inFlightBeat: Promise<void> | undefined;
  /** True while the marker on disk still belongs to this run. */
  const stillOurs = async (): Promise<boolean> => {
    const fresh = await store.load(jobId);
    return fresh?.state.task_run?.started_at === startedAt;
  };
  const beat = async (): Promise<void> => {
    try {
      if (!(await stillOurs())) return;
      // The read above is an await: the run can finish while it is in flight.
      if (stopped) return;
      store.patchTaskRun(
        jobId,
        { conversation_id: conversationId(), heartbeat_at: now() },
        startedAt,
      );
    } catch (err) {
      // The heartbeat write is what is lost: the marker ages, and a reader can
      // believe a live run has stopped before the next beat retries.
      getLogger().warn(`[AgentTask] heartbeat write failed: ${describeError(err)}`);
    }
  };
  const timer = setInterval(() => {
    const running = beat();
    inFlightBeat = running;
    logDetachedRejection(
      running.finally(() => {
        if (inFlightBeat === running) inFlightBeat = undefined;
      }),
      'jobs: beat the task-run heartbeat',
    );
  }, TASK_RUN_HEARTBEAT_MS);
  return async (finished = true): Promise<void> => {
    stopped = true;
    clearInterval(timer);
    if (inFlightBeat) await inFlightBeat;
    if (!finished) return;
    try {
      const ours = await stillOurs();
      if (ours) store.patchState(jobId, { task_run: null });
    } catch (error: unknown) {
      // The marker clear is lost: the marker ages out on its own and a reader
      // treats it as stale, so the job still runs — but the failure is said.
      getLogger().warn(`[AgentTask] final task_run clear failed: ${describeError(error)}`);
    }
  };
}

/** Whether a `task_run` marker is still being refreshed by a live window. */
function taskRunIsLive(state: JobState, now: number): boolean {
  const run = state.task_run;
  if (!run) return false;
  return now - (run.heartbeat_at ?? run.started_at) < TASK_RUN_STALE_MS;
}

/** Recover stale `task_run` markers with an outbox notice and failed run row; do not retry automatically.
 * Re-read each job and leave owned or heartbeating markers untouched to prevent duplicate runs.
 * A job whose file cannot be read is skipped, never fatal to the others.
 * Return cleared ids; `jobs` reuses the tick's initial file list.
 */
export async function recoverInterruptedRuns(
  store: JobStore,
  outboxDir: string,
  now: () => number,
  options: { jobs?: JobFile[]; isOwn?: (jobId: string) => boolean } = {},
): Promise<Set<string>> {
  const jobs = options.jobs ?? (await store.loadAll());
  const cleared = new Set<string>();
  for (const { job, state } of jobs) {
    if (!state.task_run) continue;
    if (options.isOwn?.(job.id) || taskRunIsLive(state, now())) continue;
    // Everything below is one job's recovery, and one unreadable job file must
    // not stop the rest of the tick: `store.load` throws on any read error that
    // is not ENOENT. The marker stays where it is — leaving the job out of
    // `cleared` is the conservative choice, and the next tick tries again.
    try {
      // The snapshot above was taken at the start of the tick. Re-read the job
      // before acting on it: the run may have finished and cleared its marker
      // while this loop read the other jobs, and a marker that started beating
      // again in the meantime belongs to a window that is alive right now.
      const fresh = await store.load(job.id);
      const run = fresh?.state.task_run;
      if (!fresh || !run) continue;
      if (taskRunIsLive(fresh.state, now())) continue;
      if (run.finished_row) {
        if (await recoverFinishedRow(store, job, run, run.finished_row)) cleared.add(job.id);
        continue;
      }
      if (await recoverInterrupted(store, outboxDir, now, job, fresh, run)) cleared.add(job.id);
    } catch (error) {
      getLogger().warn(
        `[AgentTask] could not recover the interrupted run of "${job.name}": ${describeError(error)}`,
      );
    }
  }
  return cleared;
}

/** A run whose notice was written but whose row never reached the log: finish the
 *  write, so the owner's history still holds the run they were told about. */
async function recoverFinishedRow(
  store: JobStore,
  job: JobFile['job'],
  run: NonNullable<JobState['task_run']>,
  finishedRow: RunRow,
): Promise<boolean> {
  try {
    const row: RunRow = {
      ...finishedRow,
      run_id: finishedRow.run_id ?? run.run_id ?? randomUUID(),
    };
    await persistRunCompletion(store, job.id, row, run.finished_state ?? {}, run);
    return true;
  } catch (error) {
    getLogger().warn(
      `[AgentTask] finished run recovery for "${job.name}" failed: ${describeError(error)}`,
    );
    return false;
  }
}

/** A run whose window stopped beating: one outbox notice and one failed run row, so
 *  the owner learns of it and the job backs off. Never retries it automatically. */
async function recoverInterrupted(
  store: JobStore,
  outboxDir: string,
  now: () => number,
  job: JobFile['job'],
  fresh: JobFile,
  run: NonNullable<JobState['task_run']>,
): Promise<boolean> {
  const started = new Date(run.started_at);
  const hhmm = `${String(started.getHours()).padStart(2, '0')}:${String(started.getMinutes()).padStart(2, '0')}`;
  // What Forge actually knows is that the beat stopped. Whether the window
  // restarted, exited or merely stopped responding is not something a stale
  // marker can tell, and the sentence this used to say asserted the one case
  // that is least likely - a run whose window died mid-report leaves no
  // `session_start` behind, so "Forge restarted" is a guess the owner cannot
  // check against a log that says nothing of the kind.
  const silentMin = Math.max(
    1,
    Math.round((now() - (run.heartbeat_at ?? run.started_at)) / 60_000),
  );
  const sentence =
    `interrupted — no heartbeat for ${silentMin} min; the run's window stopped ` +
    `responding or exited (started ${hhmm})`;
  const backupPath = configBackupPath(store, job.id);
  const delivered = await writeOutboxItem(
    outboxDir,
    job.id,
    job.name,
    `${sentence}; config.yaml backup kept at ${backupPath}`,
    now(),
  ).then(
    () => 1,
    (error: unknown) => {
      getLogger().warn(
        `[AgentTask] interrupted-run notice for "${job.name}" not delivered: ${describeError(error)}`,
      );
      return 0;
    },
  );
  const row: RunRow = {
    ...OccurrenceTimingSchema.parse(run),
    run_id: run.run_id ?? randomUUID(),
    completed_at: now(),
    at: run.run_id ? run.started_at : now(),
    late: false,
    outcome: 'failed',
    changed: false,
    summary: sentence,
    error: sentence,
    delivered,
  };
  try {
    await persistRunCompletion(
      store,
      job.id,
      row,
      {
        last_run_at: now(),
        consecutive_failures: fresh.state.consecutive_failures + 1,
        next_due_at: nextDueWithBackoff(
          job.schedule,
          new Date(now()),
          fresh.state.consecutive_failures + 1,
        ),
      },
      run,
    );
    return true;
  } catch (error) {
    getLogger().warn(
      `[AgentTask] interrupted run recovery for "${job.name}" failed: ${describeError(error)}`,
    );
    return false;
  }
}
