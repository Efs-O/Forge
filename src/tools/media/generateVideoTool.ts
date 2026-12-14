/** `generate_video` creates a short clip on the configured local engine using bounded text and named scalar inputs; it declares no approval metadata. */
import type { ForgeConfig, MediaConfig } from '../../config/types';
import { resolveFfmpeg, type FfmpegTools } from '../ffmpegLocate';
import type { ToolDefinition } from '../../llm/types';
import {
  adapterEngineName,
  defaultVideoEngineMessage,
  mediaSetupReport,
  resolveVideoEngine,
  setupLinesFor,
  adapterRunnerMessage,
  setupMessage,
} from './mediaEngineSetup';
import { VIDEO_PROMPT_LIMIT_CHARS } from './mediaJobFile';
import type { MediaRenderHandoff, MediaRenderStart } from './mediaRenderRunner';
import {
  appendRunNotes,
  prepareRunFolders,
  removeRunFolderAfterFailedSetup,
  type MediaRunFolders,
} from './mediaRun';
import { displayPath } from '../displayPath';
import { enumArg, pathArg, textArg } from './mediaArgs';
import { optionalNumberArg } from '../toolArgs';
import { assertDevicesVramAvailable } from '../imageGeneration/sdcppVramGate';
import { freeGpusForEngine } from './mediaGpuFreeing';
import {
  formatVideoResult,
  resolveVideoStill,
  sdcppBackendNames,
  startVideoRenderJob,
  type ParsedVideoArgs,
  type VideoRunPlan,
  type VideoSelection,
} from './generateVideoRunner';
import { renderDepsFrom, toolWorkspaceRoot, type MediaToolDeps } from './mediaToolDeps';
import type { RegisteredTool, ToolHandlerContext } from '../ToolRegistry';

const TOOL_NAME = 'generate_video';

/** The static, canonical definition (`scripts/tool-audit-catalog.mjs` extracts it). */
const DEFINITION = {
  type: 'function',
  function: {
    name: TOOL_NAME,
    description:
      'Render a short video clip with the configured engine. With no image_path, a still is made ' +
      'first from the configured image backend. The render starts in the background and this call ' +
      'returns the run id, the run folder and what it will do; the chat is woken with the run ' +
      'manifest when it ends. When the render completes, the finished clip is queued to any ' +
      'remote chat watching this turn, within the per-turn file limit; do not also send_file ' +
      'it. With no chat watching, the wake names the file on disk. The engine takes the ' +
      'media GPU lease and may unload other loaded models to free its cards; the next turn loads ' +
      'them again. This chat\u2019s own model is unloaded too when it wants one of those cards, ' +
      'and the render is then awaited here instead of waking the chat later.',
    parameters: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          maxLength: VIDEO_PROMPT_LIMIT_CHARS,
          description:
            'The motion and scene text: what moves, how the camera behaves, the mood. Bounded; ' +
            'the engine gets it as it is.',
        },
        image_path: {
          type: 'string',
          description:
            'A workspace-relative or absolute still to animate. Absent means "make a still first" ' +
            'with the media.video.still_backend image entry.',
        },
        engine: {
          type: 'string',
          description: 'A configured media.video.engines id. Omit it for the default engine.',
        },
        seconds: {
          type: 'number',
          description: 'Clip length in seconds; default media.video.default_seconds.',
        },
        width: {
          type: 'integer',
          minimum: 64,
          description: 'Override media.video.default_size width.',
        },
        height: {
          type: 'integer',
          minimum: 64,
          description: 'Override media.video.default_size height.',
        },
        fps: {
          type: 'integer',
          minimum: 1,
          maximum: 60,
          description: 'Override media.video.default_fps.',
        },
        seed: {
          type: 'integer',
          minimum: 0,
          description:
            'Reproduce a clip. Absent means the adapter picks one and the manifest records it.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
} satisfies ToolDefinition;

/** The configured ids, offered as the enum the model was actually shown. */
function withEngineEnum(media: MediaConfig | undefined): ToolDefinition {
  const engines = media?.video?.engines ?? [];
  const resolvedDefault = media ? resolveVideoEngine(media) : undefined;
  const description = !engines.length
    ? 'A configured media.video.engines id. Omit it for the default engine.'
    : resolvedDefault
      ? `A configured media.video.engines id. Omit it for the default engine, ${resolvedDefault.id}.`
      : 'A configured media.video.engines id. No default engine is configured, so name one.';
  const engine: Record<string, unknown> = {
    type: 'string',
    description,
    ...(engines.length ? { enum: engines.map((configuredEngine) => configuredEngine.id) } : {}),
  };
  return {
    ...DEFINITION,
    function: {
      ...DEFINITION.function,
      parameters: {
        ...DEFINITION.function.parameters,
        properties: {
          ...DEFINITION.function.parameters.properties,
          engine,
        },
      },
    },
  };
}

export function makeGenerateVideoTool(deps: MediaToolDeps): RegisteredTool {
  const media = (): MediaConfig | undefined => deps.getConfig().media;
  return {
    definition: DEFINITION,
    // Spawning a configured local program is what `shell` already grants; the
    // run folder is a write. No `approval` metadata, so no card: rendering was
    // decided in the conversation (the plan's Part 3 rule).
    permission: 'headless',
    additionalPermissions: ['write'],
    mutation: { paths: () => [], showDiff: false },
    // Registered only while `media.enabled` is true, and self-suppressing so a
    // config reload that turns it off hides the tool without a window reload.
    advertise: () => media()?.enabled === true,
    describe: () => withEngineEnum(media()),
    handler: (args, context) => runGenerateVideo(deps, args, context),
  };
}

function parseVideoArgs(args: Record<string, unknown>, media: MediaConfig): ParsedVideoArgs {
  const prompt = textArg(args, 'prompt', TOOL_NAME, VIDEO_PROMPT_LIMIT_CHARS, {
    required: true,
  });
  const imagePath = pathArg(args, 'image_path', TOOL_NAME);
  // With no engine configured there is no enum to check: the plain read keeps
  // the refusal the useful one ("no video engine is configured").
  const requestedEngine = media.video.engines.length
    ? enumArg(
        args,
        'engine',
        TOOL_NAME,
        media.video.engines.map((e) => e.id),
      )
    : textArg(args, 'engine', TOOL_NAME, 120);
  const seconds = optionalNumberArg(args, 'seconds', TOOL_NAME, { min: 0.5, max: 600 });
  const width = optionalNumberArg(args, 'width', TOOL_NAME, { integer: true, min: 64, max: 4_096 });
  const height = optionalNumberArg(args, 'height', TOOL_NAME, {
    integer: true,
    min: 64,
    max: 4_096,
  });
  const fps = optionalNumberArg(args, 'fps', TOOL_NAME, { integer: true, min: 1, max: 60 });
  const seed = optionalNumberArg(args, 'seed', TOOL_NAME, { integer: true, min: 0 });
  return { prompt, imagePath, requestedEngine, seconds, width, height, fps, seed };
}

function resolveAndCheckVideoEngine(
  config: ForgeConfig,
  media: MediaConfig,
  workspaceRoot: string,
  ffmpegTools: FfmpegTools,
  requestedEngine: string | undefined,
): VideoSelection {
  const selection = resolveVideoEngine(media, requestedEngine);
  if (!selection) {
    throw new Error(
      requestedEngine
        ? `generate_video: "${requestedEngine}" is not a configured media.video.engines id ` +
            `(configured: ${media.video.engines.map((e) => e.id).join(', ') || 'none'}). ` +
            'Pass a configured engine id, or omit engine to use the LTX-2.5 default.'
        : defaultVideoEngineMessage(media, TOOL_NAME),
    );
  }
  const runnerMissing = adapterRunnerMessage(media, TOOL_NAME);
  if (runnerMissing) throw new Error(runnerMissing);
  const report = mediaSetupReport(media, workspaceRoot, {
    resolveFfmpeg: () => ffmpegTools,
    stillBackendNames: sdcppBackendNames(config),
  });
  if (
    !setupLinesFor(report, 'video', selection, selection.engine).some(
      (line) => line === `video ${selection.id}: configured`,
    )
  ) {
    throw new Error(setupMessage(report, 'video', selection, selection.engine, TOOL_NAME));
  }
  return selection;
}

/**
 * How long one frame step (8 frames) is at this fps, as the number a person
 * would write: three decimals, no trailing zeros. The raw division answered
 * `a multiple of 0.26666666666666666 s`, which reads like a measured figure and
 * is really 8/30.
 */
function frameStepSeconds(fps: number): string {
  return String(Number((8 / fps).toFixed(3)));
}

function validateLtx25GridAndFrames(
  engine: VideoSelection['engine'],
  media: MediaConfig,
  size: { width: number; height: number },
  secondsValue: number,
  fpsValue: number,
): void {
  if (adapterEngineName(engine) !== 'ltx25') return;
  // LTX-2.5 works on a 64-pixel grid in both dimensions, so a size off it fails
  // deep inside the graph, after the cards were leased, the chat model was
  // unloaded and a still was rendered. Refuse here, where no lease has been
  // taken and nothing has been spawned.
  const offGrid = [size.width, size.height].filter((value) => value % 64 !== 0);
  if (offGrid.length) {
    throw new Error(
      `generate_video: ${offGrid.join(' and ')} is not a multiple of 64, and every LTX-2.5 ` +
        `dimension must be: try ${offGrid
          .map((value) => Math.round(value / 64) * 64)
          .join(' and ')}, or omit width/height for media.video.default_size ` +
        `(${media.video.default_size.join('x')}). No GPU lease was taken and nothing ` +
        'was started.',
    );
  }
  // The adapter computes frames = round(seconds x fps) + 1 and refuses anything
  // but 8k+1, so the tool refuses before a GPU starts.
  const frames = Math.round(secondsValue * fpsValue) + 1;
  if (frames < 9 || (frames - 1) % 8) {
    throw new Error(
      `generate_video: ${secondsValue} s at ${fpsValue} fps is ${frames} frames, which LTX-2.5 ` +
        'cannot render: duration x fps must land on 8k+1 frames. Ask for a duration that does ' +
        `at ${fpsValue} fps — each step is 8 frames, so ${frameStepSeconds(fpsValue)} s at that ` +
        'fps — or change fps.',
    );
  }
}

/**
 * F-23 (2026-12-14): the engine's own VRAM gate as a cheap fail-fast, run before
 * the still is rendered and before any lease or render. The still is ~40 s of GPU
 * work; an `engine: "h3"` request with no `image_path` used to die in the image
 * backend's refusal and never reach the h3 check. No lease, no render, no run
 * folder. The authoritative guard stays where it is (`generateVideoRunner.ts:305`,
 * under the lease), because the still's model can take VRAM on the same card
 * between the two checks. The field list mirrors that guard and must stay in step.
 *
 * It carries the same free-on-refusal seam the image path uses (F-22), because a
 * fail-fast that refuses before trying to free is F-03 again — the bug F-03 fixed,
 * measured here by the F-03 test passing only because the probe answered the first
 * read as free. Built through `renderDepsFrom` so the guards that path has are not
 * lost: the calling conversation's own server hold is scoped out of `isBusy`
 * (BL-031), and the own-model identity is resolved from the model name the call
 * itself carries. A card short only because a foreign model holds it is
 * unloaded and re-read; a card short because of this conversation's own model, or
 * held by something Forge cannot see, still refuses up front — with what was tried.
 */
async function failFastEngineVram(
  deps: MediaToolDeps,
  selection: VideoSelection,
  context: ToolHandlerContext | undefined,
): Promise<void> {
  const engine = selection.engine;
  const { lifecycle, ownModel } = renderDepsFrom(deps, context);
  await assertDevicesVramAvailable({
    label: `generate_video: engine "${selection.id}"`,
    configKey: `media.video.engines[${selection.index}]`,
    deviceConfigKey: `media.video.engines[${selection.index}].cuda_devices`,
    cudaDevices: engine.cuda_devices,
    minFreeVramMb: engine.min_free_vram_mb,
    modelPath: engine.models.diffusion,
    alternatives: [],
    alternativeMessage: 'another configured video engine or a GPU with enough free VRAM',
    nothingRan: 'no video was generated',
    holdersHint: 'another model or GPU process',
    freeing: {
      cards: engine.cuda_devices,
      free: () =>
        freeGpusForEngine(
          engine.cuda_devices,
          { lifecycle, ...(ownModel ? { ownModel } : {}) },
          context?.abortSignal,
        ),
      // The settle after an unload is the deps' injectable timer, so a unit test
      // never sleeps on the default 500 ms reclaim wait.
      ...(deps.wait ? { settle: deps.wait } : {}),
    },
    ...(deps.gpuProbe ? { probe: deps.gpuProbe } : {}),
  });
}

/**
 * Write the refusal into a run folder that is being kept for its rendered still.
 * The failure that needs reporting is already reaching the chat, so a notes write
 * that cannot happen is swallowed here rather than allowed to replace it.
 */
async function recordRefusal(runDir: string, reason: string): Promise<void> {
  try {
    await appendRunNotes(runDir, [`Refused before the render started: ${reason}`]);
  } catch {
    // The folder and the error stand on their own.
  }
}

async function runGenerateVideo(
  deps: MediaToolDeps,
  args: Record<string, unknown>,
  context: ToolHandlerContext | undefined,
): Promise<string> {
  const config = deps.getConfig();
  const media = config.media;
  if (!media?.enabled) {
    throw new Error(
      'generate_video: media generation is off (media.enabled). Add a media: block to ' +
        'config.yaml with media.enabled: true and a video engine, then call it again.',
    );
  }
  const workspaceRoot = toolWorkspaceRoot(deps);
  const parsed = parseVideoArgs(args, media);
  const ffmpegTools = deps.ffmpegTools ?? resolveFfmpeg(media.ffmpeg, 'media.ffmpeg');
  const selection = resolveAndCheckVideoEngine(
    config,
    media,
    workspaceRoot,
    ffmpegTools,
    parsed.requestedEngine,
  );

  const engine = selection.engine;
  const size = {
    width: parsed.width ?? media.video.default_size[0],
    height: parsed.height ?? media.video.default_size[1],
  };
  const fpsValue = parsed.fps ?? media.video.default_fps;
  const secondsValue = parsed.seconds ?? media.video.default_seconds;
  validateLtx25GridAndFrames(engine, media, size, secondsValue, fpsValue);
  // F-23: the engine's config is checked above; this is its VRAM gate, before any
  // GPU work — no run folder, no lease, no still render. It may unload a foreign
  // model to clear the card (F-03), which is why it is not a bare read.
  await failFastEngineVram(deps, selection, context);

  // From here a run folder exists, so every throw has to answer for it. A refused
  // render used to leave a folder with an empty `output/`, a `job.json` and nothing
  // on disk saying why; the hand-off flag says whether a render child really took
  // the folder over, which is the only thing that makes it worth keeping.
  const handoff: MediaRenderHandoff = { handedOff: false };
  let folders: MediaRunFolders | undefined;
  let plan: VideoRunPlan;
  let stillNote: string;
  let aspectNote: string | undefined;
  let stillSource: string | undefined;
  let stillWasRendered = false;
  let jobFile: string;
  let started: MediaRenderStart;
  try {
    folders = await prepareRunFolders(media, 'video', workspaceRoot);
    plan = {
      config,
      media,
      workspaceRoot,
      ffmpegTools,
      selection,
      size,
      fpsValue,
      secondsValue,
      folders,
      parsed,
      context,
      handoff,
    };
    const still = await resolveVideoStill(deps, plan);
    stillNote = still.stillNote;
    aspectNote = still.aspectNote;
    stillSource = still.stillSource;
    stillWasRendered = still.generated;
    ({ jobFile, started } = await startVideoRenderJob(deps, plan, still.stillSource, aspectNote));
  } catch (error) {
    // Setup failed while nothing was running — a still that turned out not to be a
    // file, a card the render could not be given — so the folder this call made
    // goes and the original error is rethrown unchanged. Once a child was spawned
    // the folder stays its owner's, even if the manager then refused to record it.
    //
    // One refusal is not free to undo: on the text-to-video path the image backend
    // has already rendered a still by the time the CLIP's card is refused, and
    // deleting the folder threw that GPU render away — the next attempt paid for it
    // again and could not have reused it even if it knew. That folder stays, the
    // refusal is written into it, and the error names the still so `image_path` can
    // reuse it. A still copied from the user's own file is not worth keeping: the
    // original is still on disk.
    if (folders && !handoff.handedOff) {
      if (stillWasRendered && stillSource) {
        const message = error instanceof Error ? error.message : String(error);
        await recordRefusal(folders.runDir, message);
        throw new Error(
          `${message} The rendered still is kept at ${displayPath(stillSource)}: pass it as ` +
            `image_path to reuse it. The run folder ${displayPath(folders.runDir)} holds it ` +
            'and says why this attempt stopped.',
        );
      }
      await removeRunFolderAfterFailedSetup(folders.runDir);
    }
    throw error;
  }
  // Outside the catch on purpose: the render is running, and a formatting fault must
  // not delete the folder a live child is writing into.
  return formatVideoResult(plan, jobFile, stillNote, aspectNote, started);
}
