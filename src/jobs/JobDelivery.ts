import { writeOutboxItem } from './JobOutbox';
import type { Job, JobState } from './jobSchema';
import type { JobStore } from './JobStore';
import { DedupedNotice } from './DedupedNotice';
import { describeError, errorMessage } from '../util/describeError';
import { getLogger } from '../util/logger';
import { isModelUnavailableError } from './modelUnavailable';

/** Turn check results into user-facing job notices.
 * Wait for an idle backend before summary and route notices through the coalescing file outbox.
 */
/** First retry delay for a failed pending summary; doubles per failure. */
const SUMMARY_RETRY_BASE_MS = 60_000;
/** The longest a failed pending summary waits between attempts. */
const SUMMARY_RETRY_MAX_MS = 6 * 60 * 60_000;

export interface JobDeliveryDeps {
  store: JobStore;
  /** The coalescing outbox directory (D2). */
  outboxDir: string;
  /** Show a VS Code toast in the scheduler window (no Telegram needed). */
  notifyLocal: (text: string) => void;
  /**
   * Show the same fact in the job's own chat as a notice row, when that chat is
   * open in this window. Optional: without it a report is toast + Telegram only.
   */
  postToJobChat?: ((conversationId: string, text: string) => void) | undefined;
  /** The reason a turn is outstanding, or undefined when idle. */
  busy: () => string | undefined;
  /** Run a `summarize` prompt through the model (no tools). Returns the reply. */
  summarize: ((prompt: string) => Promise<string>) | undefined;
  /** The clock, in epoch ms. */
  now: () => number;
}

/** What delivering a change produced, for the run row and the state patch. */
export interface ChangeDelivery {
  /** How many outbox items were written for this run. */
  delivered: number;
  /** The change is recorded but its summary still waits for an idle backend. */
  summaryPending: boolean;
}

export class JobDelivery {
  /** Consecutive model-unavailable failures, and the moment the whole queue may
   *  ask the model again. In memory: a restart asks once, then backs off again. */
  private queueFailures = 0;
  private queueRetryAt: number | null = null;

  /** A state write that failed while a summary failed: shown once per message. */
  private readonly writeNotice: DedupedNotice;
  /**
   * Jobs whose summary was delivered but whose settling write failed: job id to
   * the observation it was made from. The next pass retries only the settle
   * write for that observation, so a locked state file never summarizes twice.
   */
  private readonly unsettled = new Map<string, string | null>();

  constructor(private readonly deps: JobDeliveryDeps) {
    this.writeNotice = new DedupedNotice((message) =>
      this.deps.notifyLocal(`Forge jobs: ${message}`),
    );
  }

  /**
   * Deliver a user-facing fact for a job: a toast in the scheduler window, the
   * same fact in the job's own chat when that chat is open here, and a
   * coalesced outbox file for the Telegram lease holder to deliver to the owner
   * chat (D2). The outbox write is the durable record; the toast and the chat
   * notice are the local halves, and they go first so a Telegram failure still
   * leaves this window told.
   */
  async deliver(job: Job, text: string): Promise<void> {
    const message = `Job "${job.name}": ${text}`;
    this.deps.notifyLocal(message);
    await this.postToJobChat(job.id, message);
    await writeOutboxItem(this.deps.outboxDir, job.id, job.name, message, this.deps.now());
  }

  /**
   * The chat half of {@link deliver}: the report as a notice row in the
   * conversation `state.conversation_id` names. Nothing is opened or created —
   * a job that has never had its discuss chat has no chat to show it in, and a
   * chat open only in another window is not this window's to draw. A failure is
   * logged, never thrown: the toast and the outbox already carry the fact.
   */
  private async postToJobChat(jobId: string, message: string): Promise<void> {
    const post = this.deps.postToJobChat;
    if (!post) return;
    try {
      const conversationId = (await this.deps.store.load(jobId))?.state.conversation_id;
      if (!conversationId) return;
      await post(conversationId, message);
    } catch (error) {
      getLogger().warn(`[JobDelivery] report not shown in the job's chat: ${describeError(error)}`);
    }
  }

  /**
   * {@link deliver} for a run that must finish either way. Returns the run
   * row's `delivered` count: 1, or 0 with the error logged when the outbox
   * write failed. The toast has been shown by then; only Telegram missed it.
   */
  async tryDeliver(job: Job, text: string): Promise<number> {
    try {
      await this.deliver(job, text);
      return 1;
    } catch (error) {
      getLogger().warn(
        `[JobDelivery] job "${job.name}": report not delivered: ${describeError(error)}`,
      );
      return 0;
    }
  }

  /** Deliver a fact for a job by id (callers that do not hold the `Job`). */
  async deliverForJob(jobId: string, text: string): Promise<void> {
    const jobFile = await this.deps.store.load(jobId);
    if (!jobFile) {
      this.deps.notifyLocal(`Forge: ${text}`);
      return;
    }
    await this.deliver(jobFile.job, text);
  }

  /** Re-read current job state before delivery because checks and summaries can be slow.
   * Suppress notifications for `check: none` without suppressing scheduled actions; retain pending changes while paused.
   */
  private async liveIntent(
    jobId: string,
  ): Promise<
    { kind: 'deliver'; job: Job } | { kind: 'keep' } | { kind: 'clear'; definitionGone: boolean }
  > {
    const current = await this.deps.store.load(jobId);
    if (!current) return { kind: 'clear', definitionGone: true };
    if (current.job.check.kind === 'none') return { kind: 'clear', definitionGone: false };
    if (!current.job.enabled) return { kind: 'keep' };
    return { kind: 'deliver', job: current.job };
  }

  /**
   * The job's CURRENT definition when it still wants a CHECK notification, or
   * undefined when the owner switched its check to `none`, paused it, or deleted
   * it. Callers that report a fact about the check — not about an action, which
   * reports under `action.report` regardless — must ask before delivering.
   */
  async liveCheckTarget(jobId: string): Promise<Job | undefined> {
    const intent = await this.liveIntent(jobId);
    return intent.kind === 'deliver' ? intent.job : undefined;
  }

  /**
   * Run the job's `on_change` for a change and deliver it. Returns how many
   * outbox items were delivered and whether a summarize is still pending (the
   * change was recorded but the model is busy, so the summary waits for idle).
   */
  async deliverForChange(
    job: Job,
    result: { observation: string | null; changed: boolean; summary: string },
  ): Promise<ChangeDelivery> {
    if (!result.changed) return { delivered: 0, summaryPending: false };
    // A new change supersedes any delivered-but-unsettled summary: it is summarized afresh.
    this.unsettled.delete(job.id);
    // The definition reaching here can predate the check that produced this
    // result, so it is re-read before anything is said: a job switched to
    // `none`, paused, or deleted while the check ran must not notify.
    const target = await this.liveIntent(job.id);
    if (target.kind !== 'deliver') {
      // Paued keeps the change pending for the resume (A8); `none`/deleted has
      // nothing left to keep.
      return { delivered: 0, summaryPending: target.kind === 'keep' };
    }
    const live = target.job;
    if (live.on_change.kind === 'summarize') {
      // A summarize runs only when no turn is streaming, so it never fights a
      // live chat for the GPU. If busy, record the change and defer; the next
      // idle tick summarizes it.
      if (this.deps.busy() !== undefined) return { delivered: 0, summaryPending: true };
      // The queue is held after a model-unavailable failure: the change waits as
      // pending, and processPendingSummaries summarizes it once the hold lifts.
      if (this.queueHeld()) return { delivered: 0, summaryPending: true };
      let summary: string;
      try {
        summary = await this.summarizeChange(live, result.observation ?? '');
      } catch (err) {
        if (!isModelUnavailableError(err)) throw err;
        // A start that fails is reported once, as the pending path reports it, and
        // holds the whole queue, as processPendingSummaries does.
        await this.holdOnStartFailure(live, err);
        return { delivered: 0, summaryPending: true };
      }
      this.clearQueueHold();
      // The owner can change their mind while the model writes this.
      const after = await this.liveIntent(job.id);
      if (after.kind !== 'deliver') {
        return { delivered: 0, summaryPending: after.kind === 'keep' };
      }
      await this.deliver(after.job, summary);
      return { delivered: 1, summaryPending: false };
    }
    // notify: deliver the check's own summary.
    await this.deliver(live, result.summary);
    return { delivered: 1, summaryPending: false };
  }

  /**
   * Summarize any job whose change was recorded while a turn was streaming
   * (`summary_pending`), now that a tick has reached it. Runs only when idle.
   *
   * A paused job does no model work: its change stays pending until it is
   * resumed (audit A8). A failed attempt keeps the change pending and backs
   * off, doubling from a minute to six hours, instead of retrying every tick; a
   * summary that was written but whose outbox write failed backs off the same
   * way, so the model is not asked again on every idle tick. The first failure
   * is reported once through the outbox so a phone-only user learns of it, and
   * the eventual summary says it recovered (audit A9).
   */
  async processPendingSummaries(): Promise<void> {
    if (this.deps.busy() !== undefined) return;
    const now = this.deps.now();
    if (this.queueHeld()) return;
    const jobs = await this.deps.store.loadAll();
    for (const { job, state } of jobs) {
      if (!state.summary_pending || !job.enabled) continue;
      if (job.check.kind === 'none') {
        // A change recorded before this suppression existed, or by a job since
        // switched to `none`: there is nothing to summarise, so the flag is
        // cleared rather than delivered on every idle tick.
        this.deps.store.patchState(job.id, {
          summary_pending: false,
          summary_failures: 0,
          summary_retry_at: null,
        });
        continue;
      }
      if (state.summary_retry_at !== null && now < state.summary_retry_at) continue;
      if (this.retryIfUnsettled(job, state)) continue;
      // A summary is a model turn, so the idle gate is read again for each one:
      // a chat that started streaming since the pass began takes the GPU back,
      // and the remaining jobs keep their pending flag for the next idle tick.
      if (this.deps.busy() !== undefined) return;
      let summary: string;
      try {
        summary = await this.summarizeChange(job, state.last_observation ?? '');
      } catch (err) {
        // Read the clock here: a start can run for minutes before it fails, and
        // the hold and the retry both count from the failure, not the tick.
        if (await this.failPendingSummary(job, state, this.deps.now(), err)) return;
        continue;
      }
      const afterSuccess = await this.liveIntent(job.id);
      if (afterSuccess.kind === 'clear') {
        // The owner stopped the notifications while the model wrote this
        // summary. The answer exists; it is simply not sent. A deleted job owns
        // no state file, so there is nothing here to clear.
        if (
          !afterSuccess.definitionGone &&
          !this.settleWrite(job, this.settledPatch(), 'a stopped summary')
        ) {
          continue;
        }
        this.settledOk(job.id);
        continue;
      }
      if (afterSuccess.kind === 'keep') {
        // Paused while the model wrote it: not sent, and still pending for the
        // resume (A8) — clearing here would lose the recorded change.
        this.settledOk(job.id);
        continue;
      }
      const recovered = state.summary_failures > 0 ? 'summary (recovered): ' : '';
      await this.settleSummary(afterSuccess.job, state, `${recovered}${summary}`);
    }
  }

  /** True while a model-unavailable failure holds the whole queue. */
  private queueHeld(): boolean {
    return this.queueRetryAt !== null && this.deps.now() < this.queueRetryAt;
  }

  /** A summary that came back proves the model is up: the hold and its count reset. */
  private clearQueueHold(): void {
    this.queueFailures = 0;
    this.queueRetryAt = null;
  }

  /**
   * A start failure in a scheduled check. The first one is reported through the
   * outbox, as a failed pending summary is; the whole queue then holds.
   */
  private async holdOnStartFailure(job: Job, err: unknown): Promise<void> {
    const failedAt = this.deps.now();
    // The hold comes first: if the state read or write throws, the queue is still held.
    this.backOffQueue(failedAt);
    const loaded = await this.deps.store.load(job.id);
    if (loaded) await this.recordSummaryFailure(job, loaded.state, failedAt, err);
  }

  /**
   * Hold the whole delivery queue after a model-unavailable failure. Every job
   * needs the same model, so one job's failure is every job's failure: backing
   * off only that job let the next tick relaunch the engine for the next one.
   * The delay doubles with each consecutive failure, on the per-job schedule.
   */
  private backOffQueue(now: number): void {
    this.queueFailures += 1;
    const delay = Math.min(
      SUMMARY_RETRY_MAX_MS,
      SUMMARY_RETRY_BASE_MS * 2 ** (this.queueFailures - 1),
    );
    this.queueRetryAt = now + delay;
  }

  /**
   * Record a failed pending summary. Returns true when the model was down, so the
   * pass stops there. The queue is held either way when no retry time could be
   * stored, and a state write that throws is shown once and does not escape: the
   * tick goes on to the other jobs, the switch step and the sleep step.
   */
  private async failPendingSummary(
    job: Job,
    state: JobState,
    failedAt: number,
    err: unknown,
  ): Promise<boolean> {
    const unavailable = isModelUnavailableError(err);
    if (unavailable) this.backOffQueue(failedAt);
    try {
      await this.recordSummaryFailure(job, state, failedAt, err);
    } catch (writeErr) {
      if (!unavailable) this.backOffQueue(failedAt);
      this.writeNotice.report(
        `could not record a failed summary for "${job.name}" (${errorMessage(writeErr)})`,
      );
    }
    return unavailable;
  }

  /**
   * Record one failed summary attempt for a job: its count, its retry time, and
   * the first failure's notice. The queue hold belongs to the caller, and is set
   * before this runs.
   */
  private async recordSummaryFailure(
    job: Job,
    state: JobState,
    now: number,
    err: unknown,
  ): Promise<void> {
    const after = await this.liveIntent(job.id);
    if (after.kind === 'clear') {
      // Switched to `none`, or deleted, while the summary was attempted:
      // nothing is left to retry, and no failure notice is owed. A deleted
      // job owns no state file, so there is nothing to clear — patching one
      // would revive the file `delete()` removed.
      if (!after.definitionGone) {
        this.deps.store.patchState(job.id, {
          summary_pending: false,
          summary_failures: 0,
          summary_retry_at: null,
        });
      }
      return;
    }
    if (after.kind === 'keep') {
      // Paused mid-attempt: the change stays pending for the resume (A8),
      // and a paused job owes no failure notice.
      return;
    }
    const failures = state.summary_failures + 1;
    const delay = Math.min(SUMMARY_RETRY_MAX_MS, SUMMARY_RETRY_BASE_MS * 2 ** (failures - 1));
    this.deps.store.patchState(job.id, {
      summary_failures: failures,
      summary_retry_at: now + delay,
    });
    if (failures === 1) {
      await this.reportFailure(
        after.job,
        `could not summarize the recorded change (${errorMessage(err)}); ` +
          'retrying with backoff.',
      );
    }
  }

  /**
   * Deliver a finished summary, and settle the pending flag around it.
   *
   * The outbox write is a disk write like any other, and it can fail (a file
   * another process holds, EPERM). The change is recorded either way, so a
   * failure backs off exactly like a model failure — the next idle tick after
   * the delay tries again — instead of leaving `summary_pending` set with no
   * `summary_retry_at`, which made every tick ask the model again. Either way
   * the loop reaches the next job.
   */
  private async settleSummary(job: Job, state: JobState, text: string): Promise<void> {
    try {
      await this.deliver(job, text);
    } catch (error) {
      const raised = state.summary_failures + 1;
      const delay = Math.min(SUMMARY_RETRY_MAX_MS, SUMMARY_RETRY_BASE_MS * 2 ** (raised - 1));
      if (
        this.settleWrite(
          job,
          { summary_failures: raised, summary_retry_at: this.deps.now() + delay },
          'the retry time of a summary',
        )
      ) {
        this.settledOk(job.id);
      }
      // The summary itself was already toasted — `deliver` shows it before it
      // writes — so what is missing is the phone copy. Say that, and retry.
      getLogger().warn(
        `[JobDelivery] job "${job.name}": summary not delivered: ${describeError(error)}`,
      );
      this.deps.notifyLocal(
        `Job "${job.name}": could not deliver the summary ` +
          `(${errorMessage(error)}); retrying with backoff.`,
      );
      return;
    }
    if (!this.settleWrite(job, this.settledPatch(), 'a delivered summary')) {
      // Remembered, so the next pass retries only this write and does not summarize again.
      this.unsettled.set(job.id, state.last_observation ?? null);
      return;
    }
    this.settledOk(job.id);
  }

  /**
   * A delivered summary whose settle write failed, for the observation it was made
   * from: retry only that write. Returns true when the job was handled here.
   */
  private retryIfUnsettled(job: Job, state: JobState): boolean {
    const observation = state.last_observation ?? null;
    if (!this.unsettled.has(job.id) || this.unsettled.get(job.id) !== observation) return false;
    this.retrySettle(job);
    return true;
  }

  /** Retry the write that settles a delivered summary; the entry goes once it lands. */
  private retrySettle(job: Job): void {
    if (!this.settleWrite(job, this.settledPatch(), 'a delivered summary')) return;
    this.settledOk(job.id);
  }

  /** The state a settled summary leaves: pending cleared, no retry scheduled. */
  private settledPatch(): Partial<JobState> {
    return { summary_pending: false, summary_failures: 0, summary_retry_at: null };
  }

  /**
   * A state write that a delivery depends on. A throw holds the queue and is shown
   * once through the write notice, so it never escapes the pass. Returns true when
   * the write landed.
   */
  private settleWrite(job: Job, patch: Partial<JobState>, what: string): boolean {
    try {
      this.deps.store.patchState(job.id, patch);
      return true;
    } catch (writeErr) {
      this.backOffQueue(this.deps.now());
      this.writeNotice.report(
        `could not record ${what} for "${job.name}" (${errorMessage(writeErr)})`,
      );
      return false;
    }
  }

  /** A state write landed for a summary the model made: the hold, the notice and the remembered entry reset. */
  private settledOk(jobId: string): void {
    this.unsettled.delete(jobId);
    this.clearQueueHold();
    this.writeNotice.clear();
  }

  /** A failure notice for a job: said once, and never a throw — the retry time
   *  is already written, so a notice that cannot be delivered loses nothing but
   *  itself, and the loop still reaches the next job. */
  private async reportFailure(job: Job, text: string): Promise<void> {
    try {
      await this.deliver(job, text);
    } catch (error) {
      getLogger().warn(
        `[JobDelivery] job "${job.name}": failure notice not delivered: ${describeError(error)}`,
      );
    }
  }

  /**
   * Summarize a recorded change with a no-tools model call. The prompt is built
   * from the job name, the typed observation, and the requested focus — no
   * free-form user prompt (B.5).
   */
  private async summarizeChange(job: Job, observation: string): Promise<string> {
    if (!this.deps.summarize) return 'summarize unavailable (no model wired)';
    const focus = job.on_change.kind === 'summarize' ? job.on_change.focus : ['release_notes'];
    const prompt =
      `Summarize what changed for the job "${job.name}". ` +
      `Focus: ${focus.join(', ')}. ` +
      `The check's observation is:\n${observation}\n\n` +
      'Write a short, plain summary of the change and why it matters. ' +
      'If the observation is empty or you cannot tell, say so.';
    const reply = await this.deps.summarize(prompt);
    return reply.trim().slice(0, 500);
  }
}
