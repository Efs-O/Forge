/**
 * Run-4 fix batch (docs/plans/RUN4_FIX_BATCH_PLAN.md), acceptance criterion 3:
 * every VRAM refusal that comes after a free attempt carries the one
 * `freedContextFor` tail block, on all three paths a card shortage can reach —
 * `generate_image` without references (the shipped txt2img call),
 * `generate_image` with `reference_paths` (the async job path L1-b fixed: it
 * used to skip the free entirely and refuse with no tail at all), and
 * `generate_video`'s still step (the hoisted gate L1-a added).
 *
 * One state, three refusals, one pinned block: GPU 2 is short for the image
 * backend's floor, and the model serving this conversation holds it while
 * another conversation is streaming on its server — so the free runs, finds
 * nothing it may unload, and each refusal answers for itself instead of telling
 * the agent to stop its own chat model. In that state the block is two
 * sentences (AC3 names it); it is pinned here whole, and the identical literal
 * must appear in all three refusals.
 *
 * The image tool's gate runs inside the shipped txt2img/job calls, which take
 * their probe from the module-level `probeGpus`; the media gates take the
 * injected one. One mocked reading and one injected reading of the same
 * figures keep all three refusals on one state.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { removeTreeWhenFree } from '../support/removeTempTree';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  workspace: { workspaceFolders: undefined },
  commands: { executeCommand: vi.fn() },
  Uri: { file: (fsPath: string) => ({ fsPath }) },
  ViewColumn: { Beside: -2 },
  window: {
    createOutputChannel: () => ({ appendLine: vi.fn(), show: vi.fn(), dispose: vi.fn() }),
  },
}));

/** The one card state, read the same way by both probes. Hoisted so the mocked
 *  module factory and the injected probe share one literal. */
const { SHORT_GPUS } = vi.hoisted(() => ({
  SHORT_GPUS: [
    {
      index: 0,
      name: 'RTX test',
      memoryUsedMb: 0,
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
    // GPU 2: 4,000 MB free against the 7,000 floor — on every read, so the
    // re-gate after the free refuses too.
    {
      index: 2,
      name: 'RTX test',
      memoryUsedMb: 12_000,
      memoryTotalMb: 16_000,
      utilizationPercent: 0,
      temperatureC: 30,
    },
  ],
}));

vi.mock('../../src/system/systemProbes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/system/systemProbes')>();
  return { ...actual, probeGpus: async () => SHORT_GPUS };
});

import type { MediaConfig } from '../../src/config/mediaSchema';
import { MediaConfigSchema } from '../../src/config/mediaSchema';
import { ImageGenerationConfigSchema } from '../../src/config/imageGenerationSchema';
import type { MediaModelLifecycle } from '../../src/tools/media/mediaGpuFreeing';
import { freeingForCall } from '../../src/tools/media/mediaToolDeps';
import { makeGenerateVideoTool } from '../../src/tools/media/generateVideoTool';
import {
  makeGenerateImageTool,
  type SdServerImageOwner,
} from '../../src/tools/imageGeneration/generateImageTool';
import { generateSdcppImage } from '../../src/tools/imageGeneration/sdcppImageBackend';
import { runSdcppImageJob } from '../../src/tools/imageGeneration/sdcppJobPoll';
import type { RunFfmpeg } from '../../src/tools/imageGeneration/sdcppReferenceInput';
import type { RegisteredTool, ToolHandlerContext } from '../../src/tools/ToolRegistry';
import { UserNotificationService } from '../../src/sidebar/UserNotificationService';
import { testConfig } from '../support/configFixture';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const TOOLS: { ffmpeg: string; ffprobe: string } = {
  ffmpeg: 'ffmpeg.exe',
  ffprobe: 'ffprobe.exe',
};

/** The one backend both tools render through: GPU 2, a 7,000 MB floor. */
const BACKEND = {
  name: 'qwen-local',
  provider: 'sdcpp',
  binary: 'V:/Tools/sd.cpp/sd-server.exe',
  diffusion_model: 'V:/models/Qwen-Image/qwen_image-Q4_K.gguf',
  text_encoder: 'V:/models/Qwen-Image/text.gguf',
  vae: 'V:/models/Qwen-Image/vae.safetensors',
  cuda_device: 2,
  text_encoder_on_cpu: true,
  port: 8093,
  min_free_vram_mb: 7_000,
  idle_timeout_ms: 600_000,
  request_timeout_ms: 300_000,
  max_reference_edge_px: 1_024,
  defaults: { steps: 20, cfg_scale: 6, sampler: 'euler', width: 1024, height: 1024 },
  extra_args: [],
  confirm_on_start: false,
  confirm_each: false,
  vision_encoder: 'V:/models/Qwen-Image/mmproj.gguf',
};

/**
 * The two-sentence tail block `freedContextFor` builds for this state, pinned
 * whole: nothing was unloaded (the only overlapping entry is this
 * conversation's own model, and another conversation is on its server, so the
 * free leaves it), and the refusal answers for that instead of sending the
 * agent to stop its own chat model.
 */
const FREED_BLOCK =
  'Nothing was unloaded: no model this tool may unload overlaps GPU 2. ' +
  'Still on GPU 2: "primary" — the chat model serving this conversation, and ' +
  'another conversation is using that server right now. This tool will not ' +
  'unload it while that chat is running, because unloading it would cut that ' +
  'reply off.';

/** The lifecycle both free seams drive: the own model on the short card, held
 *  by another conversation, so the free runs and unloads nothing. */
function busyOwnLifecycle(unloads: string[]): MediaModelLifecycle {
  return {
    loadedModels: () => [{ name: 'primary', gpus: [2] }],
    isBusy: () => true,
    unloadModel: async (name) => {
      unloads.push(name);
      return { unloaded: true };
    },
  };
}

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-vram-tail-'));
});
afterEach(async () => {
  await removeTreeWhenFree(root);
});

async function fixture(candidate: string): Promise<string> {
  await fs.mkdir(path.dirname(candidate), { recursive: true });
  await fs.writeFile(candidate, 'fixture', 'utf8');
  return candidate;
}

/** The video media config with real files, so the shared setup check is the real one. */
async function videoMedia(): Promise<MediaConfig> {
  const comfyRoot = path.join(root, 'comfyui');
  await fixture(path.join(comfyRoot, 'main.py'));
  const python = await fixture(path.join(comfyRoot, '.venv', 'Scripts', 'python.exe'));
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
      still_backend: BACKEND.name,
      engines: [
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

interface ToolUnderTest {
  handler: (args: Record<string, unknown>, context: ToolHandlerContext) => Promise<string>;
}

function asTool(registered: RegisteredTool): ToolUnderTest {
  return {
    handler: async (args, context) => {
      const result = await registered.handler(args, context);
      return typeof result === 'string' ? result : result.text;
    },
  };
}

/** A server handle with no process: the activity wrapper runs the VRAM gate
 *  (`beforeSpawn`) before the operation, exactly where the shipped one does. */
function fakeServer(): SdServerImageOwner {
  return {
    startApproval: () => undefined,
    baseUrl: () => 'http://127.0.0.1:8093',
    withActivity: async <T>(
      operation: () => Promise<T>,
      options?: { beforeSpawn?: () => Promise<void> },
    ): Promise<T> => {
      await options?.beforeSpawn?.();
      return operation();
    },
    stopAfterAbort: async () => '',
  };
}

/** ffprobe answers 1280x1253; ffmpeg answers with the PNG header. Nothing spawns. */
function fakeFfmpeg(): RunFfmpeg {
  return async (bin: string, argv: string[]): ReturnType<RunFfmpeg> => {
    if (bin === TOOLS.ffprobe) {
      return {
        code: 0,
        stdout: JSON.stringify({ streams: [{ width: 1280, height: 1253 }] }),
        stderr: '',
      };
    }
    await fs.writeFile(argv[argv.length - 1] as string, PNG);
    return { code: 0, stdout: '', stderr: '' };
  };
}

describe('the freed-context tail across all three VRAM refusal paths (AC3)', () => {
  it('puts generate_image with and without reference_paths and the still path in one short-VRAM state and pins one tail block', async () => {
    const media = await videoMedia();
    const config = testConfig({
      active_model: 'primary',
      llama_server: { binary: 'llama-server' },
      models: [{ name: 'primary', gguf_path: '/p.gguf' }],
      image_generation: ImageGenerationConfigSchema.parse({
        default: BACKEND.name,
        backends: [BACKEND],
      }),
      media,
    });
    const unloads: string[] = [];
    const lifecycle = busyOwnLifecycle(unloads);
    const context: ToolHandlerContext = {
      conversationId: 'conversation-1',
      modelName: 'primary',
      beforeMutate: () => {},
    };

    // The image tool counts which shipped call each refusal came through, and
    // delegates to the real one, so the real VRAM gate runs on both paths with
    // the freeing seam attached (L1-b: the job path used to get none).
    const localCalls: number[] = [];
    const jobCalls: number[] = [];
    const image = asTool(
      makeGenerateImageTool({
        getConfig: () => config,
        secrets: undefined,
        notifications: new UserNotificationService(),
        sdServers: () => new Map([[BACKEND.name, fakeServer()]]),
        // The same free the media tools build (registerAllTools wiring): one
        // place for the own-model guards, so the image refusals answer with
        // the same block the media refusals carry.
        freeCardsForMedia: (cards, callContext, signal) =>
          freeingForCall({ lifecycle, getConfig: () => config }, callContext).free(cards, signal),
        generateLocal: (request) => {
          localCalls.push(1);
          return generateSdcppImage(request);
        },
        generateJob: (request) => {
          jobCalls.push(1);
          return runSdcppImageJob(request);
        },
        ffmpegTools: TOOLS,
        runReference: fakeFfmpeg(),
        reveal: async () => undefined,
        now: () => new Date('2026-12-18T10:00:00Z'),
        seed: () => 1111,
      }),
    );
    const video = asTool(
      makeGenerateVideoTool({
        getConfig: () => config,
        adaptersDir: path.join(root, 'resources', 'media'),
        workspaceRoot: root,
        sdServers: () => new Map([[BACKEND.name, fakeServer()]]),
        lifecycle,
        gpuProbe: async () => SHORT_GPUS,
        ffmpegTools: { ffmpeg: '/bin/ffmpeg', ffprobe: '/bin/ffprobe' },
        log: () => {},
      }),
    );

    // Path 1: generate_image without references — the shipped txt2img call.
    const plain = await image.handler({ prompt: 'a quiet harbor at dawn' }, context).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    expect(plain?.message).toMatch(/only 4[.,]000 MB free on GPU 2/);
    expect(plain?.message).toContain(FREED_BLOCK);
    expect(localCalls).toHaveLength(1);

    // Path 2: generate_image with reference_paths — the async job path.
    const reference = path.join(root, 'sketch.png');
    await fs.writeFile(reference, PNG);
    const edit = await image
      .handler({ prompt: 'make it a 3d render', reference_paths: [reference] }, context)
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );
    expect(edit?.message).toMatch(/only 4[.,]000 MB free on GPU 2/);
    expect(edit?.message).toContain(FREED_BLOCK);
    expect(jobCalls).toHaveLength(1);

    // Path 3: generate_video's still step — the hoisted gate L1-a added.
    const still = await video
      .handler({ prompt: 'a slow lateral move over the harbor' }, context)
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );
    expect(
      still?.message.startsWith('generate_video: the still for this clip could not be rendered:'),
    ).toBe(true);
    expect(still?.message).toMatch(/only 4[.,]000 MB free on GPU 2/);
    expect(still?.message).toContain(FREED_BLOCK);

    // One state, one block: the free ran on all three paths and unloaded
    // nothing (the own model is held by another conversation), and no refusal
    // tells the agent to stop its own chat model.
    expect(unloads).toEqual([]);
    expect(plain?.message).not.toContain('Stop whatever holds that card');
    expect(edit?.message).not.toContain('Stop whatever holds that card');
    expect(still?.message).not.toContain('Stop whatever holds that card');
  });
});
