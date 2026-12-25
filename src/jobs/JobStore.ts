import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { writeFileAtomicSync } from '../util/atomicWrite';
import {
  defaultState,
  mergedStateJson,
  mergedTaskRunJson,
  finishedTaskRunJson,
  type TaskRunMarker,
} from './jobStatePatch';
import { appendRunRowOnce, readRunRows, withRunLogLock } from './jobRunLog';
import { clearStaged } from './actions/stagedBuild';
import { deleteOutboxItem } from './JobOutbox';
import { removeConfigBackup } from './agentTaskState';
import { getLogger } from '../util/logger';
import { describeError, errorMessage } from '../util/describeError';
import { parseJson } from '../util/jsonInput';
import { nextDue } from './schedule';
import {
  JobSchema,
  JobStateSchema,
  type Job,
  type JobFile,
  type JobState,
  type JobStateInput,
  type RunRow,
  type RunRowInput,
} from './jobSchema';
import { errorCode } from '../util/errorCode';

/**
 * Whether a file in the jobs root is a job definition (`<id>.json`). The root
 * also holds the scheduler lease (`jobs-scheduler.lease.json`), its heartbeat
 * temporaries (`….lease.json.<token>.heartbeat-<ms>.tmp`) and atomic-write
 * temporaries — none of them jobs, and none a reason to reconcile wakes.
 */
export function isJobDefinitionName(name: string): boolean {
  return name.endsWith('.json') && !name.endsWith('.lease.json');
}

/** `defaultState` lives in `jobStatePatch.ts`; re-exported so existing importers keep working. */
export { defaultState } from './jobStatePatch';

/** Persist each job definition, state, and append-only run log in separate files outside session history.
 * Use atomic writes so crashes cannot leave partial files.
 */
export class JobStore {
  private readonly jobsDir: string;
  private readonly stateDir: string;
  private readonly runsDir: string;
  private readonly runRequests: string;
  private watcher: fs.FSWatcher | undefined;
  private watchDebounce: ReturnType<typeof setTimeout> | undefined;
  private onChangeCallback: (() => void) | undefined;
  private readonly localChangeListeners = new Set<() => void>();
  private readonly deletedJobs = new Set<string>();
  private static quarantineNotifier: ((name: string, reason: string) => void) | undefined;

  constructor(jobsRoot?: string) {
    const root = jobsRoot ?? path.join(os.homedir(), '.forge', 'jobs');
    this.jobsDir = root;
    this.stateDir = path.join(root, 'state');
    this.runsDir = path.join(root, 'runs');
    this.runRequests = path.join(root, 'run_requests');
  }

  /** The jobs directory (for the lease and tests). */
  get root(): string {
    return this.jobsDir;
  }

  /** The directory holding `run_now` marker files (B2). */
  get runRequestsDir(): string {
    return this.runRequests;
  }

  /**
   * The coalescing outbox directory for this store's root (D2). Derived from
   * the root rather than from `defaultOutboxDir()` so a store rooted somewhere
   * else (a test) cleans up its own outbox and never the real one.
   */
  get outboxDir(): string {
    return path.join(this.jobsDir, 'outbox');
  }

  /** Create the directory tree if it does not exist. */
  async ensureDirs(): Promise<void> {
    await fs.promises.mkdir(this.jobsDir, { recursive: true });
    await fs.promises.mkdir(this.stateDir, { recursive: true });
    await fs.promises.mkdir(this.runsDir, { recursive: true });
    await fs.promises.mkdir(this.runRequests, { recursive: true });
  }

  /**
   * Load all jobs (definition + state). A malformed file is quarantined and
   * skipped, never thrown: the corrupt definition is renamed aside, its durable
   * artifacts are cleaned up like delete() removes them, and the process-wide
   * notifier tells the user why the job stopped. Renaming the `.corrupt-` file
   * back restores the job with a default state and no run history. A job with
   * no state file yet gets a default state.
   */
  async loadAll(): Promise<JobFile[]> {
    await this.ensureDirs();
    const entries = await fs.promises.readdir(this.jobsDir, { withFileTypes: true });
    const files = entries.filter((e) => e.isFile() && isJobDefinitionName(e.name));
    const jobs: JobFile[] = [];
    for (const file of files) {
      const full = path.join(this.jobsDir, file.name);
      const raw = await fs.promises.readFile(full, 'utf8');
      const json = parseJson(raw);
      if (!json.ok) {
        await this.quarantineDefinition(
          full,
          file.name,
          `invalid JSON: ${describeError(json.error)}`,
        );
        continue;
      }
      const result = JobSchema.safeParse(json.value);
      if (!result.success) {
        await this.quarantineDefinition(
          full,
          file.name,
          `schema mismatch: ${result.error.message}`,
        );
        continue;
      }
      const state = await this.readState(result.data.id);
      jobs.push({ job: result.data, state });
    }
    // Sort canonically (creation order, then id) so the list is deterministic
    // across calls and platforms: `readdir` order is not, and the Telegram
    // `/jobs` numbering and `/job <n>` resolution both depend on it.
    jobs.sort((a, b) =>
      a.job.created_at !== b.job.created_at
        ? a.job.created_at - b.job.created_at
        : a.job.id.localeCompare(b.job.id),
    );
    return jobs;
  }

  /** Load one job (definition + state). Returns undefined when it does not exist. */
  async load(id: string): Promise<JobFile | undefined> {
    const full = path.join(this.jobsDir, `${id}.json`);
    let raw: string;
    try {
      raw = await fs.promises.readFile(full, 'utf8');
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return undefined;
      throw err;
    }
    const json = parseJson(raw);
    if (!json.ok) {
      await this.quarantineDefinition(
        full,
        `${id}.json`,
        `invalid JSON: ${describeError(json.error)}`,
      );
      return undefined;
    }
    const result = JobSchema.safeParse(json.value);
    if (!result.success) {
      await this.quarantineDefinition(
        full,
        `${id}.json`,
        `schema mismatch: ${result.error.message}`,
      );
      return undefined;
    }
    const state = await this.readState(id);
    return { job: result.data, state };
  }

  /**
   * Subscribe to successful durable writes made in this process. Returns an
   * unsubscribe function. Independent of `watch()` (the scheduler's): adding
   * a listener here never replaces or consumes the single `watch()` callback,
   * so the panel and the scheduler can both follow the same store. Cross-
   * window changes arrive through the panel's own `fs.watch`, not here.
   */
  addLocalChangeListener(onChange: () => void): () => void {
    this.localChangeListeners.add(onChange);
    return () => {
      this.localChangeListeners.delete(onChange);
    };
  }

  /** A listener must never break the write that triggered it. */
  private notifyLocalChange(): void {
    for (const listener of [...this.localChangeListeners]) {
      try {
        listener();
      } catch (err) {
        // The write landed, but this listener's refresh did not, so whatever it
        // shows (a panel, a watcher) can go stale without anything saying why.
        getLogger().warn(`[JobStore] local change listener failed: ${describeError(err)}`);
      }
    }
  }

  /** Save a job's definition atomically. */
  async saveJob(job: Job): Promise<void> {
    await this.ensureDirs();
    this.deletedJobs.delete(job.id);
    writeFileAtomicSync(path.join(this.jobsDir, `${job.id}.json`), JSON.stringify(job, null, 2));
    this.notifyLocalChange();
  }

  /**
   * Pause or resume a job. Pausing leaves `next_due_at` where it was, so a
   * resume must move a time that passed meanwhile: otherwise every job paused
   * past its slot fires the moment it is resumed. A future time is kept, and
   * runs missed while paused are not replayed. The state patch goes first, on
   * purpose: it is the write that has failed with EPERM while another process
   * held the file, and a paused job holding an advanced `next_due_at` is inert,
   * so a failure there leaves nothing half-applied.
   */
  async setEnabled(jobFile: JobFile, enabled: boolean, now: Date = new Date()): Promise<void> {
    const id = jobFile.job.id;
    // The caller's copy can predate an edit saved while this pause or resume was
    // in flight — from another window, the panel, or the job tool — so it is
    // re-read here and only `enabled` and `updated_at` are written. A definition
    // that vanished meanwhile (deleted in any window) is left alone: there is
    // nothing to pause, and writing it back would revive the file `delete()`
    // removed.
    const current = await this.load(id);
    if (!current) return;
    if (enabled) {
      const due = (await this.readState(id)).next_due_at;
      if (due === null || due <= now.getTime()) {
        this.patchState(id, {
          next_due_at: nextDue(current.job.schedule, now).getTime(),
        });
      }
    }
    await this.saveJob({ ...current.job, enabled, updated_at: now.getTime() });
  }

  /** A gone definition means `delete()` ran (any window): writes must not revive its artifacts. */
  private hasDefinition(id: string): boolean {
    return fs.existsSync(path.join(this.jobsDir, `${id}.json`));
  }

  /** Deleted here and not brought back: Undo of a delete writes the definition back. */
  private isDeleted(id: string): boolean {
    if (this.deletedJobs.has(id) && this.hasDefinition(id)) this.deletedJobs.delete(id);
    return this.deletedJobs.has(id);
  }

  /** Save a job's state atomically. */
  async saveState(id: string, state: JobStateInput): Promise<void> {
    if (this.isDeleted(id) || !this.hasDefinition(id)) return;
    await this.ensureDirs();
    JobStateSchema.parse(state);
    writeFileAtomicSync(path.join(this.stateDir, `${id}.json`), JSON.stringify(state, null, 2));
    this.notifyLocalChange();
  }

  /**
   * Atomically patch a job's state: read the current state, apply `patch`, and
   * write it back with no await between the read and the write. The read and
   * write are both synchronous, so a concurrent state write (e.g. the
   * scheduler recording a run) cannot land in the gap and be clobbered — the
   * lost-update race that a `load`-then-`saveState` pair has. Used by the
   * discuss chat to set `conversation_id` without clobbering a run that
   * finished in the meantime.
   */
  patchState(id: string, patch: Partial<JobState>): void {
    const read = this.readForPatch(id);
    if (read === undefined) return;
    writeFileAtomicSync(read.file, mergedStateJson(read.raw, patch));
    this.notifyLocalChange();
  }

  patchTaskRun(id: string, patch: Partial<TaskRunMarker>, startedAt?: number): boolean {
    const read = this.readForPatch(id);
    if (!read) return false;
    const next = mergedTaskRunJson(read.raw, patch, startedAt);
    if (next === undefined) return false;
    writeFileAtomicSync(read.file, next);
    this.notifyLocalChange();
    return true;
  }

  finishTaskRun(id: string, startedAt: number, patch: Partial<JobState>): void {
    const read = this.readForPatch(id);
    if (!read) return;
    const next = finishedTaskRunJson(read.raw, startedAt, patch);
    if (next === undefined) return;
    writeFileAtomicSync(read.file, next);
    this.notifyLocalChange();
  }

  /** Read a job's state file for a patch. Undefined means do not write: the
   *  job was deleted here, or it has no definition to attach a new state file to. */
  private readForPatch(id: string): { file: string; raw: string } | undefined {
    if (this.isDeleted(id)) return undefined;
    const full = path.join(this.stateDir, `${id}.json`);
    try {
      return { file: full, raw: fs.readFileSync(full, 'utf8') };
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') throw err;
      // No state file: creating one for a job with no definition would revive
      // `state/<id>.json` for good (`delete()` is the only thing that removes it).
      if (!this.hasDefinition(id)) return undefined;
      return { file: full, raw: JSON.stringify(defaultState()) };
    }
  }

  /** Read a job's state, or a default when the file is absent. */
  private async readState(id: string): Promise<JobState> {
    const full = path.join(this.stateDir, `${id}.json`);
    let raw: string;
    try {
      raw = await fs.promises.readFile(full, 'utf8');
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return defaultState();
      throw err;
    }
    const json = parseJson(raw);
    if (!json.ok) {
      // A corrupt (non-JSON) state file is recoverable: the definition is
      // intact, and a lost state just means the job re-baselines on its next run.
      getLogger().warn(
        `[JobStore] corrupt state file ${full}: ${describeError(json.error)}; re-baselined`,
      );
      return defaultState();
    }
    const result = JobStateSchema.safeParse(json.value);
    if (!result.success) {
      getLogger().warn(
        `[JobStore] state file ${full} is not a job state: ${result.error.message}; re-baselined`,
      );
      return defaultState();
    }
    return result.data;
  }

  /** Delete every durable per-job artifact, including staged builds and outbox items.
   * Remove each artifact through its owning module; every new jobs-root directory must be cleaned here.
   */
  async delete(id: string): Promise<void> {
    this.deletedJobs.add(id);
    withRunLogLock(this.jobsDir, id, (file) => {
      for (const full of [path.join(this.jobsDir, `${id}.json`), file]) {
        try {
          fs.unlinkSync(full);
        } catch (err) {
          if (errorCode(err) !== 'ENOENT') throw err;
        }
      }
    });
    for (const full of [path.join(this.stateDir, `${id}.json`), path.join(this.runRequests, id)]) {
      await fs.promises.unlink(full).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
      });
    }
    await removeConfigBackup(this.stateDir, id);
    clearStaged(this.jobsDir, id);
    await deleteOutboxItem(this.outboxDir, id);
    this.notifyLocalChange();
  }

  /**
   * Append a run row to the job's run log. The log is append-only: a row is
   * never rewritten, so a crash mid-run cannot lose the previous row.
   */
  async appendRun(id: string, row: RunRowInput): Promise<void> {
    await this.appendRunOnce(id, row);
  }

  async appendRunOnce(id: string, row: RunRowInput): Promise<boolean> {
    const appended = appendRunRowOnce(
      this.jobsDir,
      id,
      row,
      () => !this.isDeleted(id) && this.hasDefinition(id),
    );
    if (appended) this.notifyLocalChange();
    return appended;
  }

  /** Read the run log for a job, oldest first. Empty when no runs yet. */
  async readRuns(id: string): Promise<RunRow[]> {
    return readRunRows(this.jobsDir, id);
  }

  /**
   * Write a `run_now` marker for a job (B2). The marker is a file in
   * `run_requests/`; the scheduler consumes it on its next tick, so a
   * `run_now` issued from a window that does not hold the lease still runs the
   * job in the lease holder. The marker is idempotent: writing it again before
   * the scheduler consumes it does not double-run the job.
   */
  async requestRun(id: string): Promise<void> {
    await this.ensureDirs();
    const full = path.join(this.runRequests, `${id}`);
    await fs.promises
      .writeFile(full, `requested ${Date.now()}\n`, { flag: 'wx' })
      .catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST') throw err;
      });
  }

  /**
   * Consume every pending `run_now` marker, returning the job ids (deduplicated,
   * in the order the markers were written). The markers are deleted as they are
   * consumed, so a job is run at most once per marker. An unreadable or
   * malformed marker is skipped, not fatal. A marker for which `keep` returns
   * true stays on disk for a later tick (its job is still running).
   */
  async consumeRunRequests(keep: (id: string) => boolean = () => false): Promise<string[]> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(this.runRequests, { withFileTypes: true });
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return [];
      throw err;
    }
    const ids: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name || keep(entry.name)) continue;
      // The marker file name is the job id verbatim (requestRun writes it with no
      // extension), so use it directly — job ids may contain a dot, so any
      // extension-stripping would corrupt them.
      ids.push(entry.name);
      await fs.promises
        .unlink(path.join(this.runRequests, entry.name))
        .catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err;
        });
    }
    return ids;
  }

  /**
   * Watch the job definitions for changes (a `manage_jobs` edit from any window),
   * debounced 1s so a burst of writes coalesces into one callback. It takes no
   * arguments; the caller reloads. Only definition names count: the lease heartbeat
   * writes a temporary every 5 s, and matching the final lease name alone lets
   * those through (audit A4). A null filename (platform could not say) counts.
   */
  watch(onChange: () => void): void {
    this.unwatch();
    this.onChangeCallback = onChange;
    // Synchronous, and only the watched directory: fs.watch below needs it to
    // exist now. This was a fire-and-forget ensureDirs(), which both raced the
    // watch and left its rejection unhandled (a CI failure when a test removed
    // the directory mid-mkdir). The writers still ensure the rest.
    fs.mkdirSync(this.jobsDir, { recursive: true });
    this.watcher = fs.watch(this.jobsDir, (_eventType, filename) => {
      if (filename && !isJobDefinitionName(filename.toString())) return;
      if (this.watchDebounce) return;
      this.watchDebounce = setTimeout(() => {
        this.watchDebounce = undefined;
        this.onChangeCallback?.();
      }, 1000);
    });
  }

  /** Stop watching; `watch` calls this first, so re-warming never leaves an old fs.FSWatcher and its debounce timer behind. */
  unwatch(): void {
    if (this.watchDebounce) {
      clearTimeout(this.watchDebounce);
      this.watchDebounce = undefined;
    }
    this.watcher?.close();
    this.watcher = undefined;
    this.onChangeCallback = undefined;
  }

  /** Process-wide quarantine channel; every window wires it once at activation. */
  static setQuarantineNotifier(
    onQuarantined: ((name: string, reason: string) => void) | undefined,
  ): void {
    JobStore.quarantineNotifier = onQuarantined;
  }

  private async quarantineDefinition(full: string, name: string, reason: string): Promise<void> {
    const quarantine = `${full}.corrupt-${Date.now()}`;
    try {
      await fs.promises.rename(full, quarantine);
      getLogger().error(`[JobStore] quarantined ${name}: ${reason}`);
    } catch (err) {
      getLogger().error(`[JobStore] could not quarantine ${name}: ${reason}; ${errorMessage(err)}`);
      return;
    }
    JobStore.quarantineNotifier?.(name, reason);
    // delete() owns the artifact set; a cleanup failure is logged, not thrown.
    try {
      await this.delete(name.slice(0, -'.json'.length));
    } catch (err) {
      getLogger().warn(
        `[JobStore] quarantine of ${name} left artifacts behind: ${errorMessage(err)}`,
      );
    }
  }
}
