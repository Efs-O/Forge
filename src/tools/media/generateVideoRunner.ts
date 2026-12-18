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
import { describeGpuFreeing, unloadedOwnModelNote } from './mediaGpuFreeing';
import { copyRunInputFile } from './mediaInputFiles';
import { aspectMismatchNote, probePictureSize } from './mediaInputSize';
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
import {
  startMediaRender,
  type MediaRenderHandoff,
  type MediaRenderStart,
} from './mediaRenderRunner';
import { adapterInvocation, isFileQuiet, writeRunNotes, type MediaRunFolders } from './mediaRun';
import { noConversationDeliveryReason, type MediaDeliveryReport } from './mediaRunDelivery';
import { renderMediaStill, stillSizeName } from './mediaStill';
import {
  assertMediaEngineVram,
  freeingForCall,
  renderDepsFrom,
  type MediaToolDeps,
} from './mediaToolDeps';
import type { LocalRenderDeps } from '../imageGeneration/generateImageToolLocal';
import { generateSdcppImage, type SdServerHandle } from '../imageGeneration/sdcppImageBackend';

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
  /**
   * Shared with the render request, so the tool that created this run folder can
   * tell whether a child took it over before deciding to remove it.
   */
  handoff: MediaRenderHandoff;
}

/** The configured local sd-server backends, narrowed once for both uses. */
function sdcppBackends(config: ForgeConfig): SdcppImageBackendConfig[] {
  return (config.image_generation?.backends ?? []).filter(
    (backend): backend is SdcppImageBackendConfig => backend.provider === 'sdcpp',
  );
}

export function sdcppBackendNames(config: ForgeConfig): string[] {
  return sdcppBackends(config).map((backend) => backend.name);
}

/**
 * The still target when this call will render a still locally: the configured
 * sdcpp backend `resolveVideoStill` names, with the running server this window
 * owns. `ok: false` carries the reason `resolveVideoStill` refuses with, and
 * makes the hoisted still gate skip (L1-a, C8b 2026-12-18): when no local still
 * render will happen, there is nothing local to gate.
 */
export function resolveLocalStillTarget(
  deps: MediaToolDeps,
  config: ForgeConfig,
  backendName: string,
):
  | { ok: true; backend: SdcppImageBackendConfig; server: SdServerHandle }
  | { ok: false; reason: string } {
  const backend = sdcppBackends(config).find((candidate) => candidate.name === backendName);
  const server = deps.sdServers?.().get(backendName);
  if (!backendName) return { ok: false, reason: 'not set' };
  if (!backend) {
    return {
      ok: false,
      reason: `not a configured sdcpp backend (configured: ${sdcppBackendNames(config).join(', ') || 'none'})`,
    };
  }
  if (!server) return { ok: false, reason: 'a backend whose server this window cannot own' };
  return { ok: true, backend, server };
}

/**
 * What this engine really does when the still it was handed is not the clip's
 * shape, said from the shipped graphs: LTX-2.5 scales the still to a 1536 px
 * longer side with lanczos and keeps its aspect ratio, then generates at the
 * requested size; a workflow graph takes the still as its first frame. Neither
 * crops to fit, which is why the framing changes.
 */
function engineReconciliation(
  engine: VideoSelection['engine'],
  clip: { width: number; height: number },
): string {
  return engine.kind === 'ltx25'
    ? `the shipped graph scales your still so its longer side is 1536 px (lanczos, aspect ` +
        `kept) and generates the clip at ${clip.width}x${clip.height}`
    : `the workflow takes the still as its first frame and produces the clip at ` +
        `${clip.width}x${clip.height}`;
}

export async function resolveVideoStill(
  deps: MediaToolDeps,
  plan: VideoRunPlan,
): Promise<{
  stillSource: string;
  stillNote: string;
  aspectNote: string | undefined;
  /** True only when this call spent a GPU render making the still, not copying one. */
  generated: boolean;
}> {
  const { config, media, folders, workspaceRoot, parsed, size, context, selection, ffmpegTools } =
    plan;
  const reconcile = engineReconciliation(selection.engine, size);
  if (parsed.imagePath) {
    const resolved = await resolveRealWorkspacePath(parsed.imagePath, workspaceRoot);
    if (!(await isFileQuiet(resolved))) {
      throw new Error(
        `generate_video: image_path "${parsed.imagePath}" is not a file inside the workspace. ` +
          'Pass a workspace-relative path to the still, or omit it to make one.',
      );
    }
    const stillSource = await copyRunInputFile(resolved, folders.inputDir, 'source-still');
    // Measured on the staged copy, which is exactly the bytes the adapter gets.
    const source = await probePictureSize(ffmpegTools, stillSource);
    return {
      stillSource,
      stillNote: `from the user's image "${displayPath(resolved)}"`,
      aspectNote: source ? aspectMismatchNote(source, size, reconcile) : undefined,
      // The user's own file is still on disk, so losing this copy costs nothing.
      generated: false,
    };
  }
  const backendName = media.video.still_backend.trim();
  const target = resolveLocalStillTarget(deps, config, backendName);
  if (!target.ok) {
    throw new Error(
      `generate_video: text-to-video needs media.video.still_backend to name a configured ` +
        `sdcpp image entry whose sd-server is running in this window. ` +
        `"${backendName || '(empty)'}" is ${target.reason}. Set still_backend, or pass image_path ` +
        'to animate a still you already have.',
    );
  }
  const { backend, server } = target;
  // L1-a item 2 (C8b, 2026-12-18): the still render rides the same local render
  // deps `generate_image` passes — the freeing wrapper around the txt2img call —
  // so a card that goes short between the hoisted gate and the render is freed
  // and re-read, and that refusal carries the freed-context tail too. The still
  // never has references, so the job path and the ffmpeg fields stay out.
  const freeing = freeingForCall({ lifecycle: deps.lifecycle, getConfig: deps.getConfig }, context);
  const localDeps: LocalRenderDeps = {
    generateLocal: (request) =>
      (deps.generateLocal ?? generateSdcppImage)({
        ...request,
        freeing: {
          cards: [request.backend.cuda_device],
          free: () => freeing.free([request.backend.cuda_device], context?.abortSignal),
          ...(context?.abortSignal ? { signal: context.abortSignal } : {}),
          // The settle after an unload is the deps' injectable timer, as on the
          // engine gate, so a unit test never sleeps on the reclaim wait.
          ...(deps.wait ? { settle: deps.wait } : {}),
        },
      }),
  };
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
      localDeps,
      ...(context?.abortSignal ? { signal: context.abortSignal } : {}),
    },
  );
  return {
    stillSource: still.path,
    stillNote:
      `made by image_generation.backends.${backendName} at ${still.width}x${still.height} ` +
      `(seed ${still.seed})`,
    // The backend answers with the size it really rendered, so this needs no probe.
    aspectNote: aspectMismatchNote({ width: still.width, height: still.height }, size, reconcile),
    // A sd-server render this call paid for, with a seed nobody chose again.
    generated: true,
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
): (completion: BackgroundExecutionCompletion) => Promise<MediaDeliveryReport | undefined> {
  const conversationId = plan.context?.conversationId;
  const deliverMediaFile = deps.deliverMediaFile;
  return async (completion: BackgroundExecutionCompletion) => {
    if (completion.status !== 'completed') return undefined;
    const clipPath = path.join(plan.folders.runDir, 'output', 'clip.mp4');
    // A run with no conversation attached — a job, a background lane — used to get
    // no finished hook at all, so the delivery line was written zero times for
    // exactly the unattended runs the missing report was about.
    if (!conversationId || !deliverMediaFile) {
      return {
        label: 'clip',
        filePath: clipPath,
        chats: 0,
        reason: noConversationDeliveryReason(clipPath),
      };
    }
    const workspacePath = workspaceRelativePath(clipPath, plan.workspaceRoot);
    if (!workspacePath) throw new Error('the completed clip is outside the workspace');
    const preview = await prepareTelegramPreview(clipPath, 'video', plan.ffmpegTools.ffmpeg);
    const previewPath = preview ? workspaceRelativePath(preview, plan.workspaceRoot) : undefined;
    if (preview && !previewPath) {
      throw new Error('the video preview is outside the workspace');
    }
    // The count used to be discarded: with nothing watching the clip stayed on
    // disk, the wake said nothing, and the tool description had already told the
    // agent not to send the file itself. The report goes back to the runner,
    // which writes it: a notes write that fails is not a delivery that failed.
    const delivery = await deliverMediaFile({
      conversationId,
      kind: 'video',
      workspacePath,
      ...(previewPath ? { previewPath } : {}),
      text: 'Forge: video render completed.',
    });
    return {
      label: 'clip',
      filePath: clipPath,
      chats: delivery.chats,
      ...(delivery.reason ? { reason: delivery.reason } : {}),
    };
  };
}

export async function startVideoRenderJob(
  deps: MediaToolDeps,
  plan: VideoRunPlan,
  stillSource: string,
  aspectNote: string | undefined,
): Promise<{ jobFile: string; started: MediaRenderStart }> {
  const { folders, selection, media, context } = plan;
  const engine = selection.engine;
  const jobFile = await writeJobFile(folders.runDir, buildVideoJobFile(plan, stillSource));
  // The still-shape warning belongs with the run, not only with this call: the
  // chat is woken minutes later, and that is where it decides whether the clip is
  // the picture it asked for.
  if (aspectNote) await writeRunNotes(folders.runDir, [aspectNote]);
  const invocation = adapterInvocation(
    deps.adaptersDir,
    media.comfyui.python,
    jobFile,
    folders.runDir,
    engine.cuda_devices,
    { ...(context?.conversationId ? { FORGE_CONVERSATION_ID: context.conversationId } : {}) },
  );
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
      // Always created now: a run with no conversation still has to report that
      // nothing was queued, so there is no "no hook" case left to guard.
      onFinished,
      handoff: plan.handoff,
      // The guard runs AFTER the cards were freed, so its refusal describes the
      // card as the render left it and can name the one model it would not unload.
      vramGuard: (freed) =>
        assertMediaEngineVram(deps, engine, {
          label: `generate_video: engine "${selection.id}"`,
          configKey: `media.video.engines[${selection.index}]`,
          modelPath: engine.models.diffusion,
          nothingRan: 'no video was generated',
          alternativeMessage: 'another configured video engine or a GPU with enough free VRAM',
          freed,
        }),
    },
    renderDepsFrom(deps, context),
  );
  return { jobFile, started };
}

export function formatVideoResult(
  plan: VideoRunPlan,
  jobFile: string,
  stillNote: string,
  aspectNote: string | undefined,
  started: MediaRenderStart,
): string {
  const { folders, selection, parsed, size, fpsValue, secondsValue } = plan;
  const engine = selection.engine;
  const clip = displayPath(path.join(folders.runDir, 'output', 'clip.mp4'));
  const finished = started.finished;
  const freed = {
    unloaded: started.unloaded,
    untouched: started.untouched,
    ...(started.unloadedOwnModel ? { unloadedOwnModel: started.unloadedOwnModel } : {}),
  };
  const lines = [
    finished
      ? `generate_video: render finished in the foreground after ${Math.round(
          finished.elapsedMs / 1000,
        )} s.`
      : started.cancelledWhileRendering
        ? 'generate_video: the turn was cancelled while the render was still running.'
        : 'generate_video: render started in the background.',
    `Run id ${folders.runId}, folder ${displayPath(folders.runDir)} (job file ${displayPath(jobFile)}).`,
    `Engine ${selection.id} on GPU ${engine.cuda_devices.join(', ')}: ${secondsValue} s at ` +
      `${size.width}x${size.height}, ${fpsValue} fps${parsed.seed !== undefined ? `, seed ${parsed.seed}` : ''}.`,
    `Still ${stillNote}; clip output ${clip}${finished ? '' : ' when it finishes'}.`,
    ...(aspectNote ? [aspectNote] : []),
    ...describeGpuFreeing(freed, engine.cuda_devices),
    ...(engine.kind === 'comfyui_workflow'
      ? [
          'Note: this engine wants its whole configured card. When this chat\u2019s own model is on ' +
            'it, this call unloads that model and waits for the render here, in the foreground; ' +
            'a model another conversation is using is never unloaded, and the render is refused.',
        ]
      : []),
  ];
  const ownNote = unloadedOwnModelNote(freed, engine.cuda_devices);
  if (ownNote) lines.push(ownNote);
  if (finished) {
    lines.push(finished.notice);
    lines.push(`Check the clip with view_video: ${clip}.`);
  } else if (started.cancelledWhileRendering) {
    lines.push(
      `Execution ${started.executionId} is still running and still holds the GPU lease until it ` +
        `ends; ${displayPath(folders.runDir)} carries its manifest when it does.`,
    );
  } else {
    lines.push(
      `Execution ${started.executionId}${started.pid ? ` (pid ${started.pid})` : ''}. ` +
        'This chat is woken when it ends, with the run manifest summary; check the clip with view_video.',
    );
  }
  return lines.join('\n');
}
