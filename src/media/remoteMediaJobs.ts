/**
 * The desktop's job runner for laptop media (docs/plans/LAPTOP_REMOTE_MEDIA_PLAN.md):
 * the queue, the standing-consent gate, and the sweep. The files a job owns live
 * in `remoteMediaJobStore.ts`, the job-scoped tool instances in
 * `remoteMediaJobTools.ts`, what the desktop advertises in
 * `remoteMediaCapabilities.ts`, the HTTP shape in `remoteMediaRoutes.ts`. The
 * jobs live here and not in `CloudRelayServer`: a relay restart on a port or
 * body-cap change must not touch a running render.
 */
import { createReadStream } from 'fs';
import { randomUUID } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import type * as vscode from 'vscode';
import type { SdServerBackend } from '../backend/SdServerBackend';
import type { ForgeConfig } from '../config/types';
import { getLogger } from '../util/logger';
import { isHostAliveAsync, START_TIME_UNKNOWN } from '../agentMesh/state/hostIdentity';
import { isPathInside } from '../util/pathContainment';
import { backendCostTag, pickBackend } from '../tools/imageGeneration/generateImageToolFormat';
import type { GenerateImageDeps } from '../tools/imageGeneration/generateImageTool';
import type { UpscaleImageDeps } from '../tools/imageGeneration/upscaleImageTool';
import type { RegisteredTool } from '../tools/ToolRegistry';
import {
  REMOTE_MEDIA_TEXT,
  type RemoteMediaCapabilities,
  type RemoteMediaJobRequest,
  type RemoteMediaTool,
} from './remoteMediaContract';
import { buildCapabilities } from './remoteMediaCapabilities';
import {
  Job,
  errText,
  kindOf,
  mimeOf,
  readRecord,
  recordOf,
  statusOf,
  writeFileRecord,
  type JobRecord,
  type JobState,
  type StoredFile,
} from './remoteMediaJobStore';
import { desktopPathsToNames, toolResultText } from './remoteMediaResultText';
import { imageToolFor, jobToolFor, rewritePathArgs, upscaleToolFor } from './remoteMediaJobTools';
import { jsonReply, type MediaReply, type RemoteMediaPort } from './remoteMediaRoutes';
import { logDetachedRejection } from '../util/detachedPromise';
import { errorCode } from '../util/errorCode';

const log = getLogger();

/** How often to sweep; a finished job's files stay fetchable until `job_ttl_minutes` expires. */
const SWEEP_INTERVAL_MS = 10 * 60_000;

/** Phase 1: the other two tools answer 400 with the reason. */
const SERVED_TOOLS: readonly RemoteMediaTool[] = ['generate_image', 'upscale_image'];

/** The contract's `result` ceiling; a longer tool answer is cut, not refused. */
const MAX_RESULT_CHARS = 20_000;

/** What a create answers once this window has torn the runner down: nothing
 *  will pump a job it is handed, so one accepted here would sit queued forever. */
const DISPOSED = 'the desktop window is closing';

/** How young a record-less folder may be and still belong to a `create` still
 *  writing it. The media root is shared by every window and the held-slot check
 *  in the sweep only knows this window's creates; a folder younger than this is
 *  in flight, and an older one is the corrupt leftover the sweep removes. */
const RECORDLESS_GRACE_MS = 2 * 60_000;

export interface RemoteMediaJobsDeps {
  getConfig: () => ForgeConfig;
  /** `<globalStorage>/remote-media`; every job owns one folder inside it. */
  root: string;
  /** The desktop's own secrets, for a paid backend it is allowed to render. */
  secrets: vscode.SecretStorage | undefined;
  /** The window's live `sd-server` handles, shared with desktop chats. */
  sdServers?: () => ReadonlyMap<string, SdServerBackend>;
  /**
   * Merged into the job-scoped tool deps. Production passes nothing; a unit
   * test injects `generate` / `generateLocal` / `run` so a job needs no GPU and
   * no network key, and can prove nothing was spawned for a refused call.
   */
  imageDeps?: Partial<GenerateImageDeps>;
  upscaleDeps?: Partial<UpscaleImageDeps>;
  /** Injectable clock, for the TTL sweep. */
  now?: () => number;
}

/** What the standing-consent gate knows about one call. */
interface Consent {
  name: string;
  /** The `cloud_relay.media` field that has to list it, named in the refusal. */
  list: string;
  listed: boolean;
  /** Whether listing is required at all for this call. */
  required: boolean;
  /** The approval detail, so the refusal says what was about to happen. */
  detail: string;
}

export class RemoteMediaJobs implements RemoteMediaPort {
  private readonly active = new Map<string, Job>();
  private waiting: Job[] = [];
  /** The slots a `create` holds between the cap check and the push into
   *  `waiting`. The cap counts these with `waiting`, so it holds across the
   *  awaits in between; `accept` releases one as soon as the job is queued. */
  private readonly queueSlots = new Set<string>();
  private running: Job | undefined;
  private timer: NodeJS.Timeout | undefined;
  private disposed = false;

  constructor(private readonly deps: RemoteMediaJobsDeps) {
    this.timer = setInterval(
      () => logDetachedRejection(this.runSweep(), 'media: run the remote media sweep'),
      SWEEP_INTERVAL_MS,
    );
    this.timer.unref?.();
    // The plan's ledger: the jobs the previous owner left behind are reclaimed
    // here, at the start of the window that takes over the relay.
    logDetachedRejection(this.runSweep(), 'media: run the remote media sweep');
  }

  /** Off unless the relay itself and its media block are both on. */
  enabled(): boolean {
    const relay = this.deps.getConfig().cloud_relay;
    return relay?.enabled === true && relay.media?.enabled === true;
  }

  /** A config change that turns either switch off aborts the running render
   *  and fails everything queued (`failed: disabled`). */
  applyConfig(): void {
    if (this.disposed || this.enabled()) return;
    this.failAll('disabled');
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.failAll('disabled');
  }

  private failAll(reason: string): void {
    const queued = this.waiting;
    this.waiting = [];
    for (const job of queued) this.finish(job, 'failed', reason);
    if (this.running) {
      this.running.controller.abort();
      this.finish(this.running, 'failed', reason);
    }
  }

  // ── The five things the routes ask for ────────────────────────────────────

  capabilities(): RemoteMediaCapabilities {
    return buildCapabilities(this.deps.getConfig(), (root) => ({
      generate_image: imageToolFor(this.deps, root, () => undefined),
      upscale_image: upscaleToolFor(this.deps, root, () => undefined),
    }));
  }

  async create(request: RemoteMediaJobRequest): Promise<MediaReply> {
    if (this.disposed) return jsonReply(503, { error: DISPOSED });
    const media = this.deps.getConfig().cloud_relay?.media;
    if (!media?.enabled) return jsonReply(404, { error: REMOTE_MEDIA_TEXT.off });
    if (!SERVED_TOOLS.includes(request.tool)) {
      return jsonReply(400, { error: `${request.tool} is not served yet` });
    }
    const paths = rewritePathArgs(request);
    if (!paths.ok) return jsonReply(400, { error: paths.text });
    // A spent queue slot leaves no folder behind, so the cap is checked before
    // anything is written, and before the approval gate reads anything. The slot
    // is held from here until the job is queued: the consent call and the folder
    // writes are awaits, and two creates that arrive together would otherwise
    // both pass this check and both queue past the cap.
    const job = new Job(randomUUID(), request.tool, request.client, paths.args, this.deps.root);
    if (!this.takeQueueSlot(job.id, media.queue_limit)) {
      return jsonReply(429, { error: REMOTE_MEDIA_TEXT.queueFull(media.queue_limit) });
    }
    try {
      const consent = await this.consentFor(
        request.tool,
        paths.args,
        jobToolFor(this.deps, job, () => {}),
      );
      if (consent?.required && !consent.listed) {
        return jsonReply(403, {
          error: REMOTE_MEDIA_TEXT.notListed(consent.detail, consent.name, consent.list),
        });
      }
      const refused = await this.accept(job, request);
      return refused ?? jsonReply(202, { id: job.id });
    } finally {
      // Every exit gives the slot back: a refusal, a 403, a failed write, or a
      // job `accept` queued — which is counted in `waiting` from then on.
      this.queueSlots.delete(job.id);
    }
  }

  /** Take one queue slot, or answer false when the cap is already spent. The
   *  held slots are counted with `waiting`, so the cap cannot be crossed while
   *  a `create` is still writing folders or asking for consent. */
  private takeQueueSlot(jobId: string, limit: number): boolean {
    if (this.waiting.length + this.queueSlots.size >= limit) return false;
    this.queueSlots.add(jobId);
    return true;
  }

  async status(id: string): Promise<MediaReply> {
    const record = await this.recordFor(id);
    return record ? jsonReply(200, statusOf(record)) : jsonReply(404, { error: `no job ${id}` });
  }

  /** This window's own answer for a job it owns (its disk write may still be in
   *  flight), or the folder's record for any other job. */
  private async recordFor(id: string): Promise<JobRecord | undefined> {
    const job = this.active.get(id);
    return job ? recordOf(job) : readRecord(path.join(this.deps.root, id));
  }

  async file(id: string, name: string): Promise<MediaReply> {
    const dir = path.join(this.deps.root, id);
    const record = await this.recordFor(id);
    if (!record) return jsonReply(404, { error: `no job ${id}` });
    // A file is fetchable only once the job is done, and only by a name the job
    // listed: nothing else in the folder is reachable from the laptop.
    const listed = (record.files ?? []).find((entry) => entry.name === name);
    const absolute = listed ? path.resolve(dir, ...listed.path.split(/[\\/]/u)) : '';
    if (record.state !== 'done' || !listed || !isPathInside(dir, absolute)) {
      return jsonReply(404, { error: `job ${id} has no finished file ${name}` });
    }
    return {
      status: 200,
      file: { stream: createReadStream(absolute), contentType: mimeOf(listed.name) },
    };
  }

  async cancel(id: string): Promise<MediaReply> {
    const job = this.active.get(id);
    if (job) {
      this.waiting = this.waiting.filter((entry) => entry !== job);
      if (!job.terminal) {
        job.controller.abort();
        this.finish(job, 'failed', 'cancelled');
      }
      return jsonReply(200, { state: job.state });
    }
    // Not in this window's memory: either it never existed, or the window that
    // owned it is gone — and then marking it is the whole of cancelling it.
    const dir = path.join(this.deps.root, id);
    const record = await readRecord(dir);
    if (!record) return jsonReply(404, { error: `no job ${id}` });
    if (record.state === 'queued' || record.state === 'running') {
      await writeFileRecord(dir, {
        ...record,
        state: 'failed',
        error: 'cancelled',
        ended_at: this.now(),
      });
      return jsonReply(200, { state: 'failed' });
    }
    return jsonReply(200, { state: record.state });
  }

  // ── Accepting and running one job ─────────────────────────────────────────

  /** Write the job's folders, its inputs and its `job.json`, then queue it; a
   *  media block switched off during the write answers 404 instead of queueing. */
  private async accept(job: Job, request: RemoteMediaJobRequest): Promise<MediaReply | undefined> {
    // Both folders are made inside the guard: a failure on either one must leave
    // nothing of this job behind, and the first folder is already on disk when
    // the second is attempted.
    try {
      await fs.mkdir(job.outDir, { recursive: true });
      await fs.mkdir(job.inputsDir, { recursive: true });
      for (const input of request.inputs ?? []) {
        await fs.writeFile(
          path.join(job.inputsDir, input.name),
          Buffer.from(input.base64, 'base64'),
        );
      }
      await writeFileRecord(job.dir, recordOf(job));
      // The job is claimed only once its record is on disk: the job ahead of it
      // can finish during the write above, and `pump` would then start this one
      // before it has a record — and the failed write below removes its folder
      // from under a job that is already running. The slot is held until here,
      // so the cap still counts this job exactly once.
      this.active.set(job.id, job);
      this.waiting.push(job);
      this.queueSlots.delete(job.id);
      if (this.disposed) {
        // The window closed while the folders and the record were being written:
        // nothing will pump this job, so it takes the failed write's path.
        throw new Error(DISPOSED);
      }
      if (!this.deps.getConfig().cloud_relay?.media?.enabled) {
        // The block was switched off during the write: the job is claimed for
        // one moment and then taken back out, and the laptop gets the answer a
        // create arriving after the switch would.
        await this.release(job);
        return jsonReply(404, { error: REMOTE_MEDIA_TEXT.off });
      }
    } catch (error) {
      await this.release(job);
      throw error;
    }
    this.pump();
    return undefined;
  }

  /** Take a claimed job back out. A job whose folders or record never landed is
   *  not a job: the sweep reads a folder with no `job.json` as corrupt, and this
   *  window would go on claiming an id in `active` that never runs. The claim
   *  goes and the folder goes with it, so the refusal is as clean as a 403. */
  private release(job: Job): Promise<void> {
    this.active.delete(job.id);
    this.waiting = this.waiting.filter((entry) => entry !== job);
    return fs
      .rm(job.dir, { recursive: true, force: true })
      .catch((err: unknown) =>
        log.warn(`remote media job ${job.id}: removing its folder failed: ${errText(err)}`),
      );
  }

  private pump(): void {
    if (this.running || this.disposed) return;
    const next = this.waiting.shift();
    if (!next) return;
    this.running = next;
    logDetachedRejection(this.run(next), 'media: run a remote media job');
  }

  /** One job at a time: the desktop has one GPU, and two renders on it lie. */
  private async run(job: Job): Promise<void> {
    job.state = 'running';
    // A record that cannot be written is not the render's failure, but it must
    // not escape as an unhandled rejection: the terminal write is what matters.
    await writeFileRecord(job.dir, recordOf(job)).catch((err: unknown) =>
      log.warn(`remote media job ${job.id}: ${errText(err)}`),
    );
    const tool = jobToolFor(this.deps, job, (absolute) => job.delivered.add(absolute));
    const context = {
      beforeMutate: (): void => undefined,
      abortSignal: job.controller.signal,
      conversationId: `remote-media:${job.id}`,
    };
    try {
      const result = await tool.handler(job.args, context);
      // A cancel or a disable already settled this job; its files stay listed.
      if (job.terminal) return;
      job.result = desktopPathsToNames(toolResultText(result), job.dir).slice(0, MAX_RESULT_CHARS);
      job.files = await this.listFiles(job);
      this.finish(job, 'done');
    } catch (error) {
      if (job.terminal) return;
      this.finish(
        job,
        'failed',
        job.controller.signal.aborted ? 'cancelled' : `the render failed: ${errText(error)}`,
      );
    } finally {
      this.running = undefined;
      this.pump();
    }
  }

  private finish(job: Job, state: JobState, error?: string): void {
    job.state = state;
    job.error = error;
    job.terminal = true;
    // The TTL runs from the end, not from the start: a job that waited most of
    // the TTL in the queue would have its files swept the moment it settled,
    // because the record carried no `ended_at` at all (only the cancel and the
    // dead-owner sweep stamped one).
    job.endedAt = this.now();
    void writeFileRecord(job.dir, recordOf(job)).catch((err: unknown) =>
      log.warn(`remote media job ${job.id}: ${errText(err)}`),
    );
  }

  /** The files the job delivered: listed, and only these, are fetchable. */
  private async listFiles(job: Job): Promise<StoredFile[]> {
    const stored: StoredFile[] = [];
    for (const absolute of job.delivered) {
      const inside = path.relative(job.dir, absolute);
      if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) continue;
      try {
        const stat = await fs.stat(absolute);
        if (!stat.isFile()) continue;
        const name = path.basename(absolute);
        // One name, one file: a second file behind it is unreachable by name,
        // so it is left out rather than shadowing the first.
        if (stored.some((entry) => entry.name === name)) continue;
        stored.push({ name, bytes: stat.size, kind: kindOf(name), path: inside });
      } catch (error) {
        // A file the tool stopped writing is not listed, so it stays unservable.
        const code = errorCode(error);
        if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM')
          log.warn(`remote media job ${job.id}: stat of ${absolute} failed: ${errText(error)}`);
      }
    }
    return stored;
  }

  // ── Standing consent ──────────────────────────────────────────────────────

  /**
   * What the owner has agreed to, for this call.
   *
   * The approval gate lives in the sidebar, so a direct `handler()` call never
   * reaches it: this file calls `tool.approval(args)` itself and treats the
   * `cloud_relay.media` listing as the standing consent that replaces the card.
   */
  private async consentFor(
    tool: RemoteMediaTool,
    args: Record<string, unknown>,
    instance: RegisteredTool,
  ): Promise<Consent | undefined> {
    const media = this.deps.getConfig().cloud_relay?.media;
    if (!media) return undefined;
    if (tool === 'upscale_image') {
      return {
        name: 'upscale_image',
        list: 'upscale',
        listed: media.upscale,
        required: true,
        detail: 'The configured local ESRGAN upscale',
      };
    }
    const image = this.deps.getConfig().image_generation;
    if (!image) return undefined;
    const backend = pickBackend(image, args['backend']);
    if (!backend) return undefined;
    // A paid provider bills the desktop's key, so it is served only by name,
    // even when the tool's own gate calls the call harmless.
    const approval = await instance.approval?.(args);
    return {
      name: backend.name,
      list: 'image_backends',
      listed: media.image_backends.includes(backend.name),
      required: approval?.dangerous === true || backend.provider !== 'sdcpp',
      detail: approval?.detail ?? `${backend.name} (${backendCostTag(backend)})`,
    };
  }

  private now = (): number => this.deps.now?.() ?? Date.now();

  /**
   * Is the window that wrote this record still the one behind its pid? A pid
   * alone is not proof: Windows recycles pids, and after a reboot — the normal
   * way a window dies and the machine comes back — the recorded pid belongs to
   * an unrelated process, so the job read as alive forever and its folder, its
   * files and the laptop's poller outlived the TTL (BL-095). The record's pid
   * plus the owner's process start time is the pair that answers it; a record
   * from before the pair existed is treated as alive, because unprovable death
   * must never call a live job lost.
   */
  private async ownerIsAlive(record: JobRecord): Promise<boolean> {
    try {
      return await isHostAliveAsync({
        pid: record.pid,
        // A record from before the pair existed says "unknown", which the mesh
        // rule answers as alive; a dead pid is still caught, because the pid
        // check runs before this one.
        startedAt: record.owner_started_at ?? START_TIME_UNKNOWN,
      });
    } catch (error) {
      log.warn(
        `[remote-media] could not verify the owner of job "${record.id}": ${errText(error)}`,
      );
      return true;
    }
  }

  /**
   * The plan's ledger sweep: a folder with a corrupt or missing `job.json` is
   * deleted, a finished job past `job_ttl_minutes` is deleted, and a job its
   * dead window left behind is failed. Runs at start and every 10 minutes.
   */
  async runSweep(): Promise<{ deleted: number; failed: number }> {
    const ttl = (this.deps.getConfig().cloud_relay?.media?.job_ttl_minutes ?? 60) * 60_000;
    const now = this.now();
    let deleted = 0;
    let failed = 0;
    let entries: string[];
    try {
      entries = await fs.readdir(this.deps.root);
    } catch {
      return { deleted, failed };
    }
    for (const entry of entries) {
      const dir = path.join(this.deps.root, entry);
      // A `create` still in flight has made its folders but not its record: this
      // folder is unfinished, not corrupt, and deleting it would turn that
      // create into an error. Its id is a held queue slot until the record lands.
      if (this.queueSlots.has(entry)) continue;
      const record = await readRecord(dir);
      if (!record) {
        // Another window's `create` may be writing this folder right now, and
        // the held-slot check above only knows this window's creates. A folder
        // younger than the grace period is in flight, not a corrupt leftover.
        const stat = await fs.stat(dir).catch(() => undefined);
        if (stat && now - stat.mtimeMs < RECORDLESS_GRACE_MS) continue;
        await fs.rm(dir, { recursive: true, force: true });
        deleted += 1;
        continue;
      }
      // A job this window is still running is never swept; one it has finished
      // is, so its folder and its memory cannot outlive the TTL.
      const owned = this.active.get(record.id);
      if (owned && !owned.terminal) continue;
      if (record.state === 'queued' || record.state === 'running') {
        if (!(await this.ownerIsAlive(record))) {
          await writeFileRecord(dir, {
            ...record,
            state: 'failed',
            error: 'desktop window closed',
            ended_at: now,
          });
          failed += 1;
        }
        continue;
      }
      if (now - (record.ended_at ?? record.created_at) >= ttl) {
        await fs.rm(dir, { recursive: true, force: true });
        if (owned) this.active.delete(record.id);
        deleted += 1;
      }
    }
    return { deleted, failed };
  }
}
