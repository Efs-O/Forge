import * as fs from 'fs';
import type { JobStore } from './JobStore';
import { startTaskRunHeartbeat, snapshotConfig } from './agentTaskState';
import { acquireWakeHold, type PowerControl } from '../system/PowerControl';
import type {
  HostActivity,
  HostConversations,
  HostModels,
  HostSending,
} from '../sidebar/hostFacadeRoles';
import type { IBackendPool } from '../backend/poolTypes';
import { unattendedConversations } from '../chat/unattendedConversations';
import { JobDelivery } from './JobDelivery';
import { getLogger } from '../util/logger';
import { describeError, errorMessage } from '../util/describeError';
import { resolveJobConversation } from './jobDiscuss';
import { restartAfterTurn } from './agentTaskRestart';
import type { Action, JobFile, RunRow, OccurrenceTiming } from './jobSchema';
import {
  admittedTiming,
  completionState,
  persistRunCompletion,
  persistSkippedOccurrence,
  resolveOccurrence,
} from './jobTiming';
import type { ModelConfig, GpuGateConfig } from '../config/types';
import type { GpuInfo } from '../system/systemProbes';
import { gpuGateReason } from './gpuIdleGate';
import type { SharedModelSlots } from '../backend/strataStatus';
import { supportsSharedModelSlots } from '../backend/strataStatus';
import type { ExternalTurnHold } from '../backend/SharedRuntimeRegistry';
import { buildAgentTaskPrompt } from './agentTaskPrompt';
import {
  blockingExternalHolds,
  canStartNow,
  CLEAR_PENDING,
  deferBusyTask,
  holdWaitReason,
  type ModelJobAdmission,
  USER_QUIET_MS,
  userQuietGate,
} from './agentTaskAdmission';
import { sendWithCap, sleepWithAbort } from './agentTaskCap';
import { outcomeOf, reportMessage, type AgentTaskOutcome } from './agentTaskReport';
import { applySendRefusals, takeSendRefusals } from './agentTaskSendRefusals';
import { errorCode } from '../util/errorCode';
export { parseResult } from './agentTaskPrompt';
export { canStartNow, schedulePeriodMs } from './agentTaskAdmission';
export type { AgentTaskOutcome } from './agentTaskReport';

/** The `agent_task` action, narrowed from the discriminated union. */
export type AgentTaskAction = Extract<Action, { kind: 'agent_task' }>;

/**
 * The agent-task runner (phase 3): runs an agent turn in the job's own
 * conversation, unattended, and reports the outcome through the outbox.
 * Started from `JobScheduler.runJob` and not awaited by the tick (AC11); the
 * runner writes its own run row and disposes its marker and hold in `finally`.
 * Durable run state (the config backup, crash recovery) is `agentTaskState.ts`.
 */

export interface AgentTaskDeps {
  store: JobStore;
  power: PowerControl;
  host: () => (HostConversations & HostSending & HostModels & HostActivity) | undefined;
  pool: () => IBackendPool | undefined;
  /** The model when the action names none (`jobDefaultModel`: jobs.default_model, else active_model). */
  defaultModel: () => string | undefined;
  /** Recomputed at job start; failures include a stale-window notice when this window's rules may differ from the installed build. */
  staleWindow?: () => string | undefined;
  /** A skipped row when this model is a CLI agent jobs may not use (cliAgentGate). */
  cliAgentSkip?: (model: string, at: number, late: boolean) => RunRow | undefined;
  outboxDir: string;
  notifyLocal: (text: string) => void;
  busy: () => string | undefined;
  now: () => number;
  /** The config.yaml path to snapshot before the turn (rollback for step 7). */
  configPath?: string;
  /** Injectable abortable timer for the `max_minutes` cap. Defaults to setTimeout. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Live managed-external turn holds, read from the same machine-wide record
   *  the pool consults before it frees a managed server. A job's pre-run unload
   *  may not cut off a chat another window is holding for a turn (BL-025), so
   *  the runner asks before it admits the job and again before it unloads.
   *  Required: an unwired answer would quietly restore the old behaviour. */
  externalTurnHolds: () => readonly ExternalTurnHold[];
  /** Model and optional probe config used only for local-GPU admission. */
  gpuGate?: {
    config: () => GpuGateConfig | undefined;
    model: (name: string) => ModelConfig | undefined;
    loadedModels: () => readonly ModelConfig[];
    signal?: () => AbortSignal;
    probe?: (signal?: AbortSignal) => Promise<GpuInfo[]>;
    wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  };
}

/** One agent-task run in flight: the handles it acts through, the timing the
 *  run row is written from, and the marker, power hold and config backup it
 *  opens and must release on every exit path. */
interface RunningTask {
  jobFile: JobFile;
  action: AgentTaskAction;
  host: HostConversations & HostSending & HostModels & HostActivity;
  pool: IBackendPool;
  jobModel: string;
  startedAt: number;
  wasLate: boolean;
  staleWindow?: string | undefined;
  timing: OccurrenceTiming;
  sharedSlots?: SharedModelSlots | undefined;
  conversationId: string | null;
  marker?: { dispose(): void } | undefined;
  hold?: { dispose(): void } | undefined;
  backupPath?: string | undefined;
}

export class AgentTaskRunner {
  private readonly deps: AgentTaskDeps;
  private readonly delivery: JobDelivery;
  /** Models a job loaded (not resident at its start); released when jobs finish. */
  private readonly loadedByJobs = new Set<string>();

  constructor(deps: AgentTaskDeps) {
    this.deps = deps;
    this.delivery = new JobDelivery({
      store: deps.store,
      outboxDir: deps.outboxDir,
      notifyLocal: deps.notifyLocal,
      busy: deps.busy,
      summarize: undefined,
      now: deps.now,
    });
  }

  /** Run one agent task (steps 1-6, 8, 9), recording every failure. */
  async run(jobFile: JobFile, wasLate: boolean, admission: ModelJobAdmission = {}): Promise<void> {
    const { job, state } = jobFile;
    const action = job.action;
    if (action?.kind !== 'agent_task') return;

    const startedAt = this.deps.now();
    const timing: OccurrenceTiming = {
      ...resolveOccurrence(state, admission.runNow),
      admission_attempt_at: startedAt,
    };
    // Asked once, at the start: a window that has not been reloaded since an
    // upgrade validates this config with last night's rules.
    const staleWindow = this.deps.staleWindow?.();
    const pool = this.deps.pool();
    const host = this.deps.host();
    if (!pool || !host) {
      await this.failBeforeTurn(
        jobFile,
        action,
        startedAt,
        wasLate,
        timing,
        staleWindow,
        'runner is not wired (no host facade or backend pool)',
      );
      return;
    }

    // The jobs model is resolved here, at the start, because this is the one
    // place that asks the question. A `jobs.default_model` naming a deleted
    // model therefore fails the run with the message `jobDefaultModel` gives —
    // naming the field to edit — instead of dying mid-turn with the backend's
    // generic "unknown model", which read as a broken job.
    let jobModel: string;
    try {
      jobModel = action.model ?? this.deps.defaultModel() ?? '';
    } catch (err) {
      await this.failBeforeTurn(
        jobFile,
        action,
        startedAt,
        wasLate,
        timing,
        staleWindow,
        err instanceof Error ? err.message : String(err),
      );
      return;
    }
    const task: RunningTask = {
      jobFile,
      action,
      host,
      pool,
      jobModel,
      startedAt,
      wasLate,
      staleWindow,
      timing,
      conversationId: null,
    };
    if (await this.deferForCliAgent(task)) return;
    if (!(await this.admitCapacity(task, admission))) return;
    admission.onAdmitted?.();

    const stopHeartbeat = startTaskRunHeartbeat(
      this.deps.store,
      job.id,
      startedAt,
      () => task.conversationId,
      this.deps.now,
    );
    let outcome: AgentTaskOutcome = {
      kind: 'failed',
      sentence: 'unknown error',
      restart: false,
      finalText: '',
    };
    try {
      outcome = await this.runTurn(task);
    } catch (err) {
      outcome = {
        kind: 'failed',
        sentence: errorMessage(err),
        restart: false,
        finalText: '',
      };
    } finally {
      await this.reportAndRelease(task, outcome, stopHeartbeat);
    }
  }

  /** A run that never opened a conversation: the same failed-outcome report,
   *  with no conversation and no config backup to clean up. */
  private async failBeforeTurn(
    jobFile: JobFile,
    action: AgentTaskAction,
    startedAt: number,
    wasLate: boolean,
    timing: OccurrenceTiming,
    staleWindow: string | undefined,
    sentence: string,
  ): Promise<void> {
    await this.finish(jobFile, {
      action,
      wasLate,
      startedAt,
      outcome: { kind: 'failed', sentence, restart: false, finalText: '' },
      conversationId: null,
      backupPath: undefined,
      staleWindow,
      timing,
    });
  }

  /** A skipped row and a wait for the next scheduled time when this model is a
   *  CLI agent jobs may not use. */
  private async deferForCliAgent(task: RunningTask): Promise<boolean> {
    const blocked = this.deps.cliAgentSkip?.(task.jobModel, task.startedAt, task.wasLate);
    if (!blocked) return false;
    await persistSkippedOccurrence(
      this.deps.store,
      task.jobFile,
      blocked,
      task.timing,
      this.deps.now(),
    );
    return true;
  }

  /** Whether this job may start now: the GPU gate, the shared-slot and
   *  user-quiet checks, a hold that turns up while those awaits run, and the
   *  claim that marks `task_run` so no other window starts the same job. A
   *  blocked job is deferred to its next scheduled time and answers false. */
  private async admitCapacity(task: RunningTask, admission: ModelJobAdmission): Promise<boolean> {
    const status = task.host.status();
    const gpu = this.deps.gpuGate;
    const gpuModel = gpu?.model(task.jobModel);
    let sharedSlots: SharedModelSlots | undefined;
    const admissionReason = await gpuGateReason(
      {
        jobsRoot: this.deps.store.root,
        model: gpuModel,
        gpuGate: gpu?.config(),
        loadedModels: gpu?.loadedModels ?? (() => []),
        now: this.deps.now,
        ...(gpu?.signal ? { signal: gpu.signal() } : {}),
        ...(gpu?.probe ? { probe: gpu.probe } : {}),
        ...(gpu?.wait ? { wait: gpu.wait } : {}),
      },
      (slots) => {
        sharedSlots = slots;
        return this.capacitySlotReason(task, slots, gpuModel, status);
      },
    );
    if (admissionReason !== undefined) {
      await this.deferBusy(task, admission, admissionReason);
      return false;
    }
    // The holds are read again here instead of carried from admission:
    // `gpuGateReason` awaits a GPU probe and a Strata status fetch between the
    // two, and another window's chat can take a managed server in that time.
    // This is the last read before the unload — from here to `unloadModels()`
    // every step is synchronous, so this window cannot take a hold in between.
    const holdReason = this.lateHoldReason(task, sharedSlots);
    if (holdReason !== undefined) {
      await this.deferBusy(task, admission, holdReason);
      return false;
    }
    if (!(await this.claimTaskRun(task, admission))) return false;
    task.sharedSlots = sharedSlots;
    return true;
  }

  /** The shared-slot check, then the user-quiet gate: why this job may not
   *  start even though the GPU gate let it through. */
  private async capacitySlotReason(
    task: RunningTask,
    slots: SharedModelSlots | undefined,
    gpuModel: ModelConfig | undefined,
    status: ReturnType<HostActivity['status']>,
  ): Promise<string | undefined> {
    const slot = canStartNow({
      jobModel: task.jobModel,
      ownConversationId: task.jobFile.state.conversation_id,
      pool: task.pool,
      streamingConversationIds: status.streamingConversationIds,
      sharedSlots: slots,
      externalHolds: this.deps.externalTurnHolds(),
      modelDemandConversationIds: status.modelDemandConversationIds,
      requireVerifiedSharedSlots: supportsSharedModelSlots(gpuModel),
    });
    // Only a recent conversation can hold the job back; read which ones are
    // the jobs' own (they must not) only when there is one.
    const recent = status.conversations.filter((c) => task.startedAt - c.updatedAt < USER_QUIET_MS);
    const quiet =
      slots || recent.length === 0
        ? undefined
        : userQuietGate(
            recent,
            new Set(
              (await this.deps.store.loadAll()).flatMap((jf) => jf.state.conversation_id ?? []),
            ),
            task.startedAt,
          );
    return !slot.start ? slot.reason : quiet;
  }

  /** A hold that turns up late gets the same answer admission would have
   *  given: wait for the next scheduled time, rather than either cutting that
   *  chat's turn off or loading a second server beside servers nobody freed
   *  (BL-025). */
  private lateHoldReason(
    task: RunningTask,
    sharedSlots: SharedModelSlots | undefined,
  ): string | undefined {
    if (sharedSlots) return undefined;
    const heldNow = blockingExternalHolds(this.deps.externalTurnHolds(), task.jobModel);
    if (heldNow.length === 0) return undefined;
    if (task.pool.loadedModelsExcept(task.jobModel).length === 0) return undefined;
    if (task.host.status().streamingConversationIds.length > 0) return undefined;
    return holdWaitReason(heldNow[0]);
  }

  /** Wait for the next scheduled time instead of running now. */
  private async deferBusy(
    task: RunningTask,
    admission: ModelJobAdmission,
    reason: string,
  ): Promise<void> {
    await deferBusyTask(
      this.deps.store,
      task.jobFile,
      task.startedAt,
      task.wasLate,
      reason,
      admission.runNow,
    );
  }

  /** Re-read the job after the gate's awaits and mark `task_run`: a job deleted,
   *  disabled or claimed by another window in between never runs twice. */
  private async claimTaskRun(task: RunningTask, admission: ModelJobAdmission): Promise<boolean> {
    const latest = await this.deps.store.load(task.jobFile.job.id);
    if (
      !latest ||
      (!latest.job.enabled && !admission.allowDisabled) ||
      latest.state.task_run !== null
    ) {
      return false;
    }
    task.timing = admittedTiming(
      resolveOccurrence(latest.state, admission.runNow),
      task.startedAt,
      this.deps.now(),
    );
    this.deps.store.patchState(task.jobFile.job.id, {
      ...CLEAR_PENDING,
      task_run: {
        ...task.timing,
        started_at: task.startedAt,
        conversation_id: null,
        heartbeat_at: this.deps.now(),
      },
    });
    return true;
  }

  /** Steps 3-6: free the server this job needs, open its own chat, mark it
   *  unattended and hold the machine awake, then send the prompt with the
   *  optional `max_minutes` cap. */
  private async runTurn(task: RunningTask): Promise<AgentTaskOutcome> {
    const { job } = task.jobFile;
    // Step 3: unload every other idle model, then open this job's chat. The
    // job runs on one server; a model it had to load is released afterwards.
    // The gate above read the machine-wide holds immediately before this, so
    // no server a chat in any window is holding for a turn is stopped here
    // (BL-025).
    if (
      !task.sharedSlots &&
      task.pool.loadedModelsExcept(task.jobModel).length > 0 &&
      task.host.status().streamingConversationIds.length === 0
    ) {
      await task.host.unloadModels();
    }
    if (task.jobModel && !task.pool.isLoaded(task.jobModel)) this.loadedByJobs.add(task.jobModel);
    const resolved = await resolveJobConversation(task.host, this.deps.store, task.jobFile, false);
    task.conversationId = resolved.conversationId;
    this.deps.store.patchTaskRun(
      job.id,
      { conversation_id: task.conversationId, heartbeat_at: this.deps.now() },
      task.startedAt,
    );
    if (task.jobModel) await task.host.setConversationModel(task.conversationId, task.jobModel);

    // Step 4: mark unattended, hold awake, and snapshot config.yaml.
    task.marker = unattendedConversations.mark(task.conversationId, {
      jobId: job.id,
      jobName: job.name,
    });
    takeSendRefusals(task.conversationId); // a previous run's leftover must not fail this one
    // A host that cannot hold awake (anything but Windows) still runs the turn;
    // the reason goes into the run, as it does for a scheduled run.
    const wake = acquireWakeHold(this.deps.power, `agent task ${job.id}`);
    task.hold = wake.hold;
    task.backupPath = await snapshotConfig(this.deps.store, this.deps.configPath, job.id);

    // Steps 5+6: send the prompt with the optional max_minutes cap.
    const prompt = await buildAgentTaskPrompt(this.deps.store, task.jobFile, task.action);
    const capMs =
      task.action.max_minutes !== undefined ? task.action.max_minutes * 60_000 : undefined;
    const sleep = this.deps.sleep ?? sleepWithAbort;
    const { result, timedOut } = await sendWithCap(
      task.host,
      task.conversationId,
      prompt,
      capMs,
      sleep,
    );
    const outcome = outcomeOf(result, timedOut);
    if (wake.holdError) return { ...outcome, sentence: `${outcome.sentence}; ${wake.holdError}` };
    return outcome;
  }

  /** Steps 7 and 9: fold the restart into the outcome, release everything the
   *  turn opened, then write the run row and deliver the report. */
  private async reportAndRelease(
    task: RunningTask,
    outcome: AgentTaskOutcome,
    stopHeartbeat: (finished?: boolean) => Promise<void>,
  ): Promise<void> {
    // Step 7: restart after the turn (RESTART: yes AND RESULT: ok), before the
    // report, so the report reflects the restart outcome. It runs while the
    // marker and hold are still active, so the machine stays awake through the
    // restart. Never throws: a restart failure is folded into the outcome, and
    // a bug here must not break the cleanup below.
    let reported = outcome;
    try {
      reported = await restartAfterTurn(
        {
          host: task.host,
          pool: task.pool,
          configPath: this.deps.configPath,
          backupPath: task.backupPath,
          ...(this.deps.sleep !== undefined ? { sleep: this.deps.sleep } : {}),
        },
        task.jobModel,
        reported,
      );
    } catch (err) {
      // A bug in step 7 must not report the pre-restart "ok": the binary's
      // state after a thrown restart is unknown.
      reported = {
        kind: 'failed',
        sentence: `restart after the turn failed unexpectedly (${String(err)})`,
        restart: false,
        finalText: reported.finalText,
      };
    }
    if (task.conversationId) {
      reported = applySendRefusals(reported, takeSendRefusals(task.conversationId));
    }
    // Step 9: clean up on every exit path.
    task.marker?.dispose();
    task.hold?.dispose();
    // The beat stops last, and even when the two awaits below throw: it is the
    // only thing keeping another window's scheduler from calling this run
    // interrupted, and `finish()` releases the model and delivers the report
    // before it clears `task_run`. Stopping the beat ahead of them let the
    // marker age unrefreshed for exactly as long as they took, so a tick in
    // another window reported a finished run as "interrupted" and started it a
    // second time. A `finish()` that threw says so: the marker then stays, so
    // recovery reports the run instead of it vanishing with no row and no
    // notice.
    let finished = false;
    try {
      await this.releaseJobModel(task.jobModel, task.host, task.pool);
      await this.finish(task.jobFile, {
        action: task.action,
        wasLate: task.wasLate,
        startedAt: task.startedAt,
        outcome: reported,
        conversationId: task.conversationId,
        backupPath: task.backupPath,
        staleWindow: task.staleWindow,
        timing: task.timing,
      });
      finished = true;
    } finally {
      await stopHeartbeat(finished);
    }
  }

  /**
   * Release a model that a job loaded, once no conversation streams. A model
   * that was already resident when the job started is never released, and a job
   * still mid-turn keeps it loaded because its own conversation streams.
   */
  private async releaseJobModel(
    jobModel: string,
    host: HostActivity,
    pool: IBackendPool,
  ): Promise<void> {
    if (!this.loadedByJobs.has(jobModel)) return;
    // Ownership ends with this run, whether or not the release happens. A run
    // that found the model already resident never adds it, so an entry left
    // here would have that later run release a model it does not own — under
    // whatever chat is using it.
    this.loadedByJobs.delete(jobModel);
    if (host.status().streamingConversationIds.length > 0) return;
    if (!pool.isLoaded(jobModel)) return;
    try {
      await pool.release(jobModel);
    } catch (err) {
      // The job's result stands; a model left loaded is reported, not fatal.
      getLogger().warn(`[AgentTask] could not release ${jobModel} after the job: ${String(err)}`);
    }
  }

  /** Everything one finished run is reported from: the action that ran, the
   *  outcome it reached, and the bookkeeping the run row and the notice need. */
  private async finish(
    jobFile: JobFile,
    options: {
      action: AgentTaskAction;
      wasLate: boolean;
      startedAt: number;
      outcome: AgentTaskOutcome;
      conversationId: string | null;
      backupPath: string | undefined;
      staleWindow?: string | undefined;
      timing: OccurrenceTiming;
    },
  ): Promise<void> {
    const { action, wasLate, startedAt, conversationId, backupPath, staleWindow, timing } = options;
    let outcome = options.outcome;
    const { job } = jobFile;
    if (!(await this.deps.store.load(job.id))) return;
    const now = this.deps.now();
    const durationMs = now - startedAt;
    const failed = outcome.kind === 'failed' || outcome.kind === 'timeout';
    /**
     * A `skipped` outcome is neither a failure nor an action: the turn ran and
     * deliberately did nothing because something outside it was busy (Maya up
     * at the scheduled minute, a locked file). It is not counted against the
     * job and gets no backoff, but the observation it was handed is NOT saved
     * either: the change is still pending, so the next check reports it again
     * and the run is retried once whatever blocked it is gone.
     */
    const skipped = outcome.kind === 'skipped';
    // A stale window is the cause the user can act on, so it goes first: the
    // config error below is what last night's build said about a config the
    // installed build may well accept.
    if (failed && staleWindow) {
      outcome = { ...outcome, sentence: `${staleWindow} ${outcome.sentence}` };
    }
    const report = action.report;

    // Deliver: every failure immediately, every change (`ok`), and every skip
    // under either setting — only the owner can clear what blocked a skipped
    // run, so silence would mean the pending change is never tried again.
    // `no_change` only under `always`, else the run log alone.
    let delivered = 0;
    const shouldReport =
      failed ||
      outcome.kind === 'ok' ||
      skipped ||
      (outcome.kind === 'no_change' && report === 'always');
    if (shouldReport) {
      const message = reportMessage(outcome, startedAt, durationMs, conversationId);
      delivered = await this.delivery.tryDeliver(job, message);
    }

    // Backoff on failure; the runner already reported it.
    const fresh = (await this.deps.store.load(job.id)) ?? jobFile;
    const cleanup = completionState(jobFile, fresh, failed, skipped, now);

    const row: RunRow = {
      ...timing,
      completed_at: now,
      at: startedAt,
      late: wasLate,
      outcome: failed ? 'failed' : skipped ? 'skipped' : 'ok',
      changed: outcome.kind === 'ok',
      summary: outcome.sentence,
      ...(failed ? { error: outcome.sentence } : {}),
      delivered,
    };
    await persistRunCompletion(
      this.deps.store,
      job.id,
      row,
      cleanup,
      fresh.state.task_run ?? undefined,
    );
    if (backupPath && !failed)
      await fs.promises.unlink(backupPath).catch((error: unknown) => {
        // Already gone is the normal case (a previous pass took it); anything
        // else leaves the pre-turn snapshot on disk, which is worth one line.
        if (errorCode(error) !== 'ENOENT') {
          getLogger().warn(
            `[agentTask] could not remove config backup ${backupPath}: ${describeError(error)}`,
          );
        }
      });
  }
}
