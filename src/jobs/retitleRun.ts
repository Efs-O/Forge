import { TITLE_MAX_UNITS } from '../chat/conversationTitle';
import { getLogger } from '../util/logger';
import { nextDue } from './schedule';
import { nextDueWithBackoff } from './backoff';
import {
  CLEAR_PENDING,
  deferBusyTask,
  userQuietGate,
  USER_QUIET_MS,
  type ModelJobAdmission,
} from './agentTaskAdmission';
import { gpuGateReason } from './gpuIdleGate';
import { JobDelivery } from './JobDelivery';
import type { HostActivity, HostConversations } from '../sidebar/hostFacadeRoles';
import type { Action, JobFile, RunRow } from './jobSchema';
import type { GpuGateConfig, ModelConfig } from '../config/types';
import type { GpuInfo } from '../system/systemProbes';
import type { JobStore } from './JobStore';
import type { IBackendPool } from '../backend/poolTypes';
import type { ExternalTurnHold } from '../backend/SharedRuntimeRegistry';
import { supportsSharedModelSlots } from '../backend/strataStatus';
import { modelDemandOnSameServer } from '../agentMesh/bus/laneCap';
import { canStartNow, jobHoldRule } from './agentTaskAdmission';
import {
  buildRetitleRequest,
  normalizeTitleKey,
  parseProposedTitle,
  pickRetitleCandidates,
  type RetitleCandidate,
  type RetitleConversation,
} from './retitleCandidates';
import { readRetitleRecords, type RetitleDirs } from './retitleRecords';

/** Retitle eligible chats from stored records; the host applies the model's plain-string title.
 * Read stored data and use the sidebar title path so archive and in-memory state stay consistent.
 */

/** The `retitle` action, narrowed from the discriminated union. */
export type RetitleAction = Extract<Action, { kind: 'retitle' }>;

export interface RetitleDeps {
  store: JobStore;
  host: () => (HostConversations & HostActivity) | undefined;
  /** This workspace's conversation stores; undefined when no folder is open. */
  dirs: () => RetitleDirs | undefined;
  /** One no-tools model call through the sidebar's own path (`runPromptToMarkdown`). */
  summarize: (prompt: string, modelName: string) => Promise<string>;
  /** The same backend pool that PromptRun will use to dispatch the title request. */
  pool: () => IBackendPool | undefined;
  /** Managed-server holds owned by turns in any window. */
  externalTurnHolds: () => readonly ExternalTurnHold[];
  /** The model when the action names none. */
  defaultModel: () => string | undefined;
  outboxDir: string;
  notifyLocal: (text: string) => void;
  /** The reason a turn is outstanding anywhere in this window. */
  busy: () => string | undefined;
  now: () => number;
  /** A skipped row when this model is a CLI agent jobs may not use. */
  cliAgentSkip?: (model: string, at: number, late: boolean) => RunRow | undefined;
  /** The "this window runs an older build than the installed one" sentence. */
  staleWindow?: () => string | undefined;
  gpuGate?: {
    config: () => GpuGateConfig | undefined;
    model: (name: string) => ModelConfig | undefined;
    loadedModels: () => readonly ModelConfig[];
    /** The model a chat that pins none runs on (`config.active_model`): scopes
     *  the slot check to this model's server. */
    activeModel?: () => string | undefined;
    signal?: () => AbortSignal;
    probe?: (signal?: AbortSignal) => Promise<GpuInfo[]>;
    wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
    fetchImpl?: typeof fetch;
  };
}

interface TitleProposal {
  title?: string;
  blocked?: string;
}

/** The sidebar paths a retitle pass writes through. `applyAutoTitle` is optional on the
 *  role interface; `run` proves it callable before handing the host to any step. */
type RetitleHost = HostConversations &
  HostActivity & {
    applyAutoTitle(conversationId: string, title: string): boolean;
  };

/** Whether this host can write a chat title. The role interface makes the method
 *  optional because other callers only read the sidebar. */
function canApplyTitles(host: HostConversations & HostActivity): host is RetitleHost {
  return typeof host.applyAutoTitle === 'function';
}

/** What one run did, for the run row and the toast. */
interface RetitleRunOutcome {
  ok: boolean;
  scanned: number;
  offered: number;
  applied: number;
  refused: number;
  sentence: string;
}

export class RetitleRunner {
  private readonly deps: RetitleDeps;
  private readonly delivery: JobDelivery;

  constructor(deps: RetitleDeps) {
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

  /** Run one retitle pass: gate, scan, ask, apply, report. */
  async run(jobFile: JobFile, wasLate: boolean, admission: ModelJobAdmission = {}): Promise<void> {
    const { job } = jobFile;
    const action = job.action;
    if (action?.kind !== 'retitle') return;
    const startedAt = this.deps.now();
    const host = this.deps.host();
    const dirs = this.deps.dirs();
    if (!host || !dirs || !canApplyTitles(host)) {
      await this.fail(
        jobFile,
        action,
        wasLate,
        startedAt,
        'retitle is not wired (no host facade, no storage folder for this workspace)',
      );
      return;
    }

    let model = '';
    try {
      model = action.model ?? this.deps.defaultModel() ?? '';
    } catch (err) {
      await this.fail(
        jobFile,
        action,
        wasLate,
        startedAt,
        err instanceof Error ? err.message : String(err),
      );
      return;
    }
    const blocked = this.deps.cliAgentSkip?.(model, startedAt, wasLate);
    if (blocked) {
      this.deps.store.patchState(job.id, {
        ...CLEAR_PENDING,
        next_due_at: nextDue(job.schedule, new Date(startedAt)).getTime(),
      });
      await this.deps.store.appendRun(job.id, blocked);
      return;
    }

    if (!this.deps.pool()) {
      await this.fail(
        jobFile,
        action,
        wasLate,
        startedAt,
        'retitle is not wired (no backend pool)',
      );
      return;
    }
    const admissionReason = await this.admissionReason(model, startedAt, true);
    if (admissionReason !== undefined) {
      await deferBusyTask(this.deps.store, jobFile, startedAt, wasLate, admissionReason);
      return;
    }
    if (!(await this.claimRun(jobFile, admission))) return;

    // A deleted job stops here: its files are gone, so nothing is left to write.
    if (!(await this.deps.store.load(job.id))) return;

    const reassessIds = new Set(action.reassess_ids);
    let records: RetitleConversation[];
    try {
      records = readRetitleRecords(dirs, { reassessIds });
    } catch (err) {
      await this.fail(
        jobFile,
        action,
        wasLate,
        startedAt,
        `could not read this workspace's chats: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    const candidates = await this.pickCandidates(host, records, action, startedAt, reassessIds);

    if (action.dry_run) {
      await this.finish(jobFile, action, wasLate, startedAt, {
        ok: true,
        scanned: records.length,
        offered: candidates.length,
        applied: 0,
        refused: 0,
        sentence: `dry run: ${candidates.length} of ${records.length} chats would be retitled (${candidates
          .slice(0, 5)
          .map((c) => `"${c.title}"`)
          .join(', ')})`,
      });
      return;
    }

    const pass = await this.applyTitles(
      jobFile,
      host,
      candidates,
      records,
      model,
      startedAt,
      wasLate,
    );
    await this.reportPass(jobFile, action, wasLate, startedAt, records, candidates, pass);
  }

  /** The pass summary: what it renamed, and why it stopped early if it did. A
   *  pass that gave up on a busy model slot was deferred to the next scheduled
   *  time instead, so it gets no run row and the occurrence it skipped is retried. */
  private async reportPass(
    jobFile: JobFile,
    action: RetitleAction,
    wasLate: boolean,
    startedAt: number,
    records: readonly RetitleConversation[],
    candidates: readonly RetitleCandidate[],
    pass: {
      applied: number;
      refused: number;
      errors: string[];
      stopped: string | undefined;
      deferred: boolean;
    },
  ): Promise<void> {
    if (pass.deferred) return;
    const ok = pass.errors.length === 0;
    const tail = pass.stopped ? `, stopped early: ${pass.stopped}` : '';
    await this.finish(jobFile, action, wasLate, startedAt, {
      ok,
      scanned: records.length,
      offered: candidates.length,
      applied: pass.applied,
      refused: pass.refused,
      sentence: ok
        ? `gave ${pass.applied} of ${candidates.length} chats a new title (${records.length} chats scanned, ${pass.refused} skipped${tail})`
        : `applied ${pass.applied} titles; ${pass.errors.length} model request(s) failed: ${pass.errors[0]}${tail}`,
      ...(pass.errors.length ? { error: pass.errors.join('; ') } : {}),
    });
  }

  /** A run that never got to ask the model: the same zero-count report. */
  private async fail(
    jobFile: JobFile,
    action: RetitleAction,
    wasLate: boolean,
    startedAt: number,
    sentence: string,
  ): Promise<void> {
    await this.finish(jobFile, action, wasLate, startedAt, {
      ok: false,
      scanned: 0,
      offered: 0,
      applied: 0,
      refused: 0,
      sentence,
    });
  }

  /** Re-read the job after the gate's awaits and clear its pending flag: a job
   *  deleted, disabled or claimed by another window in between never runs twice. */
  private async claimRun(jobFile: JobFile, admission: ModelJobAdmission): Promise<boolean> {
    const latest = await this.deps.store.load(jobFile.job.id);
    if (
      !latest ||
      (!latest.job.enabled && !admission.allowDisabled) ||
      latest.state.task_run !== null
    ) {
      return false;
    }
    admission.onAdmitted?.();
    this.deps.store.patchState(jobFile.job.id, CLEAR_PENDING);
    return true;
  }

  /** The conversations every job owns, so no pass renames a chat a job is using. */
  private async jobConversationIds(): Promise<Set<string>> {
    return new Set(
      (await this.deps.store.loadAll()).flatMap((jf) =>
        [jf.state.conversation_id, jf.state.task_run?.conversation_id].filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        ),
      ),
    );
  }

  /** The chats this pass may rename: idle long enough, not streaming, not a job's own
   *  conversation, and within the action's cap. */
  private async pickCandidates(
    host: RetitleHost,
    records: readonly RetitleConversation[],
    action: RetitleAction,
    startedAt: number,
    reassessIds: ReadonlySet<string>,
  ): Promise<RetitleCandidate[]> {
    const streaming = new Set(host.status().streamingConversationIds);
    const jobConversationIds = await this.jobConversationIds();
    return pickRetitleCandidates(
      records.map((record) => ({
        ...record,
        ...(streaming.has(record.id) ? { streaming: true } : {}),
      })),
      {
        now: startedAt,
        minIdleMs: (action.min_idle_minutes ?? 60) * 60_000,
        limit: action.max_chats,
        jobConversationIds,
        reassessIds,
      },
    );
  }

  /** Ask the model for one title per candidate and apply it. A job deleted
   *  mid-pass stops it, a gate refusal stops it when nothing has been applied
   *  yet, and one dead model must not take the rest of the batch with it: the
   *  throw used to go out of `run()` into a `void ... .finally()` in the
   *  scheduler, so the job got no run row, no failure count and no backoff. */
  private async applyTitles(
    jobFile: JobFile,
    host: RetitleHost,
    candidates: readonly RetitleCandidate[],
    records: readonly RetitleConversation[],
    model: string,
    startedAt: number,
    wasLate: boolean,
  ): Promise<{
    applied: number;
    refused: number;
    errors: string[];
    stopped: string | undefined;
    /** True when the pass was deferred to the next scheduled time: the job gets
     *  no run row, so the occurrence it skipped is retried. */
    deferred: boolean;
  }> {
    const { job } = jobFile;
    let applied = 0;
    let refused = 0;
    const errors: string[] = [];
    let stopped: string | undefined;
    // Every name this workspace's chats already carry, so one pass cannot hand
    // two chats the same title — two of the first 150 applied titles were
    // identical, which makes the history list impossible to search by name.
    const takenTitles = new Set(
      records.map((record) => normalizeTitleKey(record.title)).filter((key) => key.length > 0),
    );
    for (const candidate of candidates) {
      if (!(await this.deps.store.load(job.id))) {
        stopped = 'the job was deleted';
        break;
      }
      // Re-check against the live sidebar before each write: a chat the owner
      // opened or renamed since the scan is not this job's to name.
      if (host.status().streamingConversationIds.includes(candidate.id)) {
        refused++;
        continue;
      }
      let proposal: TitleProposal;
      try {
        proposal = await this.proposeTitle(candidate, takenTitles, model, startedAt);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
        refused++;
        continue;
      }
      if (proposal.blocked) {
        // A pass with no applied title remains pending if a model slot became
        // unavailable during a request or duplicate-title retry.
        if (applied === 0 && errors.length === 0) {
          await deferBusyTask(this.deps.store, jobFile, startedAt, wasLate, proposal.blocked);
          return { applied, refused, errors, stopped: proposal.blocked, deferred: true };
        }
        stopped = proposal.blocked;
        break;
      }
      const proposed = proposal.title;
      if (!proposed) {
        refused++;
        continue;
      }
      // The candidate may have become live while the model was writing. A
      // question-waiting chat stays in streamingConversationIds and is protected
      // here even though it no longer consumes a model slot.
      if (host.status().streamingConversationIds.includes(candidate.id)) {
        refused++;
        continue;
      }
      if (host.applyAutoTitle(candidate.id, proposed)) {
        applied++;
        // A name handed out in this pass is now taken: two chats renamed in one
        // batch must not land on the same name, and the set this started with is
        // a snapshot of what was on disk before the first rename.
        takenTitles.add(normalizeTitleKey(proposed));
      } else {
        refused++;
      }
    }
    return { applied, refused, errors, stopped, deferred: false };
  }

  /** One title from the model, or a gate refusal when no request should start.
   *
   *  A name another chat already carries is asked for once more before it is
   *  refused: that is the failure the owner sees most, and one extra call on the
   *  rare hit is cheaper than a history list nobody can search. A name equal to
   *  the chat's own is not a new title at all — it is the model saying it would
   *  not change it, and a re-ask that reports a rename which renamed nothing is
   *  how a pass looks like it worked while doing nothing.
   */
  private async proposeTitle(
    candidate: RetitleCandidate,
    taken: ReadonlySet<string>,
    model: string,
    startedAt: number,
  ): Promise<TitleProposal> {
    const own = normalizeTitleKey(candidate.title);
    let avoid: string | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const blocked = await this.admissionReason(model, startedAt, true);
      if (blocked) return { blocked };
      const host = this.deps.host();
      if (!host) return { blocked: 'the sidebar host is unavailable' };
      if (host.status().streamingConversationIds.includes(candidate.id)) {
        return { blocked: `chat '${candidate.id}' is streaming` };
      }
      let answer: string;
      try {
        answer = await this.deps.summarize(buildRetitleRequest(candidate, avoid), model);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        getLogger().warn(`[Retitle] request failed for ${candidate.id}: ${detail}`);
        throw err;
      }
      const title = parseProposedTitle(answer, TITLE_MAX_UNITS);
      if (!title) return {};
      const key = normalizeTitleKey(title);
      if (key === own) {
        getLogger().info(`[Retitle] left ${candidate.id} alone: the model would not change it`);
        return {};
      }
      if (!taken.has(key)) return { title };
      if (attempt === 0) {
        avoid = title;
        continue;
      }
      getLogger().info(
        `[Retitle] refused "${title}" for ${candidate.id}: another chat is already called that`,
      );
      return {};
    }
    return {};
  }

  /** Reuses agent-task slot admission before the pass and every API request. */
  private async admissionReason(
    model: string,
    startedAt: number,
    checkQuiet: boolean,
  ): Promise<string | undefined> {
    const host = this.deps.host();
    const pool = this.deps.pool();
    if (!host) return 'the sidebar host is unavailable';
    if (!pool) return 'the backend pool is unavailable';
    const gpu = this.deps.gpuGate;
    const gpuModel = gpu?.model(model);
    return gpuGateReason(
      {
        jobsRoot: this.deps.store.root,
        model: gpuModel,
        gpuGate: gpu?.config(),
        loadedModels: gpu?.loadedModels ?? ((): readonly ModelConfig[] => []),
        now: this.deps.now,
        ...(gpu?.signal ? { signal: gpu.signal() } : {}),
        ...(gpu?.probe ? { probe: gpu.probe } : {}),
        ...(gpu?.wait ? { wait: gpu.wait } : {}),
        ...(gpu?.fetchImpl ? { fetchImpl: gpu.fetchImpl } : {}),
      },
      async (slots) => {
        const status = host.status();
        // The slot count is per model server, exactly as the agent-task runner
        // scopes it: chats running on another engine leave this pass alone.
        const gate = this.deps.gpuGate;
        const sameServerDemand = gate
          ? modelDemandOnSameServer({
              resolveModel: gate.model,
              conversations: status.conversations,
              ids: status.modelDemandConversationIds,
              model,
              defaultModel: gate.activeModel?.(),
            })
          : status.modelDemandConversationIds;
        const admission = canStartNow({
          jobModel: model,
          ownConversationId: null,
          pool,
          streamingConversationIds: status.streamingConversationIds,
          sharedSlots: slots,
          externalHolds: this.deps.externalTurnHolds(),
          modelDemandConversationIds: status.modelDemandConversationIds,
          sameServerModelDemandConversationIds: sameServerDemand,
          requireVerifiedSharedSlots: supportsSharedModelSlots(gpuModel),
          holdRule: jobHoldRule(gpuModel, gate?.model),
        });
        if (!admission.start) return admission.reason;
        if (!checkQuiet || slots) return undefined;
        const recent = status.conversations.filter((c) => startedAt - c.updatedAt < USER_QUIET_MS);
        if (recent.length === 0) return undefined;
        const jobConversationIds = new Set(
          (await this.deps.store.loadAll()).flatMap((jf) =>
            [jf.state.conversation_id, jf.state.task_run?.conversation_id].filter(
              (id): id is string => typeof id === 'string' && id.length > 0,
            ),
          ),
        );
        return userQuietGate(recent, jobConversationIds, startedAt);
      },
    );
  }

  private async finish(
    jobFile: JobFile,
    action: RetitleAction,
    wasLate: boolean,
    startedAt: number,
    outcome: RetitleRunOutcome & { error?: string },
  ): Promise<void> {
    const { job } = jobFile;
    if (!(await this.deps.store.load(job.id))) return;
    const now = this.deps.now();
    // A stale window is the cause the owner can act on: the job failed under
    // last night's config rules, not necessarily the ones this build uses.
    const stale = !outcome.ok ? this.deps.staleWindow?.() : undefined;
    const sentence = stale ? `${stale} ${outcome.sentence}` : outcome.sentence;
    let delivered = 0;
    // A run that named nothing is not worth a message unless the job asked for
    // every run to be reported; a failure always is.
    const shouldReport =
      !outcome.ok || outcome.applied > 0 || action.report === 'always' || action.dry_run;
    if (shouldReport) {
      delivered = await this.delivery.tryDeliver(job, `Retitle: ${sentence}`);
    }
    // Re-read before writing state: the job may have been deleted while this
    // run was asking for titles.
    const fresh = (await this.deps.store.load(job.id)) ?? jobFile;
    const consecutive = outcome.ok ? 0 : fresh.state.consecutive_failures + 1;
    const nextDueAt = outcome.ok
      ? nextDue(job.schedule, new Date(now)).getTime()
      : nextDueWithBackoff(job.schedule, new Date(now), consecutive);
    const row: RunRow = {
      at: startedAt,
      late: wasLate,
      outcome: outcome.ok ? 'ok' : 'failed',
      changed: outcome.applied > 0 || outcome.offered > 0,
      summary: sentence,
      ...(outcome.error ? { error: outcome.error } : {}),
      delivered,
    };
    // The row lands before the state moves on, as it does for every other run:
    // it is the durable record that this run happened. Patching first and losing
    // the append retired the job with no row and nothing to retry.
    await this.deps.store.appendRun(job.id, row);
    this.deps.store.patchState(job.id, {
      ...CLEAR_PENDING,
      last_run_at: now,
      ...(outcome.ok ? { last_ok_at: now, last_observation: jobFile.state.last_observation } : {}),
      next_due_at: nextDueAt,
      consecutive_failures: consecutive,
    });
  }
}
