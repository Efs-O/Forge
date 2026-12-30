import type { JobStore } from './JobStore';
import type { IBackendPool } from '../backend/poolTypes';
import { nextDue } from './schedule';
import type { JobFile, OccurrenceTiming, Schedule } from './jobSchema';
import type { SharedModelSlots } from '../backend/strataStatus';
import { supportsSharedModelSlots } from '../backend/strataStatus';
import { isManagedExternalModel } from '../backend/ExternalModelServers';
import { gpusOverlap } from '../backend/poolAcquisition';
import { usesLocalGpu } from '../backend/ModelHeuristics';
import type { ExternalTurnHold } from '../backend/SharedRuntimeRegistry';
import type { ModelConfig } from '../config/types';
import type { HostActivity } from '../sidebar/hostFacadeRoles';
import { gpuGateReason } from './gpuIdleGate';
import { modelDemandOnSameServer } from '../agentMesh/bus/laneCap';
// Type-only on purpose: `agentTask.ts` imports this module at runtime, so a
// plain import of `AgentTaskDeps` back would be a real cycle
// (`scripts/check-cycles.mjs` skips type-only imports).
import type { AgentTaskDeps } from './agentTask';
import {
  admittedTiming,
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
  pool: AdmissionPool;
  streamingConversationIds: readonly string[];
  /** Live shared-server slots; absent when the model has no shared server. */
  sharedSlots?: SharedModelSlots | undefined;
  /** Live managed-external turn holds — see `blockingExternalHolds`. */
  externalHolds?: readonly ExternalTurnHold[] | undefined;
  /** Streaming remains true during ask_user, but that wait has no model demand.
   *  Defaults to `streamingConversationIds`. */
  modelDemandConversationIds?: readonly string[] | undefined;
  /** Only the chats running on THIS job model's server count against its
   *  serving slots; absent means every model-demand chat counts. A job on the
   *  3060 model must not wait because two chats are running on the df2 engine
   *  (docs/plans/LANE_CAP_PLAN.md rev 2). The "another model is in use" wait
   *  is scoped by GPU instead: it only counts models this job would have to
   *  unload (`IBackendPool.loadedModelsExcept`). */
  sameServerModelDemandConversationIds?: readonly string[] | undefined;
  /** Do not infer a shared server's spare slots from config if its status is unknown. */
  requireVerifiedSharedSlots?: boolean;
  /** Set for a managed external job model (Strata): its first request refuses a
   *  turn hold on any server that shares its GPUs (`prepareExternalForRequest`),
   *  so admission defers on exactly those holds, loaded or not. */
  holdRule?: JobHoldRule | undefined;
}

/** Which turn holds would make a managed job model's first request refuse. */
interface JobHoldRule {
  conflicts: (holdModel: string) => boolean;
}

/** The two running-chat lists the slot check reads, from the one the caller
 *  supplies: every chat with model demand (the "another model is in use" wait,
 *  which is deliberately not scoped to a server), and the subset of those that
 *  run on the job model's own server (the serving-slot gate). A caller that
 *  cannot tell which server a chat is on supplies no scoped list, and gets the
 *  conservative answer: every chat counts. */
function demandLists(options: StartNowOptions): {
  modelDemand: readonly string[];
  sameServerDemand: readonly string[];
} {
  const modelDemand = options.modelDemandConversationIds ?? options.streamingConversationIds;
  return {
    modelDemand,
    sameServerDemand: options.sameServerModelDemandConversationIds ?? modelDemand,
  };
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
  const { modelDemand, sameServerDemand } = demandLists(options);
  const streaming = sharedSlots
    ? Math.max(sharedSlots.inFlight, sameServerDemand.length)
    : sameServerDemand.length;
  const others = pool.loadedModelsExcept(jobModel);

  // Hard wait: its own chat is busy (two turns in one conversation interleave).
  if (ownConversationId !== null && streamingConversationIds.includes(ownConversationId)) {
    return { start: false, reason: 'its own conversation is streaming' };
  }
  // Do not unload another model during a chat turn or load a job model beside it.
  // `others` holds only the models this job would have to free: a server on
  // other GPUs (the 3060 beside the 5060s) is not one, so its chats do not hold
  // the job back.
  if (others.length > 0 && modelDemand.length > 0) {
    return { start: false, reason: `another model (${others.join(', ')}) is in use` };
  }
  // Hard wait: a chat is holding a managed server this job would have to
  // unload, and a hold belonging to ANOTHER window is not in
  // `streamingConversationIds` — that list is only this window's chats. Without
  // shared slots step 3 unloads `others`, so a live hold means the turn waiting
  // on that server would be cut off (BL-025). A managed job model skips step 3,
  // but its first request refuses every hold on its GPUs, a sibling entry on its
  // own port included: those holds defer it, and a hold on other cards does not.
  const held = externalHolds
    ? blockingExternalHolds(externalHolds, jobModel, options.holdRule)
    : [];
  const holdBlocks = options.holdRule ? held.length > 0 : others.length > 0 && held.length > 0;
  if (!sharedSlots && holdBlocks) {
    return {
      start: false,
      reason: holdWaitReason(held[0]),
    };
  }
  const baseModel = jobModel.split('@')[0];
  const sameModelHeld = externalHolds?.some((hold) => hold.model === baseModel) ?? false;
  // Scoped like the slot count below: a chat on another model's server does not
  // make this job's serving capacity unverifiable, so it must not defer it.
  if (
    requireVerifiedSharedSlots &&
    !sharedSlots &&
    (sameServerDemand.length > 0 || sameModelHeld)
  ) {
    return {
      start: false,
      reason: `cannot verify shared serving capacity for "${baseModel}" while a turn is active`,
    };
  }
  // Nothing else streams: step 3 (or, for a managed job model, its first
  // request) frees the models in `others` before the turn.
  const capacity = sharedSlots?.capacity ?? pool.parallelCapacity(jobModel);
  if (streaming >= capacity) {
    return { start: false, reason: `all ${capacity} parallel slot(s) are streaming` };
  }
  return { start: true, reason: '' };
}

/** Preserve every live managed-external turn hold except one on this job's target model,
 * and, with a hold rule, except one on a server that shares none of its GPUs.
 * Do not filter by process or streaming state; holds precede streaming and span windows.
 * Compare base model names and defer conservatively when an alias resolves elsewhere.
 */
function blockingExternalHolds(
  holds: readonly ExternalTurnHold[],
  jobModel: string,
  rule?: JobHoldRule,
): ExternalTurnHold[] {
  const base = jobModel.split('@')[0];
  return holds.filter((hold) => hold.model !== base && (rule?.conflicts(hold.model) ?? true));
}

/** The hold rule for a managed external job model, from its engine's `gpus`; an
 *  engine that names none overlaps every card, as `gpusOverlap` reads it. */
export function jobHoldRule(
  jobModel: ModelConfig | undefined,
  resolve: ((name: string) => ModelConfig | undefined) | undefined,
): JobHoldRule | undefined {
  if (!jobModel || !isManagedExternalModel(jobModel)) return undefined;
  return { conflicts: (name) => gpusOverlap(jobModel.gpus, resolve?.(name)?.gpus) };
}

/** The deferral reason, naming the server and the chat that is holding it. */
function holdWaitReason(hold: ExternalTurnHold): string {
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
 * The reason names the most recent such chat and its model, when known.
 */
export function userQuietGate(
  conversations: readonly QuietChat[],
  jobConversationIds: ReadonlySet<string>,
  now: number,
): string | undefined {
  let latest: QuietChat | undefined;
  for (const c of conversations) {
    if (jobConversationIds.has(c.id)) continue;
    if (latest === undefined || c.updatedAt > latest.updatedAt) latest = c;
  }
  if (latest === undefined) return undefined;
  const ago = now - latest.updatedAt;
  if (ago >= USER_QUIET_MS) return undefined;
  const chat = latest.title ? ` in chat '${latest.title}'` : '';
  const model = latest.activeModel ? ` on "${latest.activeModel}"` : '';
  return `the user was active ${Math.floor(ago / 60_000)} min ago${chat}${model}`;
}

/** A chat as the quiet gate reads it: when it was last updated, and what it is. */
interface QuietChat {
  id: string;
  updatedAt: number;
  title?: string;
  activeModel?: string | null;
}

/**
 * Whether a chat's model can hold the job's GPUs. A chat that pins no model
 * takes the window's default; one whose model cannot be resolved, or a model
 * with no `gpus` line (every card), still counts, as `gpusOverlap` reads it.
 * Only a chat provably on other cards is left out of the quiet gate.
 */
export function chatSharesJobGpus(
  chat: { activeModel: string | null },
  jobModel: ModelConfig | undefined,
  gate: Pick<NonNullable<AgentTaskDeps['gpuGate']>, 'model' | 'activeModel'> | undefined,
): boolean {
  const name = chat.activeModel ?? gate?.activeModel?.();
  if (!name || !gate) return true;
  const model = gate.model(name);
  // A resolved model that uses no local GPU (a cloud provider) cannot touch the
  // job's VRAM. An unresolved name is not a cloud model, so it still counts.
  if (model && !usesLocalGpu(model)) return false;
  return gpusOverlap(jobModel?.gpus, model?.gpus);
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

/** The four runner dependencies the admission sequence reads: the store (its
 *  root for the GPU hold file, its reads for the claim, its patch for the
 *  marker and the deferral), the GPU gate, the live turn holds and the clock.
 *  Not exported as a bag: `AgentTaskDeps` in `agentTask.ts` owns the runner's
 *  wiring, and `DepsBagSize.test.ts` counts exported `*Deps` interfaces. */
type AdmissionDeps = Pick<AgentTaskDeps, 'store' | 'gpuGate' | 'externalTurnHolds' | 'now'>;

/** The two pool reads admission makes: the other models loaded, and how many
 *  parallel slots a model gets. Nothing else on `IBackendPool` is needed here. */
export type AdmissionPool = Pick<IBackendPool, 'loadedModelsExcept' | 'parallelCapacity'>;

/** The part of the run the gates read: the job, the model it wants, when the
 *  run began and whether it was late, the pool for the slot check, and the host
 *  facade — only `status()` is used. The runner's own `RunningTask` carries the
 *  turn handles, the marker, the power hold and the config backup; admission
 *  must not see what it does not need, and does not mutate any of it. */
export interface AdmissionTask {
  jobFile: JobFile;
  jobModel: string;
  startedAt: number;
  wasLate: boolean;
  pool: AdmissionPool;
  host: Pick<HostActivity, 'status'>;
}

/**
 * Whether this job may start now: the GPU gate, the shared-slot and user-quiet
 * checks, a hold that turns up while those awaits run, and the claim that marks
 * `task_run` so no other window starts the same job. A blocked job is deferred
 * to its next scheduled time and answers `undefined` — as does a job deleted,
 * disabled or claimed by another window while the gate awaited.
 *
 * The claimed answer is the one `OccurrenceTiming` the claim wrote into the
 * `task_run` marker: the runner assigns it to the task and the run row
 * `finish()` writes later is built from it, so deriving the timing a second
 * time here would put two different `admitted_at` values on one run.
 */
export async function admitAndClaimRun(
  deps: AdmissionDeps,
  task: AdmissionTask,
  admission: ModelJobAdmission,
): Promise<{ timing: OccurrenceTiming; sharedSlots: SharedModelSlots | undefined } | undefined> {
  const status = task.host.status();
  const gpu = deps.gpuGate;
  const gpuModel = gpu?.model(task.jobModel);
  let sharedSlots: SharedModelSlots | undefined;
  const admissionReason = await gpuGateReason(
    {
      jobsRoot: deps.store.root,
      model: gpuModel,
      gpuGate: gpu?.config(),
      loadedModels: gpu?.loadedModels ?? (() => []),
      ...(gpu?.runningEngines ? { runningEngines: gpu.runningEngines } : {}),
      now: deps.now,
      ...(gpu?.signal ? { signal: gpu.signal() } : {}),
      ...(gpu?.probe ? { probe: gpu.probe } : {}),
      ...(gpu?.wait ? { wait: gpu.wait } : {}),
    },
    (slots) => {
      sharedSlots = slots;
      return capacitySlotReason(deps, task, slots, gpuModel, status);
    },
  );
  if (admissionReason !== undefined) {
    await deferBusy(deps, task, admission, admissionReason);
    return undefined;
  }
  // The holds are read again here instead of carried from admission:
  // `gpuGateReason` awaits a GPU probe and a Strata status fetch between the
  // two, and another window's chat can take a managed server in that time.
  // This is the last read before the unload — from here to `unloadModels()`
  // every step is synchronous, so this window cannot take a hold in between.
  const holdReason = lateHoldReason(deps, task, sharedSlots, jobHoldRule(gpuModel, gpu?.model));
  if (holdReason !== undefined) {
    await deferBusy(deps, task, admission, holdReason);
    return undefined;
  }
  const timing = await claimTaskRun(deps, task, admission);
  if (timing === undefined) return undefined;
  return { timing, sharedSlots };
}

/** The shared-slot check, then the user-quiet gate: why this job may not
 *  start even though the GPU gate let it through. */
async function capacitySlotReason(
  deps: AdmissionDeps,
  task: AdmissionTask,
  slots: SharedModelSlots | undefined,
  gpuModel: ModelConfig | undefined,
  status: ReturnType<HostActivity['status']>,
): Promise<string | undefined> {
  // The slot count is per model server: two chats on the df2 engine leave a job
  // on the 3060 model alone. Without the gate's model resolution there is
  // nothing to scope the count by, so it counts every chat, as it always did.
  const gate = deps.gpuGate;
  const sameServerDemand = gate
    ? modelDemandOnSameServer({
        resolveModel: gate.model,
        conversations: status.conversations,
        ids: status.modelDemandConversationIds,
        model: task.jobModel,
        defaultModel: gate.activeModel?.(),
      })
    : status.modelDemandConversationIds;
  const slot = canStartNow({
    jobModel: task.jobModel,
    ownConversationId: task.jobFile.state.conversation_id,
    pool: task.pool,
    streamingConversationIds: status.streamingConversationIds,
    sharedSlots: slots,
    externalHolds: deps.externalTurnHolds(),
    modelDemandConversationIds: status.modelDemandConversationIds,
    sameServerModelDemandConversationIds: sameServerDemand,
    requireVerifiedSharedSlots: supportsSharedModelSlots(gpuModel),
    holdRule: jobHoldRule(gpuModel, gate?.model),
  });
  // Only a recent chat on the job's GPUs can hold the job back (a chat on other
  // cards does not touch its VRAM); read which ones are the jobs' own (they must
  // not) only when there is one.
  const recent = status.conversations.filter(
    (c) => task.startedAt - c.updatedAt < USER_QUIET_MS && chatSharesJobGpus(c, gpuModel, gate),
  );
  const quiet =
    slots || recent.length === 0
      ? undefined
      : userQuietGate(
          recent,
          new Set((await deps.store.loadAll()).flatMap((jf) => jf.state.conversation_id ?? [])),
          task.startedAt,
        );
  return !slot.start ? slot.reason : quiet;
}

/** A hold that turns up late gets the same answer admission would have
 *  given: wait for the next scheduled time, rather than either cutting that
 *  chat's turn off or loading a second server beside servers nobody freed
 *  (BL-025). */
function lateHoldReason(
  deps: AdmissionDeps,
  task: AdmissionTask,
  sharedSlots: SharedModelSlots | undefined,
  rule: JobHoldRule | undefined,
): string | undefined {
  if (sharedSlots) return undefined;
  const heldNow = blockingExternalHolds(deps.externalTurnHolds(), task.jobModel, rule);
  if (heldNow.length === 0) return undefined;
  // A managed job model's first request refuses this hold whatever is loaded.
  if (rule) return holdWaitReason(heldNow[0]);
  if (task.pool.loadedModelsExcept(task.jobModel).length === 0) return undefined;
  if (task.host.status().streamingConversationIds.length > 0) return undefined;
  return holdWaitReason(heldNow[0]);
}

/** Wait for the next scheduled time instead of running now. */
async function deferBusy(
  deps: AdmissionDeps,
  task: AdmissionTask,
  admission: ModelJobAdmission,
  reason: string,
): Promise<void> {
  await deferBusyTask(
    deps.store,
    task.jobFile,
    task.startedAt,
    task.wasLate,
    reason,
    admission.runNow,
  );
}

/** Re-read the job after the gate's awaits and mark `task_run`: a job deleted,
 *  disabled or claimed by another window in between never runs twice. The
 *  timing returned here is the one written into the marker, unchanged. */
async function claimTaskRun(
  deps: AdmissionDeps,
  task: AdmissionTask,
  admission: ModelJobAdmission,
): Promise<OccurrenceTiming | undefined> {
  const latest = await deps.store.load(task.jobFile.job.id);
  if (
    !latest ||
    (!latest.job.enabled && !admission.allowDisabled) ||
    latest.state.task_run !== null
  ) {
    return undefined;
  }
  const timing = admittedTiming(
    resolveOccurrence(latest.state, admission.runNow),
    task.startedAt,
    deps.now(),
  );
  deps.store.patchState(task.jobFile.job.id, {
    ...CLEAR_PENDING,
    task_run: {
      ...timing,
      started_at: task.startedAt,
      conversation_id: null,
      heartbeat_at: deps.now(),
    },
  });
  return timing;
}
