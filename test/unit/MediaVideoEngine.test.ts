/**
 * Phase 3 review fixes on `generate_video`: the default engine is the configured
 * LTX-2.5 entry whatever the config order (an H3 entry is reached only by an
 * explicit id), an H3 render always gets its `--reserve-vram` flag including a
 * reserve of 0, and an LTX size off the 64-pixel grid is refused before the GPU
 * lease is taken or anything is spawned (docs/plans/MEDIA_SHIPPED_PLAN.md §1
 * "Each tool" and the lease row of its State x lifecycle ledger).
 *
 * The engines are configured against real files in a temp folder, so the shared
 * `checkMediaSetup` verdict is the real one; only the render process is faked,
 * and in the size-refusal test the lease itself is faked to count takes.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { removeTreeWhenFree } from '../support/removeTempTree';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  workspace: { workspaceFolders: undefined },
  window: {
    createOutputChannel: () => ({ appendLine: () => {}, show: () => {}, dispose: () => {} }),
  },
}));

import type { MediaConfig } from '../../src/config/mediaSchema';
import { MediaConfigSchema } from '../../src/config/mediaSchema';
import type { ForgeConfig } from '../../src/config/types';
import { ImageGenerationConfigSchema } from '../../src/config/imageGenerationSchema';
import type { SdServerBackend } from '../../src/backend/SdServerBackend';
import type { MediaToolDeps } from '../../src/tools/media/mediaToolDeps';
import { makeGenerateVideoTool } from '../../src/tools/media/generateVideoTool';
import { BackgroundExecutionManager } from '../../src/tools/BackgroundExecutionManager';
import { sleepOrThrow } from '../../src/util/abortableSleep';
import { testConfig } from '../support/configFixture';

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-media-engine-'));
});
afterEach(async () => {
  // A detached render chain can still be writing when the test ends.
  // real fs: the shared helper waits until the tree is removable.
  await removeTreeWhenFree(root);
});

async function fixture(candidate: string): Promise<string> {
  await fs.mkdir(path.dirname(candidate), { recursive: true });
  await fs.writeFile(candidate, 'fixture', 'utf8');
  return candidate;
}

/** Every video run folder left in the workspace: a refused render must add none. */
async function videoRunFolders(): Promise<string[]> {
  try {
    return await fs.readdir(path.join(root, 'media', 'video'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** H3 is listed FIRST on purpose: config order must not decide the default. */
async function configuredMedia(reserveVramGb: number): Promise<MediaConfig> {
  const comfyRoot = path.join(root, 'comfyui');
  await fixture(path.join(comfyRoot, 'main.py'));
  const python = await fixture(path.join(comfyRoot, '.venv', 'Scripts', 'python.exe'));
  const workflow = await fixture(path.join(comfyRoot, 'workflows', 'h3_i2v.json'));
  const h3Diffusion = await fixture(
    path.join(comfyRoot, 'models', 'diffusion_models', 'h3.safetensors'),
  );
  const models = path.join(comfyRoot, 'models');
  for (const name of [
    'diffusion_models/ltx.gguf',
    'vae/video.safetensors',
    'vae/audio.safetensors',
    'text_encoders/encoder.safetensors',
    'latent_upscale_models/upscaler.safetensors',
  ]) {
    await fixture(path.join(models, name));
  }
  return MediaConfigSchema.parse({
    enabled: true,
    comfyui: { root: comfyRoot, python },
    video: {
      engines: [
        {
          id: 'h3',
          kind: 'comfyui_workflow',
          models: { diffusion: h3Diffusion },
          workflow,
          cuda_devices: [0],
          reserve_vram_gb: reserveVramGb,
        },
        {
          id: 'ltx25',
          kind: 'ltx25',
          models: {
            diffusion: path.join(models, 'diffusion_models/ltx.gguf'),
            video_vae: path.join(models, 'vae/video.safetensors'),
            audio_vae: path.join(models, 'vae/audio.safetensors'),
            text_encoder: path.join(models, 'text_encoders/encoder.safetensors'),
            latent_upscaler: path.join(models, 'latent_upscale_models/upscaler.safetensors'),
          },
          cuda_devices: [2],
        },
      ],
    },
  });
}

interface Started {
  args: readonly string[];
}

interface VideoTool {
  handler: (args: Record<string, unknown>, context?: object) => Promise<string>;
}

function toolFor(
  media: MediaConfig,
  starts: Started[],
  acquireLease?: MediaToolDeps['acquireLease'],
  gpuProbe: NonNullable<MediaToolDeps['gpuProbe']> = async () =>
    [0, 1, 2].map((index) => ({
      index,
      name: `test-gpu-${index}`,
      memoryUsedMb: 0,
      memoryTotalMb: 16_000,
      utilizationPercent: 0,
      temperatureC: 30,
    })),
  overrides: Partial<MediaToolDeps> = {},
): VideoTool {
  const fakeAcquireLease: NonNullable<MediaToolDeps['acquireLease']> = async (owner, gpu) => ({
    record: {
      pid: 10,
      process_start_time: 1_000,
      owner,
      gpu,
      started_at: new Date().toISOString(),
    },
    transfer: async () => undefined,
    release: async () => undefined,
  });
  const background = new BackgroundExecutionManager();
  vi.spyOn(background, 'start').mockImplementation(async (spec) => {
    starts.push({ args: spec.args });
    return { id: 'exec-1', status: 'running', pid: 5150, startedAt: Date.now() };
  });
  vi.spyOn(background, 'waitFinished').mockImplementation(() => new Promise(() => undefined));
  const tool = makeGenerateVideoTool({
    getConfig: () =>
      testConfig({
        active_model: 'primary',
        llama_server: { binary: 'llama-server' },
        models: [{ name: 'primary', gguf_path: '/p.gguf' }],
        media,
      }),
    adaptersDir: path.join(root, 'resources', 'media'),
    workspaceRoot: root,
    lifecycle: {
      loadedModels: () => [],
      isBusy: () => false,
      unloadModel: async () => ({ unloaded: true }),
    },
    leasePath: path.join(root, 'lease.json'),
    leasePid: 10,
    leaseProcessStartTime: 1_000,
    lookupProcessStartTime: async () => 1_000,
    background,
    gpuProbe,
    ffmpegTools: { ffmpeg: '/bin/ffmpeg', ffprobe: '/bin/ffprobe' },
    acquireLease: acquireLease ?? fakeAcquireLease,
    log: () => {},
    ...overrides,
  });
  return tool as unknown as VideoTool;
}

/** The fakes that make the text-to-video path whole: a configured sdcpp still
 *  backend and a server this window "owns". The F-23 pins use them to prove the
 *  fail-fast answers before any of them is reached. */
function fakeSdServer(): SdServerBackend {
  return {
    baseUrl: () => 'http://127.0.0.1:8099',
    withActivity: (operation: () => Promise<unknown>) => operation(),
    stopAfterAbort: async () => 'the server was stopped',
  } as unknown as SdServerBackend;
}

/** The rejection an aborted turn's reclaim settle throws: AbortError by name, as the media path's other aborts are. */
function turnAbortError(): Error {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

/** The media config plus a configured still backend, named by `still_backend`. */
function stillCapableConfig(
  media: MediaConfig,
  backendOverrides: Record<string, unknown> = {},
): ForgeConfig {
  return testConfig({
    active_model: 'primary',
    llama_server: { binary: 'llama-server' },
    models: [{ name: 'primary', gguf_path: '/p.gguf' }],
    media,
    image_generation: ImageGenerationConfigSchema.parse({
      default: 'qwen-test',
      backends: [
        {
          name: 'qwen-test',
          provider: 'sdcpp',
          binary: 'V:/Tools/sd.cpp/sd-server.exe',
          diffusion_model: 'V:/models/qwen.gguf',
          text_encoder: 'V:/models/qwen-text.gguf',
          vae: 'V:/models/qwen-vae.safetensors',
          cuda_device: 0,
          text_encoder_on_cpu: true,
          port: 8099,
          min_free_vram_mb: 7_000,
          idle_timeout_ms: 600_000,
          request_timeout_ms: 300_000,
          defaults: { steps: 20, cfg_scale: 6, sampler: 'euler', width: 1024, height: 1024 },
          extra_args: [],
          confirm_on_start: true,
          confirm_each: false,
          ...backendOverrides,
        },
      ],
    }),
  });
}

async function jobOf(starts: Started[], index: number): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(starts[index].args[1], 'utf8')) as Record<string, unknown>;
}

describe('generate_video: the engine default, the reserve flag and the size grid', () => {
  it('defaults to the LTX-2.5 entry even when H3 is configured first', async () => {
    const media = await configuredMedia(0);
    const still = await fixture(path.join(root, 'still.png'));
    const starts: Started[] = [];
    const tool = toolFor(media, starts);
    await tool.handler(
      { prompt: 'A slow lateral move over the still.', image_path: still },
      {
        conversationId: 'conversation-1',
      },
    );
    const job = await jobOf(starts, 0);
    expect(job.engine).toBe('ltx25');
    expect(job.kind).toBe('video');
  });

  it('renders on H3 only by its id, and always passes --reserve-vram', async () => {
    for (const reserveVramGb of [0, 2.5]) {
      const media = await configuredMedia(reserveVramGb);
      const still = await fixture(path.join(root, 'still.png'));
      const starts: Started[] = [];
      const tool = toolFor(media, starts);
      await tool.handler(
        { prompt: 'A slow lateral move over the still.', image_path: still, engine: 'h3' },
        { conversationId: 'conversation-1' },
      );
      const job = await jobOf(starts, 0);
      expect(job.engine).toBe('h3');
      expect(job.models).toEqual({
        diffusion: path.join(root, 'comfyui', 'models', 'diffusion_models', 'h3.safetensors'),
      });
      const inputs = job.inputs as Record<string, string>;
      expect(inputs.workflow_path).toBe(path.join(root, 'comfyui', 'workflows', 'h3_i2v.json'));
      expect(inputs.image_path).toContain(path.join(root, 'media', 'video'));
      expect(inputs.image_path).toMatch(/input[\\/]source-still\.png$/);
      const comfy = job.comfyui as Record<string, unknown>;
      expect(comfy.startup_args).toEqual([
        '--disable-auto-launch',
        '--reserve-vram',
        String(reserveVramGb),
      ]);
    }
  });

  it('accepts LTX sizes on the 64-pixel grid', async () => {
    const media = await configuredMedia(0);
    const still = await fixture(path.join(root, 'still.png'));
    for (const [width, height] of [
      [64, 64],
      [1_024, 768],
      [960, 576],
    ]) {
      const starts: Started[] = [];
      const tool = toolFor(media, starts);
      await tool.handler(
        { prompt: 'A slow lateral move over the still.', image_path: still, width, height },
        { conversationId: 'conversation-1' },
      );
      const job = await jobOf(starts, 0);
      const video = job.video as Record<string, unknown>;
      expect([video.width, video.height], `${width}x${height} is on the grid`).toEqual([
        width,
        height,
      ]);
    }
  });

  it('refuses an LTX size off the grid before taking the lease or spawning', async () => {
    const media = await configuredMedia(0);
    const still = await fixture(path.join(root, 'still.png'));
    let leaseTakes = 0;
    const starts: Started[] = [];
    const tool = toolFor(media, starts, async () => {
      leaseTakes += 1;
      return {
        record: {
          pid: 10,
          process_start_time: 1_000,
          owner: 'media:video:ltx25',
          gpu: 2,
          started_at: new Date().toISOString(),
        },
        transfer: async () => undefined,
        release: async () => undefined,
      };
    });
    await expect(
      tool.handler(
        {
          prompt: 'A slow lateral move over the still.',
          image_path: still,
          width: 1_000,
          height: 768,
        },
        { conversationId: 'conversation-1' },
      ),
    ).rejects.toThrow(/multiple of 64/);
    expect(leaseTakes).toBe(0);
    expect(starts).toHaveLength(0);
  });

  it('refuses low free VRAM after a real attempt to free, and spawns nothing', async () => {
    // F-03 (2026-12-14): the guard used to run before the tool unloaded anything,
    // so an engine that wanted more memory than its card had was refused outright
    // and its refusal told the agent to go stop something the tool had not tried to
    // stop. It now answers for a free it actually ran — here, one that found
    // nothing to unload. The card reads short on **every** read: F-23 put a cheap
    // engine check ahead of the still, and letting the first read look free was how
    // this pin stopped proving anything about the order.
    const media = await configuredMedia(0);
    const still = await fixture(path.join(root, 'still.png'));
    const starts: Started[] = [];
    let leaseTakes = 0;
    let releases = 0;
    const tool = toolFor(
      media,
      starts,
      async (owner, gpu) => {
        leaseTakes += 1;
        return {
          record: {
            pid: 10,
            process_start_time: 1_000,
            owner,
            gpu,
            started_at: new Date().toISOString(),
          },
          transfer: async () => undefined,
          release: async () => {
            releases += 1;
          },
        };
      },
      async () => [
        {
          index: 2,
          name: 'RTX test',
          memoryUsedMb: 6_000,
          memoryTotalMb: 16_000,
          utilizationPercent: 0,
          temperatureC: 30,
        },
      ],
    );
    const failure = await tool
      .handler(
        { prompt: 'A slow lateral move over the still.', image_path: still },
        {
          conversationId: 'conversation-1',
        },
      )
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );
    expect(failure?.message).toMatch(/only 10[.,]000 MB free.*11[.,]000 MB is required/);
    // The refusal carries the free's own result, which is only true if the free
    // ran. Nothing was unloaded, so no lease is taken: nothing was going to render.
    expect(leaseTakes).toBe(0);
    expect(releases).toBe(0);
    expect(failure?.message).toMatch(
      /Nothing was unloaded: no model this tool may unload overlaps GPU 2\./,
    );
    expect(starts).toHaveLength(0);
  });

  it('unloads a foreign model that holds the engine card instead of refusing up front', async () => {
    // F-03 again, from the other side (review 4d8a1722, 2026-12-14): F-23's
    // fail-fast must not refuse a card that freeing would clear. The engine card is
    // short because another chat's model sits on it; the fail-fast carries the same
    // free-on-refusal seam the image path uses, so that model is unloaded, the card
    // is re-read, and the render starts.
    const media = await configuredMedia(0);
    const still = await fixture(path.join(root, 'still.png'));
    const starts: Started[] = [];
    const unloaded: string[] = [];
    const loaded: { name: string; gpus: number[] }[] = [{ name: 'other-chat-model', gpus: [2] }];
    let probeReads = 0;
    const tool = toolFor(
      media,
      starts,
      undefined,
      async () => {
        probeReads += 1;
        return [
          {
            index: 2,
            name: 'RTX test',
            // Short for the first read; the free's unload answers before the
            // re-gate reads the card again.
            memoryUsedMb: probeReads === 1 ? 6_000 : 0,
            memoryTotalMb: 16_000,
            utilizationPercent: 0,
            temperatureC: 30,
          },
        ];
      },
      {
        // A list the unload actually empties: the render path frees again under the
        // lease, and a fake that forgot the unload would unload twice.
        lifecycle: {
          loadedModels: () => loaded,
          isBusy: () => false,
          unloadModel: async (name) => {
            const index = loaded.findIndex((model) => model.name === name);
            if (index >= 0) loaded.splice(index, 1);
            unloaded.push(name);
            return { unloaded: true };
          },
        },
        // The settle after an unload is a real timer by default; a unit test names
        // its own so it never sleeps.
        wait: async () => undefined,
      },
    );
    await tool.handler(
      { prompt: 'A slow lateral move over the still.', image_path: still },
      { conversationId: 'conversation-1' },
    );
    expect(unloaded, 'the model holding the engine card was unloaded').toEqual([
      'other-chat-model',
    ]);
    expect(starts, 'the render started').toHaveLength(1);
  });

  it('leaves no run folder behind when the render is refused before it starts', async () => {
    // F-17 (2026-12-14): four refused attempts left three folders, one with a
    // `job.json` and an empty `output/`, and nothing on disk said why.
    const media = await configuredMedia(0);
    const still = await fixture(path.join(root, 'still.png'));
    const starts: Started[] = [];
    const tool = toolFor(media, starts, async () => {
      throw new Error('the GPU is already held by another render');
    });
    await expect(
      tool.handler(
        { prompt: 'A slow lateral move over the still.', image_path: still },
        {
          conversationId: 'conversation-1',
        },
      ),
    ).rejects.toThrow(/already held by another render/);
    expect(starts).toHaveLength(0);
    expect(await videoRunFolders()).toEqual([]);
  });

  it('states the frame step in frames, not as a raw float', async () => {
    // C7 (2026-12-14): the refusal read `a multiple of 0.26666666666666666 s`.
    const media = await configuredMedia(0);
    const still = await fixture(path.join(root, 'still.png'));
    const starts: Started[] = [];
    const tool = toolFor(media, starts);
    const failure = await tool
      .handler(
        { prompt: 'A slow lateral move over the still.', image_path: still, seconds: 0.9, fps: 30 },
        { conversationId: 'conversation-1' },
      )
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );
    expect(failure?.message).toContain('is 28 frames, which LTX-2.5 cannot render');
    expect(failure?.message).toContain('each step is 8 frames, so 0.267 s at that fps');
    expect(failure?.message).not.toMatch(/0\.26666666/);
    expect(starts).toHaveLength(0);
  });

  it('keeps the space between the allowed list and the value it refused', async () => {
    // C7 (2026-12-14): the refusal read `must be one of ltx25, h3(got "runway")`,
    // which a reader parses as one of the values being `h3(got "runway")`.
    const media = await configuredMedia(0);
    const still = await fixture(path.join(root, 'still.png'));
    const starts: Started[] = [];
    const tool = toolFor(media, starts);
    await expect(
      tool.handler(
        { prompt: 'A slow lateral move over the still.', image_path: still, engine: 'runway' },
        { conversationId: 'conversation-1' },
      ),
    ).rejects.toThrow(/must be one of h3, ltx25 \(got "runway"\)/);
    expect(starts).toHaveLength(0);
  });

  it('unloads the idle chat model answering this turn, and says the render waits for it here', async () => {
    // The rule that goes with the VRAM guard (owner's decision, 2026-12-14): an
    // idle own model IS unloaded, because the alternative — a background render
    // with this chat's model loading back onto the card mid-render — is the
    // failure. The result has to say so, since this call may now take minutes.
    const media = await configuredMedia(0);
    const still = await fixture(path.join(root, 'still.png'));
    const starts: Started[] = [];
    const unloads: string[] = [];
    const tool = toolFor(media, starts, undefined, undefined, {
      lifecycle: {
        loadedModels: () => [{ name: 'chat-model', gpus: [2] }],
        isBusy: () => false,
        unloadModel: async (name) => {
          unloads.push(name);
          return { unloaded: true };
        },
      },
    });
    const text = await tool.handler(
      { prompt: 'A slow lateral move over the still.', image_path: still },
      { conversationId: 'conversation-1', modelName: 'chat-model' },
    );
    expect(unloads).toEqual(['chat-model']);
    expect(text).toContain('Models unloaded to free GPU 2: chat-model.');
    expect(text).toContain('This call unloaded "chat-model"');
    expect(text).toContain('the chat model serving this conversation');
  });

  it('leaves the chat model loaded when another conversation is using it, and names it', async () => {
    // The one thing the free never does is cut off another chat's stream.
    const media = await configuredMedia(0);
    const still = await fixture(path.join(root, 'still.png'));
    const starts: Started[] = [];
    const unloads: string[] = [];
    const tool = toolFor(media, starts, undefined, undefined, {
      lifecycle: {
        loadedModels: () => [{ name: 'chat-model', gpus: [2] }],
        isBusy: () => true,
        unloadModel: async (name) => {
          unloads.push(name);
          return { unloaded: true };
        },
      },
    });
    const text = await tool.handler(
      { prompt: 'A slow lateral move over the still.', image_path: still },
      { conversationId: 'conversation-1', modelName: 'chat-model' },
    );
    expect(unloads).toEqual([]);
    expect(text).toContain('Models unloaded to free GPU 2: none.');
    expect(text).toContain('GPU 2 is held by "chat-model"');
    expect(text).toContain('another conversation is using that server');
    // And the card is not claimed to be clear: the vision tower this chat loads
    // with `view_image` sits there too, and is not a model in the list.
    expect(text).toContain('That is not the same as the card being clear');
  });

  it('F-23: refuses an h3 request before the still backend renders anything', async () => {
    // The still is ~40 s of GPU work. Without the fail-fast, an `engine: "h3"`
    // request with no `image_path` died in the image backend's VRAM refusal and
    // never reached the h3 card check; the still must not be rendered to earn
    // an engine refusal. The still path here is whole — backend, server and a
    // txt2img spy — so only the fail-fast can keep the spy at zero calls.
    // L1-a (2026-12-18) runs the still backend's gate BEFORE the engine's, so
    // the state gives the still gate a pass (10,000 MB free against its 7,000
    // floor): the engine gate is the refuser this test still pins.
    const media = await configuredMedia(0);
    media.video.still_backend = 'qwen-test';
    const starts: Started[] = [];
    let leaseTakes = 0;
    const generateLocal = vi.fn(async () => ({
      bytes: Buffer.from('made-still bytes'),
      mime: 'image/png',
      seed: 7,
      width: 928,
      height: 1664,
    }));
    const tool = toolFor(
      media,
      starts,
      async (owner, gpu) => {
        leaseTakes += 1;
        return {
          record: {
            pid: 10,
            process_start_time: 1_000,
            owner,
            gpu,
            started_at: new Date().toISOString(),
          },
          transfer: async () => undefined,
          release: async () => undefined,
        };
      },
      // h3 wants card 0 and 15,000 MB free (its schema default); GPU 0 has
      // 10,000 — enough for the still backend, not for the engine.
      async () => [
        {
          index: 0,
          name: 'RTX test',
          memoryUsedMb: 6_000,
          memoryTotalMb: 16_000,
          utilizationPercent: 0,
          temperatureC: 30,
        },
        {
          index: 1,
          name: 'RTX test',
          memoryUsedMb: 0,
          memoryTotalMb: 16_000,
          utilizationPercent: 0,
          temperatureC: 30,
        },
        {
          index: 2,
          name: 'RTX test',
          memoryUsedMb: 0,
          memoryTotalMb: 16_000,
          utilizationPercent: 0,
          temperatureC: 30,
        },
      ],
      {
        getConfig: () => stillCapableConfig(media),
        generateLocal,
        sdServers: () => new Map([['qwen-test', fakeSdServer()]]),
      },
    );
    const failure = await tool
      .handler(
        { prompt: 'A slow lateral move over the still.', engine: 'h3' },
        { conversationId: 'conversation-1' },
      )
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );
    expect(failure?.message).toContain('engine "h3"');
    expect(failure?.message).toMatch(/only 10[.,]000 MB free/);
    expect(failure?.message).toMatch(/15[,.]000 MB is required/);
    expect(generateLocal).not.toHaveBeenCalled();
    expect(leaseTakes).toBe(0);
    expect(starts).toHaveLength(0);
    expect(await videoRunFolders()).toEqual([]);
  });

  it('F-23: an over-long prompt is refused before the still backend renders', async () => {
    // Step C7d was never reached live: the prompt length check answers before
    // any GPU work, whatever the engine and whatever the still path would do.
    const media = await configuredMedia(0);
    media.video.still_backend = 'qwen-test';
    const starts: Started[] = [];
    const generateLocal = vi.fn(async () => ({
      bytes: Buffer.from('made-still bytes'),
      mime: 'image/png',
      seed: 7,
      width: 928,
      height: 1664,
    }));
    const tool = toolFor(media, starts, undefined, undefined, {
      getConfig: () => stillCapableConfig(media),
      generateLocal,
      sdServers: () => new Map([['qwen-test', fakeSdServer()]]),
    });
    await expect(
      tool.handler(
        { prompt: 'x'.repeat(2_001), engine: 'h3' },
        { conversationId: 'conversation-1' },
      ),
    ).rejects.toThrow(/2001 characters, over the 2000/);
    expect(generateLocal).not.toHaveBeenCalled();
    expect(starts).toHaveLength(0);
    expect(await videoRunFolders()).toEqual([]);
  });

  it('C8b: refuses the still on its own card before the engine gate spends an unload (L1-a)', async () => {
    // The live bug (run-4, C8b): the engine fail-fast ran first and unloaded
    // this chat's model off the engine card, then the still backend refused on
    // its own card — the unload bought nothing. The still gate now runs first:
    // the chat model stays loaded, and the refusal names the still step, the
    // image backend's own figures, and the free it ran.
    const media = await configuredMedia(0);
    media.video.still_backend = 'qwen-test';
    const starts: Started[] = [];
    const generateLocal = vi.fn(async () => ({
      bytes: Buffer.from('made-still bytes'),
      mime: 'image/png',
      seed: 7,
      width: 928,
      height: 1664,
    }));
    const unloads: string[] = [];
    const tool = toolFor(
      media,
      starts,
      undefined,
      // h3 wants card 0 (15,000 MB) and the still backend card 2 (7,000 MB);
      // both cards read 4,000 MB free on every read.
      async () => [
        {
          index: 0,
          name: 'RTX test',
          memoryUsedMb: 12_000,
          memoryTotalMb: 16_000,
          utilizationPercent: 0,
          temperatureC: 30,
        },
        {
          index: 1,
          name: 'RTX test',
          memoryUsedMb: 0,
          memoryTotalMb: 16_000,
          utilizationPercent: 0,
          temperatureC: 30,
        },
        {
          index: 2,
          name: 'RTX test',
          memoryUsedMb: 12_000,
          memoryTotalMb: 16_000,
          utilizationPercent: 0,
          temperatureC: 30,
        },
      ],
      {
        // A chat model on the ENGINE card: the old order unloaded it at the
        // engine gate before the still refused. Nothing overlaps the still's
        // card, so the still gate's own free finds nothing to unload.
        lifecycle: {
          loadedModels: () => [{ name: 'chat-model', gpus: [0] }],
          isBusy: () => false,
          unloadModel: async (name) => {
            unloads.push(name);
            return { unloaded: true };
          },
        },
        getConfig: () => stillCapableConfig(media, { cuda_device: 2 }),
        generateLocal,
        sdServers: () => new Map([['qwen-test', fakeSdServer()]]),
      },
    );
    const failure = await tool
      .handler(
        { prompt: 'A slow lateral move over the still.', engine: 'h3' },
        { conversationId: 'conversation-1' },
      )
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );
    expect(
      failure?.message.startsWith('generate_video: the still for this clip could not be rendered:'),
    ).toBe(true);
    expect(failure?.message).toContain('qwen-test');
    expect(failure?.message).toMatch(/only 4[.,]000 MB free/);
    expect(failure?.message).toMatch(/7[,.]000 MB is required/);
    expect(failure?.message).toContain(
      'Nothing was unloaded: no model this tool may unload overlaps GPU 2.',
    );
    expect(unloads, 'the chat model was not unloaded for a still that never rendered').toEqual([]);
    expect(generateLocal).not.toHaveBeenCalled();
    expect(starts).toHaveLength(0);
    expect(await videoRunFolders()).toEqual([]);
  });

  it('ends a cancelled call at once when the abort lands in the still gate reclaim settle (Low 0a)', async () => {
    // Validator Low 0a (2026-12-18): the freeing object carried no `signal`, so
    // after an unload the 500 ms reclaim settle ran to the end even on a
    // cancelled call. The turn's signal now reaches the settle: the abort ends
    // the call with AbortError, not a refusal nobody asked for half a second
    // later. The free must unload something for the settle to run at all.
    const media = await configuredMedia(0);
    media.video.still_backend = 'qwen-test';
    const starts: Started[] = [];
    const unloads: string[] = [];
    const controller = new AbortController();
    const generateLocal = vi.fn(async () => ({
      bytes: Buffer.from('made-still bytes'),
      mime: 'image/png',
      seed: 7,
      width: 928,
      height: 1664,
    }));
    const tool = toolFor(
      media,
      starts,
      undefined,
      // The still backend's card reads 4,000 MB free against its 7,000 floor on
      // every read; the foreign model holding it is what the free unloads.
      async () => [
        {
          index: 2,
          name: 'RTX test',
          memoryUsedMb: 12_000,
          memoryTotalMb: 16_000,
          utilizationPercent: 0,
          temperatureC: 30,
        },
      ],
      {
        lifecycle: {
          loadedModels: () => [{ name: 'foreign-model', gpus: [2] }],
          isBusy: () => false,
          unloadModel: async (name) => {
            unloads.push(name);
            return { unloaded: true };
          },
        },
        getConfig: () => stillCapableConfig(media, { cuda_device: 2 }),
        generateLocal,
        sdServers: () => new Map([['qwen-test', fakeSdServer()]]),
        // The turn is cancelled while the reclaim wait runs: the abort lands
        // inside the settle, before its timer can fire.
        wait: async (ms, signal) => {
          setTimeout(() => controller.abort(), 0);
          await sleepOrThrow(ms, signal, turnAbortError);
        },
      },
    );
    const startedAt = Date.now();
    const failure = await tool
      .handler(
        { prompt: 'A slow lateral move over the still.' },
        { conversationId: 'conversation-1', abortSignal: controller.signal },
      )
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );
    const elapsedMs = Date.now() - startedAt;
    expect(unloads, 'the free ran, which is what makes the settle run').toEqual(['foreign-model']);
    expect(
      failure?.message.startsWith('generate_video: the still for this clip could not be rendered:'),
    ).toBe(true);
    expect((failure?.cause as Error | undefined)?.name).toBe('AbortError');
    expect(elapsedMs, 'the call did not wait out the 500 ms settle').toBeLessThan(250);
    expect(generateLocal).not.toHaveBeenCalled();
    expect(starts).toHaveLength(0);
    expect(await videoRunFolders()).toEqual([]);
  });

  it('ends a cancelled call at once when the abort lands in the engine gate reclaim settle (Low 0a)', async () => {
    // With `image_path` given the still gate is skipped, so this pins the
    // engine gate's freeing object: the same turn signal, the same prompt end.
    const media = await configuredMedia(0);
    const still = await fixture(path.join(root, 'still.png'));
    const starts: Started[] = [];
    const unloads: string[] = [];
    const controller = new AbortController();
    const tool = toolFor(
      media,
      starts,
      undefined,
      // The engine card reads 10,000 MB free against ltx25's 11,000 floor; the
      // foreign model holding it is what the free unloads.
      async () => [
        {
          index: 2,
          name: 'RTX test',
          memoryUsedMb: 6_000,
          memoryTotalMb: 16_000,
          utilizationPercent: 0,
          temperatureC: 30,
        },
      ],
      {
        lifecycle: {
          loadedModels: () => [{ name: 'foreign-model', gpus: [2] }],
          isBusy: () => false,
          unloadModel: async (name) => {
            unloads.push(name);
            return { unloaded: true };
          },
        },
        // The turn is cancelled while the reclaim wait runs, as above.
        wait: async (ms, signal) => {
          setTimeout(() => controller.abort(), 0);
          await sleepOrThrow(ms, signal, turnAbortError);
        },
      },
    );
    const startedAt = Date.now();
    const failure = await tool
      .handler(
        { prompt: 'A slow lateral move over the still.', image_path: still },
        { conversationId: 'conversation-1', abortSignal: controller.signal },
      )
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );
    const elapsedMs = Date.now() - startedAt;
    expect(unloads, 'the free ran, which is what makes the settle run').toEqual(['foreign-model']);
    // The engine gate carries no wrapper: the abort itself is what surfaces.
    expect(failure?.name).toBe('AbortError');
    expect(elapsedMs, 'the call did not wait out the 500 ms settle').toBeLessThan(250);
    expect(starts).toHaveLength(0);
    expect(await videoRunFolders()).toEqual([]);
  });

  it('words the off-grid refusal exactly (C7b, L1-c)', async () => {
    // The live sentence lost the object of "must be" and ran straight into the
    // suggestion. This pins the exact text; the loose pins above stay.
    const media = await configuredMedia(0);
    const still = await fixture(path.join(root, 'still.png'));
    const starts: Started[] = [];
    const tool = toolFor(media, starts);
    const one = await tool
      .handler(
        { prompt: 'A slow lateral move over the still.', image_path: still, width: 1_000 },
        { conversationId: 'conversation-1' },
      )
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );
    expect(one?.message).toBe(
      'generate_video: 1000 is not a multiple of 64, and every LTX-2.5 dimension must be ' +
        'a multiple of 64. Try 1024, or omit width/height for media.video.default_size ' +
        '(1344x768). No GPU lease was taken and nothing was started.',
    );
    const two = await tool
      .handler(
        {
          prompt: 'A slow lateral move over the still.',
          image_path: still,
          width: 1_000,
          height: 900,
        },
        { conversationId: 'conversation-1' },
      )
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );
    expect(two?.message).toBe(
      'generate_video: 1000 and 900 is not a multiple of 64, and every LTX-2.5 dimension must be ' +
        'a multiple of 64. Try 1024 and 896, or omit width/height for media.video.default_size ' +
        '(1344x768). No GPU lease was taken and nothing was started.',
    );
    expect(starts).toHaveLength(0);
  });
});
