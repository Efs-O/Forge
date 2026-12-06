/** Still staging, job-file construction, and Telegram delivery for `generate_video`. */
import * as path from 'path';
import type { ForgeConfig, MediaConfig, SdcppImageBackendConfig } from '../../config/types';
import { displayPath } from '../displayPath';
import { resolveRealWorkspacePath } from '../../util/WorkspacePaths';
import type { BackgroundExecutionCompletion } from '../BackgroundExecutionManager';
import type { FfmpegTools } from '../ffmpegLocate';
import type { ToolHandlerContext } from '../ToolRegistry';
import { prepareTelegramPreview, workspaceRelativePath } from './mediaDelivery';
import { adapterEngineName, resolveVideoEngine } from './mediaEngineSetup';
import { copyRunInputFile } from './mediaInputFiles';
import {
  COMFYUI_JOB_TIMEOUT_SECONDS,
  COMFYUI_STARTUP_TIMEOUT_SECONDS,
  MEDIA_JOB_SCHEMA_VERSION,
  absolutePath,
  comfyUiBlock,
  videoBlock,
  writeJobFile,
  type MediaJobFile,
} from './mediaJobFile';
import { startMediaRender, type MediaRenderStart } from './mediaRenderRunner';
import { adapterInvocation, isFileQuiet, type MediaRunFolders } from './mediaRun';
import { renderMediaStill, stillSizeName } from './mediaStill';
import { assertMediaEngineVram, renderDepsFrom, type MediaToolDeps } from './mediaToolDeps';

export type VideoSelection = NonNullable<ReturnType<typeof resolveVideoEngine>>;

export interface ParsedVideoArgs {
  prompt: string;
  imagePath: string | undefined;
  requestedEngine: string | undefined;
  seconds: number | undefined;
  width: number | undefined;
  height: number | undefined;
  fps: number | undefined;
  seed: number | undefined;
}

export interface VideoRunPlan {
  config: ForgeConfig;
  media: MediaConfig;
  workspaceRoot: string;
  ffmpegTools: FfmpegTools;
  selection: VideoSelection;
  size: { width: number; height: number };
  fpsValue: number;
  secondsValue: number;
  folders: MediaRunFolders;
  parsed: ParsedVideoArgs;
  context: ToolHandlerContext | undefined;
}

/** The configured local sd-server backends, narrowed once for both uses. */
export function sdcppBackends(config: ForgeConfig): SdcppImageBackendConfig[] {
  return (config.image_generation?.backends ?? []).filter(
    (backend): backend is SdcppImageBackendConfig => backend.provider === 'sdcpp',
  );
}

export function sdcppBackendNames(config: ForgeConfig): string[] {
  return sdcppBackends(config).map((backend) => backend.name);
}

export async function resolveVideoStill(
  deps: MediaToolDeps,
  plan: VideoRunPlan,
): Promise<{ stillSource: string; stillNote: string }> {
  const { config, media, folders, workspaceRoot, parsed, size, context } = plan;
  if (parsed.imagePath) {
    const resolved = await resolveRealWorkspacePath(parsed.imagePath, workspaceRoot);
    if (!(await isFileQuiet(resolved))) {
      throw new Error(
        `generate_video: image_path "${parsed.imagePath}" is not a file inside the workspace. ` +
          'Pass a workspace-relative path to the still, or omit it to make one.',
      );
    }
    return {
      stillSource: await copyRunInputFile(resolved, folders.inputDir, 'source-still'),
      stillNote: `from the user's image "${displayPath(resolved)}"`,
    };
  }
  const backendName = media.video.still_backend.trim();
  const backend = sdcppBackends(config).find((candidate) => candidate.name === backendName);
  const server = deps.sdServers?.().get(backendName);
  if (!backend || !server) {
    const reason = !backendName
      ? 'not set'
      : !backend
        ? `not a configured sdcpp backend (configured: ${sdcppBackendNames(config).join(', ') || 'none'})`
        : 'a backend whose server this window cannot own';
    throw new Error(
      `generate_video: text-to-video needs media.video.still_backend to name a configured ` +
        `sdcpp image entry whose sd-server is running in this window. ` +
        `"${backendName || '(empty)'}" is ${reason}. Set still_backend, or pass image_path to animate a still you already have.`,
    );
  }
  const still = await (deps.renderStill ?? renderMediaStill)(
    {
      prompt: parsed.prompt,
      sizeName: stillSizeName(size),
      seed: parsed.seed ?? Math.floor(Math.random() * 2 ** 31),
      outDir: folders.inputDir,
    },
    {
      backend,
      server,
      alternatives: sdcppBackendNames(config).filter((name) => name !== backendName),
      ...(context?.abortSignal ? { signal: context.abortSignal } : {}),
    },
  );
  return {
    stillSource: still.path,
    stillNote:
      `made by image_generation.backends.${backendName} at ${still.width}x${still.height} ` +
      `(seed ${still.seed})`,
  };
}

function buildVideoJobFile(plan: VideoRunPlan, stillSource: string): MediaJobFile {
  const { folders, selection, media, workspaceRoot, ffmpegTools, parsed, size, fpsValue } = plan;
  const engine = selection.engine;
  const comfy = comfyUiBlock(media.comfyui, folders.runDir, workspaceRoot);
  const inputs: Record<string, string> = { image_path: stillSource };
  const job: MediaJobFile = {
    schema_version: MEDIA_JOB_SCHEMA_VERSION,
    run_id: folders.runId,
    run_dir: folders.runDir,
    kind: 'video',
    engine: adapterEngineName(engine),
    prompt: parsed.prompt,
    seconds: plan.secondsValue,
    ...(parsed.seed !== undefined ? { seed: parsed.seed } : {}),
    cuda_devices: engine.cuda_devices,
    ffmpeg: ffmpegTools.ffmpeg,
    ffprobe: ffmpegTools.ffprobe,
    comfyui: comfy,
    inputs,
    video: videoBlock(size, fpsValue),
  };
  if (engine.kind === 'ltx25') {
    job.models = Object.fromEntries(
      Object.entries(engine.models).flatMap(([name, value]) =>
        typeof value === 'string' && value.trim()
          ? [[name, absolutePath(value, workspaceRoot)]]
          : [],
      ),
    );
  }
  if (engine.kind === 'comfyui_workflow') {
    // H3 takes its explicit UNET and an upstream saved blueprint. Preserve the
    // staged user's still while adding the workflow the adapter needs.
    job.models = { diffusion: absolutePath(engine.models.diffusion, workspaceRoot) };
    job.inputs = {
      ...job.inputs,
      workflow_path: absolutePath(engine.workflow, workspaceRoot),
    };
    // The flag is always passed, including a reserve of 0: ComfyUI picks its
    // own default reserve when it is absent, and that default is not the
    // engine's answer. `reserve_vram_gb: 0` must reach ComfyUI as an explicit
    // `--reserve-vram 0`, so the config decides in both directions.
    comfy.startup_args = [...comfy.startup_args, '--reserve-vram', String(engine.reserve_vram_gb)];
  }
  return job;
}

function createVideoOnFinished(
  deps: MediaToolDeps,
  plan: VideoRunPlan,
): ((completion: BackgroundExecutionCompletion) => Promise<void>) | undefined {
  const conversationId = plan.context?.conversationId;
  const deliverMediaFile = deps.deliverMediaFile;
  if (!conversationId || !deliverMediaFile) return undefined;
  return async (completion: BackgroundExecutionCompletion) => {
    if (completion.status !== 'completed') return;
    const clipPath = path.join(plan.folders.runDir, 'output', 'clip.mp4');
    const workspacePath = workspaceRelativePath(clipPath, plan.workspaceRoot);
    if (!workspacePath) throw new Error('the completed clip is outside the workspace');
    const preview = await prepareTelegramPreview(clipPath, 'video', plan.ffmpegTools.ffmpeg);
    const previewPath = preview ? workspaceRelativePath(preview, plan.workspaceRoot) : undefined;
    if (preview && !previewPath) {
      throw new Error('the video preview is outside the workspace');
    }
    await deliverMediaFile({
      conversationId,
      kind: 'video',
      workspacePath,
      ...(previewPath ? { previewPath } : {}),
      text: 'Forge: video render completed.',
    });
  };
}

export async function startVideoRenderJob(
  deps: MediaToolDeps,
  plan: VideoRunPlan,
  stillSource: string,
): Promise<{ jobFile: string; started: MediaRenderStart }> {
  const { folders, selection, media, context } = plan;
  const engine = selection.engine;
  const jobFile = await writeJobFile(folders.runDir, buildVideoJobFile(plan, stillSource));
  const invocation = adapterInvocation(
    deps.adaptersDir,
    media.comfyui.python,
    jobFile,
    folders.runDir,
    engine.cuda_devices,
    { ...(context?.conversationId ? { FORGE_CONVERSATION_ID: context.conversationId } : {}) },
  );
  await assertMediaEngineVram(deps, engine, {
    label: `generate_video: engine "${selection.id}"`,
    configKey: `media.video.engines[${selection.index}]`,
    modelPath: engine.models.diffusion,
    nothingRan: 'no video was generated',
    alternativeMessage: 'another configured video engine or a GPU with enough free VRAM',
  });
  const onFinished = createVideoOnFinished(deps, plan);
  const started = await startMediaRender(
    {
      runId: folders.runId,
      runDir: folders.runDir,
      kind: 'video',
      engineId: selection.id,
      cudaDevices: engine.cuda_devices,
      command: invocation.command,
      args: invocation.args,
      cwd: invocation.cwd,
      jobFile,
      env: invocation.env,
      timeoutMs: (COMFYUI_STARTUP_TIMEOUT_SECONDS + COMFYUI_JOB_TIMEOUT_SECONDS) * 1_000,
      ...(context?.conversationId ? { conversationId: context.conversationId } : {}),
      ...(context?.abortSignal ? { abortSignal: context.abortSignal } : {}),
      ...(onFinished ? { onFinished } : {}),
    },
    renderDepsFrom(deps, context),
  );
  return { jobFile, started };
}

export function formatVideoResult(
  plan: VideoRunPlan,
  jobFile: string,
  stillNote: string,
  started: MediaRenderStart,
): string {
  const { folders, selection, parsed, size, fpsValue, secondsValue } = plan;
  const engine = selection.engine;
  const unloaded = started.unloaded.length
    ? started.unloaded.join(', ')
    : 'none: no loaded model overlaps those cards';
  return [
    'generate_video: render started in the background.',
    `Run id ${folders.runId}, folder ${displayPath(folders.runDir)} (job file ${displayPath(jobFile)}).`,
    `Engine ${selection.id} on GPU ${engine.cuda_devices.join(', ')}: ${secondsValue} s at ` +
      `${size.width}x${size.height}, ${fpsValue} fps${parsed.seed !== undefined ? `, seed ${parsed.seed}` : ''}.`,
    `Still ${stillNote}; clip output ${displayPath(path.join(folders.runDir, 'output', 'clip.mp4'))} when it finishes.`,
    `Models unloaded to free those cards: ${unloaded}.`,
    ...(engine.kind === 'comfyui_workflow'
      ? [
          'Note: an H3 render needs its configured 16 GB card reserved, so it unloads the chat model; ' +
            'the next turn loads it again.',
        ]
      : []),
    `Execution ${started.executionId}${started.pid ? ` (pid ${started.pid})` : ''}. ` +
      'This chat is woken when it ends, with the run manifest summary; check the clip with view_video.',
  ].join('\n');
}
