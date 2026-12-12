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
import { prepareRunFolders } from './mediaRun';
import { enumArg, pathArg, textArg } from './mediaArgs';
import { optionalNumberArg } from '../toolArgs';
import {
  formatVideoResult,
  resolveVideoStill,
  sdcppBackendNames,
  startVideoRenderJob,
  type ParsedVideoArgs,
  type VideoRunPlan,
  type VideoSelection,
} from './generateVideoRunner';
import { toolWorkspaceRoot, type MediaToolDeps } from './mediaToolDeps';
import type { RegisteredTool, ToolHandlerContext } from '../ToolRegistry';

const TOOL_NAME = 'generate_video';

/** The static, canonical definition (`scripts/tool-audit-catalog.mjs` extracts it). */
const DEFINITION = {
  type: 'function',
  function: {
    name: TOOL_NAME,
    description:
      'Render a short video clip with the configured engine. With no image_path, a still is made first ' +
      'from the configured image backend. The render starts in the background and this call ' +
      'returns the run id, the run folder and what it will do; the chat is woken with the run ' +
      'manifest when it ends. When the render completes, the finished clip is queued to the remote ' +
      'chat watching this conversation, within the per-turn file limit; do not also send_file it. ' +
      'The engine takes ' +
      'the media GPU lease and may unload the chat model to free its cards; the next turn loads its ' +
      'model again.',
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
        `at this fps (for ${fpsValue} fps, a multiple of ${8 / fpsValue} s), or change fps.`,
    );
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

  const folders = await prepareRunFolders(media, 'video', workspaceRoot);
  const plan: VideoRunPlan = {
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
  };
  const { stillSource, stillNote } = await resolveVideoStill(deps, plan);
  const { jobFile, started } = await startVideoRenderJob(deps, plan, stillSource);

  return formatVideoResult(plan, jobFile, stillNote, started);
}
