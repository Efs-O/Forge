import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';

vi.mock('vscode', () => ({
  workspace: { workspaceFolders: undefined },
  commands: { executeCommand: vi.fn() },
  Uri: { file: (fsPath: string) => ({ fsPath }) },
  ViewColumn: { Beside: -2 },
  window: {
    createOutputChannel: () => ({ appendLine: vi.fn(), show: vi.fn(), dispose: vi.fn() }),
  },
}));

/**
 * The record write a test can make fail. `accept` puts the job in `active` and
 * `waiting` before it writes `job.json`, so a throw there used to leave this
 * window claiming an id that had no record on disk and no folder left to read
 * one back from.
 */
const recordWrites = vi.hoisted(() => ({
  failWith: undefined as Error | undefined,
  ids: [] as string[],
  /** The ids of the queued-state writes alone: the ones `accept` makes. */
  queued: [] as string[],
  /** Hold the queued write until `gate` settles, so a create can be interrupted
   *  between its folders and its record. */
  holdQueued: false,
  gate: undefined as Promise<void> | undefined,
}));
vi.mock('../../src/media/remoteMediaJobStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/media/remoteMediaJobStore')>();
  const writeFileRecord = (async (dir: string, record: JobRecord) => {
    recordWrites.ids.push(record.id);
    if (record.state !== 'queued') return actual.writeFileRecord(dir, record);
    recordWrites.queued.push(record.id);
    if (recordWrites.holdQueued && recordWrites.gate) await recordWrites.gate;
    if (recordWrites.failWith !== undefined) throw recordWrites.failWith;
    return actual.writeFileRecord(dir, record);
  }) as typeof actual.writeFileRecord;
  return { ...actual, writeFileRecord };
});

/**
 * The folder write a test can make fail, by the name of the folder it makes.
 * `accept` used to run both of its `mkdir` calls before the cleanup, so a
 * failure on the second left the first one's folder on disk and the job still
 * claimed in memory.
 */
const mkdirFault = vi.hoisted(() => ({ suffix: undefined as string | undefined }));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  const mkdir = (async (target: fs.PathLike, options?: fs.MakeDirectoryOptions | null) => {
    if (mkdirFault.suffix !== undefined && String(target).endsWith(mkdirFault.suffix)) {
      throw Object.assign(new Error('EPERM: operation not permitted, mkdir'), {
        code: 'EPERM',
      });
    }
    return actual.mkdir(target, options);
  }) as typeof actual.mkdir;
  return { ...actual, mkdir };
});

import type { ForgeConfig } from '../../src/config/types';
import type { GpuInfo } from '../../src/system/systemProbes';
import type { FfmpegTools } from '../../src/tools/ffmpegLocate';
import type { UpscaleRun, UpscaleRunResult } from '../../src/tools/imageGeneration/upscaleRunner';
import { makeGenerateImageTool } from '../../src/tools/imageGeneration/generateImageTool';
import { UserNotificationService } from '../../src/sidebar/UserNotificationService';
import { isProcessAlive } from '../../src/util/processLiveness';
import { Job, recordOf, type JobRecord } from '../../src/media/remoteMediaJobStore';
import { getHostIdentity } from '../../src/agentMesh/state/hostIdentity';
import { REMOTE_MEDIA_TEXT } from '../../src/media/remoteMediaContract';
import { RemoteMediaJobs } from '../../src/media/remoteMediaJobs';
import type { MediaReply } from '../../src/media/remoteMediaRoutes';
import type { RemoteMediaJobRequest } from '../../src/media/remoteMediaContract';

/**
 * The desktop job runner: the plan's ledger sweep, the standing-consent gate,
 * the path rules, the queue and the cancel. Nothing here needs a GPU or a
 * network key — the render itself is injected.
 */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A render held until `pending` settles, that stops on its abort as the real
 *  cloud client does. A fake that ignored the abort went on to write its PNG
 *  after the teardown had removed the store, and the folder came back as a
 *  temp leak (full CI, 2026-11-18). */
function heldRender(pending: Promise<void>) {
  return async (request: { signal?: AbortSignal }): Promise<{ bytes: Buffer; mime: string }> => {
    const signal = request.signal;
    await Promise.race([
      pending,
      new Promise<void>((resolve) =>
        signal?.addEventListener('abort', () => resolve(), { once: true }),
      ),
    ]);
    signal?.throwIfAborted();
    return { bytes: PNG, mime: 'image/png' };
  };
}
const TOOLS: FfmpegTools = { ffmpeg: '/bin/ffmpeg', ffprobe: '/bin/ffprobe' };
const UPSCALE = {
  binary: 'V:/models/sd-cli.exe',
  model: 'V:/models/ESRGAN/4x_foolhardy_Remacri.pth',
  cuda_device: 0,
  timeout_ms: 300_000,
  min_free_vram_mb: 1_500,
  max_input_edge_px: 2_048,
};

let root: string;
let jobs: RemoteMediaJobs | undefined;

function pngFile(name: string, width = 900, height = 1_600): Buffer {
  const header = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  void name;
  return Buffer.concat([header, Buffer.alloc(64)]);
}

function config(
  media: Partial<NonNullable<ForgeConfig['cloud_relay']>['media']> = {},
  withUpscale = true,
): ForgeConfig {
  return {
    image_generation: {
      backends: [
        {
          name: 'grok-imagine',
          provider: 'openai',
          model: 'grok-imagine-image-2.0',
          api_key_secret: 'image-key',
          confirm_each: true,
        },
        {
          name: 'local-sdcpp',
          provider: 'sdcpp',
          binary: 'V:/sd/sd-server.exe',
          diffusion_model: 'V:/models/qwen.gguf',
          text_encoder: 'V:/models/text.gguf',
          vae: 'V:/models/vae.gguf',
          cuda_device: 0,
          text_encoder_on_cpu: false,
          auto_fit: true,
          confirm_on_start: false,
          confirm_each: false,
          extra_args: [],
          media_gpu_lease_enabled: false,
          defaults: { width: 1024, height: 1024, steps: 20, cfg_scale: 2, sampler: 'euler_a' },
        },
      ],
      output_dir: 'generated-images',
      ...(withUpscale ? { upscale: UPSCALE } : {}),
    },
    cloud_relay: {
      enabled: true,
      port: 8797,
      max_body_mb: 32,
      models: [],
      media: {
        enabled: true,
        image_backends: [],
        upscale: false,
        video_engines: [],
        music_engines: [],
        queue_limit: 2,
        job_ttl_minutes: 60,
        ...media,
      },
    },
  } as unknown as ForgeConfig;
}

function gpu(freeMb: number): GpuInfo[] {
  return [
    {
      index: 0,
      name: 'NVIDIA GeForce RTX 3060',
      memoryUsedMb: 12_288 - freeMb,
      memoryTotalMb: 12_288,
      utilizationPercent: null,
      temperatureC: null,
    },
  ];
}

interface Rig {
  jobs: RemoteMediaJobs;
  generate: ReturnType<typeof vi.fn>;
  generateLocal: ReturnType<typeof vi.fn>;
  run: ReturnType<typeof vi.fn>;
  directory: string;
}

function rig(
  media: Partial<NonNullable<ForgeConfig['cloud_relay']>['media']> = {},
  options: {
    generate?: (request: { signal?: AbortSignal }) => Promise<unknown>;
    now?: () => number;
  } = {},
): Rig {
  const generate = vi.fn(options.generate ?? (async () => ({ bytes: PNG, mime: 'image/png' })));
  const generateLocal = vi.fn(async () => ({
    bytes: PNG,
    mime: 'image/png',
    width: 1024,
    height: 1024,
    seed: 1,
    mode: 'txt2img',
  }));
  const run = vi.fn(async (spawn: { args: string[] }): Promise<UpscaleRunResult> => {
    await fs.promises.writeFile(spawn.args[spawn.args.length - 1]!, pngFile('out'));
    return { ok: true, exitCode: 0, stderr: '', processGone: true, pid: 4242 };
  }) as unknown as ReturnType<typeof vi.fn>;
  const directory = path.join(root, 'store');
  jobs = new RemoteMediaJobs({
    getConfig: () => config(media),
    root: directory,
    secrets: undefined,
    sdServers: () => new Map(),
    now: options.now,
    imageDeps: { generate: generate as never, generateLocal: generateLocal as never },
    upscaleDeps: {
      run: run as unknown as UpscaleRun,
      probe: async () => gpu(8_000),
      ffmpegTools: TOOLS,
      probeImage: (async () => ({
        code: 0,
        stdout: JSON.stringify({ streams: [{ width: 900, height: 1_600 }] }),
        stderr: '',
      })) as never,
    },
  });
  return { jobs, generate, generateLocal, run, directory };
}

function request(
  overrides: Partial<RemoteMediaJobRequest> & { tool: RemoteMediaJobRequest['tool'] },
): RemoteMediaJobRequest {
  return { client: 'laptop', args: {}, ...overrides } as RemoteMediaJobRequest;
}

async function errorOf(reply: MediaReply): Promise<string> {
  if (!('json' in reply)) throw new Error('expected JSON media reply');
  return (reply.json as { error: string }).error;
}

async function bodyOf(reply: MediaReply): Promise<Record<string, unknown>> {
  if (!('json' in reply)) throw new Error('expected JSON media reply');
  return reply.json as Record<string, unknown>;
}

async function until(read: () => Promise<boolean>, what = 'the job to settle'): Promise<void> {
  // real process: the job runs as a real child, so this is a deadline poll on
  // its observable state, bounded at the same 4 s the hand-written loop gave it.
  try {
    await vi.waitFor(async () => expect(await read()).toBe(true), { timeout: 4_000 });
  } catch (error) {
    throw new Error(`timed out waiting for ${what}`, { cause: error });
  }
}

async function stateOf(runner: RemoteMediaJobs, id: string): Promise<Record<string, unknown>> {
  return await bodyOf(await runner.status(id));
}

beforeEach(async () => {
  const made = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'forge-remote-media-'));
  root = await fs.promises.realpath(made);
});

afterEach(async () => {
  jobs?.dispose();
  jobs = undefined;
  recordWrites.failWith = undefined;
  recordWrites.ids = [];
  recordWrites.queued = [];
  recordWrites.holdQueued = false;
  recordWrites.gate = undefined;
  mkdirFault.suffix = undefined;
  // Retries: a cancelled job's child can still hold its store folder for a moment,
  // and Windows answers EBUSY until it lets go (seen in a full CI run).
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('remote media jobs: the ledger sweep', () => {
  it('deletes a corrupt or missing job.json, a finished job past its TTL, and fails a dead owner', async () => {
    const now = 1_700_000_000_000;
    const { jobs: runner, directory } = rig({}, { now: () => now });
    await fs.promises.mkdir(directory, { recursive: true });
    // Aged past the grace period: these folders stand for leftovers an earlier
    // window left behind, not for a create this window is still writing.
    const aged = async (dir: string): Promise<void> => {
      const stamp = new Date(now - 5 * 60_000);
      await fs.promises.utimes(dir, stamp, stamp);
    };
    const write = async (id: string, text: string): Promise<string> => {
      const dir = path.join(directory, id);
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(path.join(dir, 'job.json'), text);
      await aged(dir);
      return dir;
    };
    const record = (id: string, state: string, extra: Record<string, unknown>): string =>
      JSON.stringify({
        id,
        tool: 'generate_image',
        client: 'laptop',
        state,
        pid: process.pid,
        started_at: now - 60_000,
        created_at: now - 60_000,
        ...extra,
      });
    const corrupt = await write('corrupt0000', '{ "state": ');
    const missing = path.join(directory, 'missing00000');
    await fs.promises.mkdir(missing, { recursive: true });
    await fs.promises.writeFile(path.join(missing, 'stray.png'), 'x');
    await aged(missing);
    const finished = await write(
      'finished00',
      record('finished00', 'done', { ended_at: now - 61 * 60_000, files: [] }),
    );
    const dead = spawnSync(process.execPath, ['-e', '0'])?.pid ?? 0;
    expect(isProcessAlive(dead)).toBe(false);
    const abandoned = await write('abandoned0', record('abandoned0', 'queued', { pid: dead }));
    const live = await write('live000000', record('live000000', 'running', {}));

    expect(await runner.runSweep()).toEqual({ deleted: 3, failed: 1 });
    expect(fs.existsSync(corrupt)).toBe(false);
    expect(fs.existsSync(missing)).toBe(false);
    expect(fs.existsSync(finished)).toBe(false);
    expect(fs.existsSync(abandoned)).toBe(true);
    expect(fs.existsSync(live)).toBe(true);
    expect(
      JSON.parse(await fs.promises.readFile(path.join(abandoned, 'job.json'), 'utf8')),
    ).toEqual(
      expect.objectContaining({
        state: 'failed',
        error: 'desktop window closed',
        ended_at: now,
      }),
    );
    expect(JSON.parse(await fs.promises.readFile(path.join(live, 'job.json'), 'utf8')).state).toBe(
      'running',
    );
  });

  it('sweeps a finished job by the time it ended, not the time it was created', async () => {
    // The record carried no `ended_at` for a job that settled on its own, so the
    // TTL was measured from `created_at`: a job that waited in the queue had its
    // folder deleted the moment it finished.
    const base = Date.now();
    let clock = base;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const { jobs: runner, directory } = rig(
      { image_backends: ['grok-imagine'], queue_limit: 2, job_ttl_minutes: 1 },
      { generate: heldRender(pending), now: () => clock },
    );
    const running = await runner.create(
      request({ tool: 'generate_image', args: { prompt: 'one' } }),
    );
    const queued = await runner.create(
      request({ tool: 'generate_image', args: { prompt: 'two' } }),
    );
    expect(running.status).toBe(202);
    expect(queued.status).toBe(202);
    const queuedId = (await bodyOf(queued)).id as string;
    await until(async () => (await stateOf(runner, queuedId)).state === 'queued');
    // Ninety seconds of queue wait against a one-minute TTL: past it counted
    // from `created_at`, and only just finished counted from `ended_at`.
    clock += 90_000;
    release();
    const dir = path.join(directory, queuedId);
    const written = async (): Promise<Record<string, unknown>> => {
      const text = (await fs.promises.readFile(path.join(dir, 'job.json'), 'utf8')) as string;
      return JSON.parse(text) as Record<string, unknown>;
    };
    await until(async () => typeof (await written()).ended_at === 'number', 'the job to end');
    expect(await runner.runSweep()).toEqual({ deleted: 0, failed: 0 });
    expect(fs.existsSync(dir)).toBe(true);
    // The end is the injected clock's, not `Date.now()`: this window's own clock
    // is still at `base`, ninety seconds behind.
    expect(await written()).toEqual(
      expect.objectContaining({ ended_at: base + 90_000, state: 'done' }),
    );
    clock += 60_000;
    expect(await runner.runSweep()).toEqual({ deleted: 2, failed: 0 });
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('leaves a folder whose create is still writing its record alone', async () => {
    let release!: () => void;
    const recordGate = new Promise<void>((resolve) => (release = resolve));
    recordWrites.holdQueued = true;
    recordWrites.gate = recordGate;
    const { jobs: runner, directory } = rig({ image_backends: ['grok-imagine'] });
    const created = runner.create(request({ tool: 'generate_image', args: { prompt: 'a cat' } }));
    await until(
      async () => recordWrites.queued.length === 1,
      'the create to reach its record write',
    );
    const id = recordWrites.ids[0]!;
    // The folders are on disk and `job.json` is not yet, and they are aged past
    // the grace period so only the held-slot check can save them: a folder this
    // window is still writing must survive a sweep of its own window.
    const stale = new Date(Date.now() - 5 * 60_000);
    await fs.promises.utimes(path.join(directory, id), stale, stale);
    expect(fs.existsSync(path.join(directory, id))).toBe(true);
    expect(await runner.runSweep()).toEqual({ deleted: 0, failed: 0 });
    expect(fs.existsSync(path.join(directory, id))).toBe(true);
    release();
    expect((await created).status).toBe(202);
    await until(async () => (await stateOf(runner, id)).state === 'done', 'the job to finish');
  });

  it('spares a record-less folder another window is still writing', async () => {
    const now = 1_700_000_000_000;
    const { jobs: runner, directory } = rig({}, { now: () => now });
    await fs.promises.mkdir(directory, { recursive: true });
    const folder = async (id: string, ageMs: number): Promise<string> => {
      const dir = path.join(directory, id);
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(path.join(dir, 'stray.png'), 'x');
      const stamp = new Date(now - ageMs);
      await fs.promises.utimes(dir, stamp, stamp);
      return dir;
    };
    const young = await folder('young0000', 0);
    const old = await folder('old000000', 5 * 60_000);
    // The media root is shared by every window, so a different window's create
    // can be writing `young` right now: it has no `job.json` yet and this
    // window holds no queue slot for it. An older folder is still a corrupt
    // leftover, and the sweep removes it as it always has.
    expect(await runner.runSweep()).toEqual({ deleted: 1, failed: 0 });
    expect(fs.existsSync(young)).toBe(true);
    expect(fs.existsSync(old)).toBe(false);
  });

  it('fails a queued job whose owner pid was recycled by another process', async () => {
    const now = 1_700_000_000_000;
    const { jobs: runner, directory } = rig({}, { now: () => now });
    // A live process that is not this window. After a reboot — the normal way a
    // window dies and the machine comes back — the recorded pid belongs to
    // somebody else's process, and `isProcessAlive` alone then reads the owner
    // as still here, so the job, its folder and the laptop's poller lived on
    // past the TTL (BL-095).
    const foreign = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    if (foreign.pid === undefined) throw new Error('the spawned child reported no pid');
    const foreignPid = foreign.pid;
    try {
      await vi.waitFor(() => expect(isProcessAlive(foreignPid)).toBe(true), { timeout: 5_000 });
      const dir = path.join(directory, 'recycled0');
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(
        path.join(dir, 'job.json'),
        JSON.stringify({
          id: 'recycled0',
          tool: 'generate_image',
          client: 'laptop',
          state: 'queued',
          pid: foreignPid,
          owner_started_at: 1_000, // nowhere near when that process started
          started_at: now - 60_000,
          created_at: now - 60_000,
        }),
      );
      // A second job on the same recycled pid, written before the pair existed:
      // death cannot be proven for it, so the sweep must leave it alone. This is
      // the production answer for a missing start time — the injected fake in the
      // other test cannot prove it.
      const oldDir = path.join(directory, 'prefix000');
      await fs.promises.mkdir(oldDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(oldDir, 'job.json'),
        JSON.stringify({
          id: 'prefix000',
          tool: 'generate_image',
          client: 'laptop',
          state: 'queued',
          pid: foreignPid,
          started_at: now - 60_000,
          created_at: now - 60_000,
        }),
      );
      expect(await runner.runSweep()).toEqual({ deleted: 0, failed: 1 });
      const swept = JSON.parse(
        await fs.promises.readFile(path.join(dir, 'job.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(swept.state).toBe('failed');
      expect(swept.error).toBe('desktop window closed');
      expect(
        JSON.parse(await fs.promises.readFile(path.join(oldDir, 'job.json'), 'utf8')).state,
      ).toBe('queued');
    } finally {
      foreign.kill();
    }
  }, 30_000);

  it('writes the owner pair from the clock the liveness check reads', () => {
    // The sweep compares the record's start time against the OS start time of
    // the recorded pid (BL-095), so both halves come from `getHostIdentity`.
    // Recording a call-time `Date.now()` instead is the mistake
    // `hostIdentity.ts:144-155` names: a reader that CAN ask the OS sees a gap
    // wider than `START_TIME_TOLERANCE_MS` and calls a live process recycled,
    // which is how a live window's lock once got stolen.
    const record = recordOf(new Job('pairjob000', 'generate_image', 'laptop', {}, 'unused-root'));
    expect(record.pid).toBe(process.pid);
    expect(record.owner_started_at).toBe(getHostIdentity().startedAt);
  });

  it('asks the owner pair for every left-behind job, and never guesses on an old record', async () => {
    const now = 1_700_000_000_000;
    const { jobs: runner, directory } = rig({}, { now: () => now });
    const write = async (id: string, extra: Record<string, unknown>): Promise<string> => {
      const dir = path.join(directory, id);
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(
        path.join(dir, 'job.json'),
        JSON.stringify({
          id,
          tool: 'generate_image',
          client: 'laptop',
          state: 'running',
          pid: process.pid,
          started_at: now - 60_000,
          created_at: now - 60_000,
          ...extra,
        }),
      );
      return dir;
    };
    // This window's own pid with its own start time: alive, so the job stays.
    const paired = await write('pairedjob0', { owner_started_at: getHostIdentity().startedAt });
    // The same pid, written before the pair existed: death cannot be proven, so
    // the sweep leaves it alone rather than guessing.
    const old = await write('oldrecord0', {});
    // A pid that is not alive: dead, whatever the start time claims.
    const dead = spawnSync(process.execPath, ['-e', '0'])?.pid ?? 0;
    expect(isProcessAlive(dead)).toBe(false);
    const gone = await write('deadpid000', { pid: dead, owner_started_at: now - 120_000 });

    expect(await runner.runSweep()).toEqual({ deleted: 0, failed: 1 });
    expect(JSON.parse(await fs.promises.readFile(path.join(gone, 'job.json'), 'utf8')).state).toBe(
      'failed',
    );
    expect(
      JSON.parse(await fs.promises.readFile(path.join(paired, 'job.json'), 'utf8')).state,
    ).toBe('running');
    expect(JSON.parse(await fs.promises.readFile(path.join(old, 'job.json'), 'utf8')).state).toBe(
      'running',
    );
  });
});

describe('remote media jobs: the standing-consent gate', () => {
  it('refuses a dangerous unlisted backend with the whole text, and spawns nothing', async () => {
    const { jobs: runner, generate, generateLocal, directory } = rig({ image_backends: [] });
    const probe = makeGenerateImageTool({
      getConfig: () => config(),
      secrets: undefined,
      notifications: new UserNotificationService(),
    });
    const detail =
      (await probe.approval?.({ prompt: 'a cat', backend: 'grok-imagine' }))?.detail ?? '';
    expect(detail).toContain('billed per image');

    const reply = await runner.create(
      request({ tool: 'generate_image', args: { prompt: 'a cat', backend: 'grok-imagine' } }),
    );
    expect(reply.status).toBe(403);
    expect(await errorOf(reply)).toBe(
      REMOTE_MEDIA_TEXT.notListed(detail, 'grok-imagine', 'image_backends'),
    );
    // The refusal quotes the card's headline, never the prompt it was built from.
    expect(await errorOf(reply)).not.toContain('a cat');
    expect(generate).not.toHaveBeenCalled();
    expect(generateLocal).not.toHaveBeenCalled();
    expect(fs.existsSync(directory)).toBe(false);
  });

  it('refuses an upscale when cloud_relay.media.upscale is false', async () => {
    const { jobs: runner, run } = rig({ upscale: false });
    const reply = await runner.create(
      request({
        tool: 'upscale_image',
        args: { path: 'cat.png' },
        inputs: [{ arg: 'path', name: 'cat.png', base64: pngFile('cat').toString('base64') }],
      }),
    );
    expect(reply.status).toBe(403);
    expect(await errorOf(reply)).toBe(
      "Not run: The configured local ESRGAN upscale is not allowed from the laptop. Add upscale_image to cloud_relay.media.upscale in the desktop's policy.yaml to allow it.",
    );
    expect(run).not.toHaveBeenCalled();
  });

  it('runs a listed paid backend, saves under the job out/, and opens no editor tab', async () => {
    vi.mocked(vscode.commands.executeCommand).mockClear();
    const { jobs: runner, directory } = rig({ image_backends: ['grok-imagine', 'local-sdcpp'] });
    const paid = await runner.create(
      request({ tool: 'generate_image', args: { prompt: 'a cat', path: 'cat.png' } }),
    );
    expect(paid.status).toBe(202);
    const id = (await bodyOf(paid)).id as string;
    await until(async () => (await stateOf(runner, id)).state === 'done', 'the render to finish');
    expect(fs.existsSync(path.join(directory, id, 'out', 'cat.png'))).toBe(true);
    // The job's reveal stand-in: a laptop render never opens a desktop editor tab.
    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
    const status = await stateOf(runner, id);
    expect(status.files).toEqual([{ name: 'cat.png', bytes: expect.any(Number), kind: 'image' }]);
    expect(typeof status.result).toBe('string');
    expect((await runner.file(id, 'cat.png')).status).toBe(200);
  });
});

describe('remote media jobs: the result text', () => {
  it('names the file, not the desktop folder, in the text the laptop is sent', async () => {
    const { jobs: runner, directory } = rig({ image_backends: ['grok-imagine'] });
    const accepted = await runner.create(
      request({ tool: 'generate_image', args: { prompt: 'a cat', path: 'cat.png' } }),
    );
    const id = (await bodyOf(accepted)).id as string;
    await until(async () => (await stateOf(runner, id)).state === 'done', 'the render to finish');
    // The path the desktop tool wrote its own text with: proof the job really did
    // name a folder the laptop cannot read, and this test is not vacuous.
    const desktopPath = path.join(directory, id, 'out', 'cat.png').split(path.sep).join('/');
    expect(desktopPath).toContain('out/cat.png');
    const status = await stateOf(runner, id);
    // The desktop tool's own words, kept whole — the size, the backend, the
    // delivery, the billing — with its path reduced to the bare name the laptop
    // fetches the file by.
    expect(String(status.result)).toBe(
      'Generated image saved to cat.png (image/png, 8 bytes) with backend grok-imagine.\n' +
        'No remote chat is watching this turn, so the image was not queued to a phone. ' +
        'It is still on disk at cat.png — give the user that path instead of sending it.\n' +
        'This was a paid openai API call, billed per image.\n' +
        'To inspect it, call view_image on that path.',
    );
    expect(String(status.result)).not.toContain(desktopPath);
    // The same text is what the job's folder carries for any other window. The
    // terminal write is not awaited (`finish` fires it), so poll until it lands.
    let written: { result?: string } = {};
    await until(async () => {
      written = JSON.parse(
        (await fs.promises.readFile(path.join(directory, id, 'job.json'), 'utf8')) as string,
      ) as { result?: string };
      return typeof written.result === 'string';
    }, 'the finished record to reach disk');
    expect(String(status.result)).toBe(String(written.result));
  });
});

describe('remote media jobs: the path rules', () => {
  const refused: Array<[string, RemoteMediaJobRequest, string]> = [
    [
      'an absolute desktop path',
      request({
        tool: 'upscale_image',
        args: { path: 'C:/Users/x/secret.png' },
        inputs: [{ arg: 'path', name: 'secret.png', base64: PNG.toString('base64') }],
      }),
      REMOTE_MEDIA_TEXT.pathRefused('path'),
    ],
    [
      'a traversal out of the job',
      request({ tool: 'upscale_image', args: { path: '../../policy.yaml' } }),
      REMOTE_MEDIA_TEXT.pathRefused('path'),
    ],
    [
      'an output above the job folder',
      request({ tool: 'generate_image', args: { prompt: 'a cat', path: '../escape.png' } }),
      REMOTE_MEDIA_TEXT.outputRefused('path'),
    ],
    [
      'an absolute output',
      request({ tool: 'generate_image', args: { prompt: 'a cat', path: 'V:/x.png' } }),
      REMOTE_MEDIA_TEXT.outputRefused('path'),
    ],
    [
      'a reference that is not an uploaded input',
      request({
        tool: 'generate_image',
        args: { prompt: 'a cat', reference_paths: ['V:/models/sketch.png'] },
      }),
      REMOTE_MEDIA_TEXT.pathRefused('reference_paths'),
    ],
  ];

  it.each(refused)('refuses %s with 400 and reads no desktop file', async (_label, job, text) => {
    const {
      jobs: runner,
      generate,
      run,
      directory,
    } = rig({
      image_backends: ['grok-imagine'],
      upscale: true,
    });
    const reply = await runner.create(job);
    expect(reply.status).toBe(400);
    expect(await errorOf(reply)).toBe(text);
    expect(generate).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(fs.existsSync(directory)).toBe(false);
  });

  it('runs an allowed upscale with an uploaded input and lists the file it wrote', async () => {
    const { jobs: runner, directory } = rig({ upscale: true });
    const accepted = await runner.create(
      request({
        tool: 'upscale_image',
        args: { path: 'cat.png' },
        inputs: [{ arg: 'path', name: 'cat.png', base64: pngFile('cat').toString('base64') }],
      }),
    );
    expect(accepted.status).toBe(202);
    const id = (await bodyOf(accepted)).id as string;
    await until(async () => (await stateOf(runner, id)).state === 'done', 'the upscale to finish');
    const status = await stateOf(runner, id);
    expect(status.files).toEqual([
      { name: 'cat_x4.png', bytes: expect.any(Number), kind: 'image' },
    ]);

    const fetched = await runner.file(id, 'cat_x4.png');
    expect(fetched.status).toBe(200);
    expect(fs.existsSync(path.join(directory, id, 'inputs', 'cat.png'))).toBe(true);
    expect(fs.existsSync(path.join(directory, id, 'inputs', 'cat_x4.png'))).toBe(true);
    expect(fs.existsSync(path.join(directory, id, 'out'))).toBe(true);

    const missing = await runner.file(id, 'elsewhere.png');
    expect(missing.status).toBe(404);
  });
});

describe('remote media jobs: the queue and the cancel', () => {
  it('answers 429 with the whole text once the queue is full', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const { jobs: runner } = rig(
      { image_backends: ['grok-imagine'], queue_limit: 2 },
      {
        generate: heldRender(pending),
      },
    );
    const first = await runner.create(request({ tool: 'generate_image', args: { prompt: 'one' } }));
    expect(first.status).toBe(202);
    const second = await runner.create(
      request({ tool: 'generate_image', args: { prompt: 'two' } }),
    );
    expect(second.status).toBe(202);
    const third = await runner.create(
      request({ tool: 'generate_image', args: { prompt: 'three' } }),
    );
    expect(third.status).toBe(202);
    const fourth = await runner.create(
      request({ tool: 'generate_image', args: { prompt: 'four' } }),
    );
    expect(fourth.status).toBe(429);
    expect(await errorOf(fourth)).toBe(REMOTE_MEDIA_TEXT.queueFull(2));
    release();
    // All three, not just the first: the other two run after it, and a render
    // still writing when the test ends lands after the teardown.
    for (const accepted of [first, second, third]) {
      const id = (await bodyOf(accepted)).id as string;
      await until(async () => (await stateOf(runner, id)).state === 'done');
    }
  });

  it('holds the cap across two creates that arrive together', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const { jobs: runner, directory } = rig(
      { image_backends: ['grok-imagine'], queue_limit: 1 },
      { generate: heldRender(pending) },
    );
    // The cap is checked before the consent call and the folder writes, and both
    // are awaits: two creates started together used to both pass it and both
    // queue, so a `queue_limit` of one admitted two renders.
    const [first, second] = await Promise.all([
      runner.create(request({ tool: 'generate_image', args: { prompt: 'one' } })),
      runner.create(request({ tool: 'generate_image', args: { prompt: 'two' } })),
    ]);
    expect(first.status).toBe(202);
    expect(second.status).toBe(429);
    expect(await errorOf(second)).toBe(REMOTE_MEDIA_TEXT.queueFull(1));
    // A refused request leaves no folder behind: only the accepted job's is there.
    expect(await fs.promises.readdir(directory)).toHaveLength(1);
    release();
    const id = (await bodyOf(first)).id as string;
    await until(async () => (await stateOf(runner, id)).state === 'done');
  });

  it('cancels a running job and marks it failed: cancelled', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const { jobs: runner } = rig(
      { image_backends: ['grok-imagine'] },
      {
        generate: heldRender(pending),
      },
    );
    const accepted = await runner.create(
      request({ tool: 'generate_image', args: { prompt: 'slow cat' } }),
    );
    const id = (await bodyOf(accepted)).id as string;
    await until(async () => (await stateOf(runner, id)).state === 'running', 'the job to start');
    const cancelled = await runner.cancel(id);
    expect(cancelled.status).toBe(200);
    expect(await bodyOf(cancelled)).toEqual({ state: 'failed' });
    const status = await stateOf(runner, id);
    expect(status.state).toBe('failed');
    expect(status.error).toBe('cancelled');
    release();
  });

  it('fails a queued job when the media block is turned off', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    let enabled = true;
    const runner = new RemoteMediaJobs({
      getConfig: () => config({ image_backends: ['grok-imagine'], enabled }),
      root: path.join(root, 'store'),
      secrets: undefined,
      imageDeps: {
        generate: heldRender(pending) as never,
      },
    });
    jobs = runner;
    const running = await runner.create(
      request({ tool: 'generate_image', args: { prompt: 'one' } }),
    );
    const queued = await runner.create(
      request({ tool: 'generate_image', args: { prompt: 'two' } }),
    );
    expect(queued.status).toBe(202);
    enabled = false;
    runner.applyConfig();
    expect((await stateOf(runner, (await bodyOf(running)).id as string)).error).toBe('disabled');
    expect((await stateOf(runner, (await bodyOf(queued)).id as string)).error).toBe('disabled');
    release();
  });

  it('answers 400 for the two tools this phase does not serve', async () => {
    const { jobs: runner } = rig();
    for (const tool of ['generate_video', 'generate_music'] as const) {
      const reply = await runner.create(request({ tool, args: {} }));
      expect(reply.status).toBe(400);
      expect(await errorOf(reply)).toBe(`${tool} is not served yet`);
    }
  });
});

describe('remote media jobs: accepting a job that cannot be written', () => {
  it('claims no job and leaves no folder behind when the first write fails', async () => {
    recordWrites.failWith = Object.assign(new Error('EPERM: operation not permitted'), {
      code: 'EPERM',
    });
    const { jobs: runner, directory } = rig({ image_backends: ['grok-imagine'] });
    // `accept` queues the job before it writes `job.json`; a throw there used to
    // leave the job in `active` with no record on disk, and the sweep would then
    // read its folder as corrupt and delete it out from under the queue.
    await expect(
      runner.create(request({ tool: 'generate_image', args: { prompt: 'a cat' } })),
    ).rejects.toThrow('EPERM');
    // The id the write was asked for: the job this window claimed and gave back.
    expect(recordWrites.ids).toHaveLength(1);
    expect((await runner.status(recordWrites.ids[0]!)).status).toBe(404);
    expect(await fs.promises.readdir(directory)).toEqual([]);
  });

  it('leaves no folder behind when the second folder write fails', async () => {
    // The first `mkdir` had already made the job folder and `out/` inside it, so
    // a failure on the second one has to take that back as well.
    mkdirFault.suffix = 'inputs';
    const { jobs: runner, directory } = rig({ image_backends: ['grok-imagine'] });
    await expect(
      runner.create(request({ tool: 'generate_image', args: { prompt: 'a cat' } })),
    ).rejects.toThrow('EPERM');
    // Nothing of the job is left: the store folder is there and empty.
    expect(fs.existsSync(directory)).toBe(true);
    expect(await fs.promises.readdir(directory)).toEqual([]);
  });

  it('never starts a job whose record write then fails', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    let releaseRecord!: () => void;
    const recordGate = new Promise<void>((resolve) => (releaseRecord = resolve));
    const {
      jobs: runner,
      generate,
      directory,
    } = rig(
      { image_backends: ['grok-imagine'], queue_limit: 2 },
      { generate: heldRender(pending) },
    );
    const first = await runner.create(request({ tool: 'generate_image', args: { prompt: 'one' } }));
    const firstId = (await bodyOf(first)).id as string;
    await until(
      async () => (await stateOf(runner, firstId)).state === 'running',
      'the first job to start',
    );
    recordWrites.failWith = Object.assign(new Error('EPERM: operation not permitted'), {
      code: 'EPERM',
    });
    recordWrites.holdQueued = true;
    recordWrites.gate = recordGate;
    const second = runner.create(request({ tool: 'generate_image', args: { prompt: 'two' } }));
    await until(
      async () => recordWrites.queued.length === 2,
      'the second create to reach its record write',
    );
    // The job ahead of it finishes while the second create's record is still in
    // flight, so `pump` runs here. The second job was claimed in memory before
    // the write, so it was started now — and the failed write then removed its
    // folder from under a job that was already rendering.
    release();
    await until(
      async () => (await stateOf(runner, firstId)).state === 'done',
      'the first job to finish',
    );
    releaseRecord();
    await expect(second).rejects.toThrow('EPERM');
    // The job with no record was never started: its render was not called, and
    // only the finished job's folder is left.
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await fs.promises.readdir(directory)).toEqual([firstId]);
  });

  it('refuses a create whose media block was switched off mid-write', async () => {
    let release!: () => void;
    const recordGate = new Promise<void>((resolve) => (release = resolve));
    recordWrites.holdQueued = true;
    recordWrites.gate = recordGate;
    const media = { image_backends: ['grok-imagine'], enabled: true };
    const { jobs: runner, generate, directory } = rig(media);
    const created = runner.create(request({ tool: 'generate_image', args: { prompt: 'a cat' } }));
    await until(
      async () => recordWrites.queued.length === 1,
      'the create to reach its record write',
    );
    // `create` checked the block was on before the consent call and the folder
    // writes, so it is past that check now: accepting the job here would run a
    // render the owner has just switched off.
    media.enabled = false;
    runner.applyConfig();
    release();
    const reply = await created;
    expect(reply.status).toBe(404);
    expect(await errorOf(reply)).toBe(REMOTE_MEDIA_TEXT.off);
    expect(generate).not.toHaveBeenCalled();
    expect(await fs.promises.readdir(directory)).toEqual([]);
  });
});

describe('remote media jobs: capabilities', () => {
  it('lists what it will render, and why it will not render the rest', async () => {
    const { jobs: runner } = rig({ image_backends: ['grok-imagine'], upscale: true });
    const capabilities = runner.capabilities();
    expect(capabilities.upscale).toBe(true);
    expect(capabilities.image?.backends).toEqual([
      {
        name: 'grok-imagine',
        paid: true,
        confirm_each: true,
        cost: 'cloud · billed per image',
        reference_images: false,
      },
    ]);
    expect(capabilities.tools.map((tool) => tool.function.name)).toEqual([
      'generate_image',
      'upscale_image',
    ]);
    expect(capabilities.refused).toEqual([
      {
        name: 'local-sdcpp',
        reason: 'not listed in cloud_relay.media.image_backends',
      },
    ]);
    expect(capabilities.max_body_bytes).toBe(32 * 1024 * 1024);
  });
});

describe('remote media jobs: a window that is closing', () => {
  it('refuses a create once the runner is disposed', async () => {
    const { jobs: runner, directory } = rig({ image_backends: ['grok-imagine'] });
    // Nothing will pump a job handed to a disposed runner, so one accepted here
    // would sit queued forever with its folder on disk.
    runner.dispose();
    const refused = await runner.create(
      request({ tool: 'generate_image', args: { prompt: 'a cat' } }),
    );
    expect(refused.status).toBe(503);
    expect(await errorOf(refused)).toBe('the desktop window is closing');
    expect(recordWrites.queued).toEqual([]);
    expect(fs.existsSync(directory)).toBe(false);
  });

  it('takes a create caught mid-write back out when the window closes', async () => {
    let release!: () => void;
    const recordGate = new Promise<void>((resolve) => (release = resolve));
    recordWrites.holdQueued = true;
    recordWrites.gate = recordGate;
    const { jobs: runner, directory } = rig({ image_backends: ['grok-imagine'] });
    const created = runner.create(request({ tool: 'generate_image', args: { prompt: 'a cat' } }));
    await until(
      async () => recordWrites.queued.length === 1,
      'the create to reach its record write',
    );
    const id = recordWrites.ids[0]!;
    runner.dispose();
    release();
    // The window closed while the record was in flight: the job is claimed for
    // one moment and then taken back out, the same path a failed write takes.
    await expect(created).rejects.toThrow('the desktop window is closing');
    expect((await runner.status(id)).status).toBe(404);
    expect(fs.existsSync(path.join(directory, id))).toBe(false);
  });
});
