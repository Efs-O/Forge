/** `generate_music` routes by lyrics choice: text-bearing modes use ACE-Step, `none` uses Stable Audio 3. Lyrics are workspace files, never inline blob arguments. */
import * as path from 'path';
import type { MediaConfig } from '../../config/mediaSchema';
import { displayPath } from '../displayPath';
import { resolveRealWorkspacePath } from '../../util/WorkspacePaths';
import { resolveFfmpeg } from '../ffmpegLocate';
import {
  adapterEngineName,
  engineNotConfiguredMessage,
  mediaSetupReport,
  resolveMusicEngine,
  resolveMusicEngineForLyrics,
  setupLinesFor,
  adapterRunnerMessage,
  setupMessage,
} from './mediaEngineSetup';
import {
  COMFYUI_JOB_TIMEOUT_SECONDS,
  COMFYUI_STARTUP_TIMEOUT_SECONDS,
  comfyUiBlock,
} from './mediaJobFile';
import {
  MUSIC_DEFINITION,
  MUSIC_PROMPT_ARGUMENT_LIMIT,
  MUSIC_TOOL_NAME,
  withMusicEngineEnum,
} from './generateMusicSchema';
import {
  isFileQuiet,
  prepareRunFolders,
  removeRunFolderAfterFailedSetup,
  type MediaRunFolders,
} from './mediaRun';
import { copyRunInputFile, isSupportedMusicAudioPath } from './mediaInputFiles';
import { enumArg, pathArg, textArg } from './mediaArgs';
import { optionalBooleanArg, optionalNumberArg } from '../toolArgs';
import {
  normaliseMusicKeyArg,
  refuseInvalidMusicRequest,
  refuseOverlongAceStyle,
} from './generateMusicGuards';
import { replicateModeResult, replicateSourceNote } from './mediaLyrics';
import type { MediaRenderHandoff, MediaRenderStart } from './mediaRenderRunner';
import {
  createMusicOnFinished,
  explicitTempoKeyResultLine,
  requireMusicField,
  startMusicAnalysisStage,
  startMusicDirectStage,
  type MusicRunPlan,
  type MusicSelection,
  type ParsedMusicArgs,
} from './generateMusicRunner';
import type { FfmpegTools } from '../ffmpegLocate';
import {
  assertMediaEngineVram,
  defaultProbeDuration,
  toolWorkspaceRoot,
  type MediaToolDeps,
} from './mediaToolDeps';
import type { RegisteredTool, ToolHandlerContext } from '../ToolRegistry';

export function makeGenerateMusicTool(deps: MediaToolDeps): RegisteredTool {
  const media = (): MediaConfig | undefined => deps.getConfig().media;
  return {
    definition: MUSIC_DEFINITION,
    // Same approval shape as `generate_video`: a configured local program plus a
    // workspace write, and no card, because the conversation already decided.
    permission: 'headless',
    additionalPermissions: ['write'],
    mutation: { paths: () => [], showDiff: false },
    advertise: () => media()?.enabled === true,
    describe: () => withMusicEngineEnum(media()),
    handler: (args, context) => runGenerateMusic(deps, args, context),
  };
}

function kindLabel(lyricsMode: string): string {
  return lyricsMode === 'none'
    ? 'stable_audio (Stable Audio 3 post-trained)'
    : 'ace_step (ACE-Step 1.5)';
}

function parseMusicArgs(args: Record<string, unknown>, media: MediaConfig): ParsedMusicArgs {
  const lyricsMode = enumArg(
    args,
    'lyrics',
    MUSIC_TOOL_NAME,
    ['user', 'agent', 'analysis', 'none'],
    { required: true },
  );
  const style = textArg(args, 'style', MUSIC_TOOL_NAME, MUSIC_PROMPT_ARGUMENT_LIMIT);
  const lyricsPathArg = pathArg(args, 'lyrics_path', MUSIC_TOOL_NAME);
  const sourceAudioArg = pathArg(args, 'source_audio_path', MUSIC_TOOL_NAME);
  const analyzeArg = optionalBooleanArg(args, 'analyze', MUSIC_TOOL_NAME);
  const replicate = optionalBooleanArg(args, 'replicate', MUSIC_TOOL_NAME) === true;
  const requestedEngine = media.music.engines.length
    ? enumArg(
        args,
        'engine',
        MUSIC_TOOL_NAME,
        media.music.engines.map((engine) => engine.id),
      )
    : textArg(args, 'engine', MUSIC_TOOL_NAME, 120);
  const seconds = optionalNumberArg(args, 'seconds', MUSIC_TOOL_NAME, { min: 1, max: 3_600 });
  const seed = optionalNumberArg(args, 'seed', MUSIC_TOOL_NAME, { integer: true, min: 0 });
  const bpm = optionalNumberArg(args, 'bpm', MUSIC_TOOL_NAME, { integer: true, min: 30, max: 300 });
  const keyArg = textArg(args, 'key', MUSIC_TOOL_NAME, 24);
  const timeSignature = enumArg(args, 'time_signature', MUSIC_TOOL_NAME, ['2', '3', '4', '6']);
  const analyze = analyzeArg ?? sourceAudioArg !== undefined;

  refuseInvalidMusicRequest({
    lyricsMode,
    ...(style !== undefined ? { style } : {}),
    ...(lyricsPathArg !== undefined ? { lyricsPath: lyricsPathArg } : {}),
    ...(sourceAudioArg !== undefined ? { sourceAudio: sourceAudioArg } : {}),
    analyze,
    replicate,
  });

  return {
    lyricsMode,
    style,
    lyricsPathArg,
    sourceAudioArg,
    analyze,
    replicate,
    requestedEngine,
    seconds,
    seed,
    bpm,
    key: keyArg === undefined ? undefined : normaliseMusicKeyArg(keyArg),
    timeSignature,
  };
}

function resolveAndCheckMusicEngine(
  deps: MediaToolDeps,
  media: MediaConfig,
  workspaceRoot: string,
  ffmpegTools: FfmpegTools,
  parsed: ParsedMusicArgs,
): MusicSelection {
  const config = deps.getConfig();
  const selection = parsed.requestedEngine
    ? resolveMusicEngine(media, parsed.requestedEngine)
    : resolveMusicEngineForLyrics(media, parsed.lyricsMode);
  if (!selection) {
    throw new Error(
      parsed.requestedEngine
        ? `generate_music: "${parsed.requestedEngine}" is not a configured media.music.engines id ` +
            `(configured: ${media.music.engines.map((engine) => engine.id).join(', ') || 'none'}). ` +
            'Omit engine to let the lyrics choice route it.'
        : engineNotConfiguredMessage(
            MUSIC_TOOL_NAME,
            kindLabel(parsed.lyricsMode),
            media.music.engines.map((engine) => engine.id),
          ),
    );
  }
  if (selection.engine.kind === 'comfyui_sa3' && parsed.lyricsMode !== 'none') {
    throw new Error(
      `generate_music: engine "${selection.id}" is Stable Audio 3, which cannot sing, so it is ` +
        `refused for lyrics: ${parsed.lyricsMode}. Use an ace_step engine id for words, or lyrics: none ` +
        'for an instrumental on this one.',
    );
  }
  if (selection.engine.kind === 'ace_standalone') refuseOverlongAceStyle(parsed.style);
  const runnerMissing = adapterRunnerMessage(media, MUSIC_TOOL_NAME);
  if (runnerMissing) throw new Error(runnerMissing);
  const report = mediaSetupReport(media, workspaceRoot, {
    resolveFfmpeg: () => ffmpegTools,
    stillBackendNames: (config.image_generation?.backends ?? [])
      .filter((backend) => backend.provider === 'sdcpp')
      .map((backend) => backend.name),
  });
  if (
    !setupLinesFor(report, 'music', selection, selection.engine).some(
      (line) => line === `music ${selection.id}: configured`,
    )
  ) {
    throw new Error(setupMessage(report, 'music', selection, selection.engine, MUSIC_TOOL_NAME));
  }
  if (parsed.analyze && !report.entries.includes('music analyzer: configured')) {
    throw new Error(
      `${MUSIC_TOOL_NAME}: source-audio analysis is unavailable. ` +
        report.entries.filter((line) => line.startsWith('media.music.analyzer')).join(' ') +
        ' Set media.music.analyzer.launcher (and its .venv runtime), or pass analyze: false with a style prompt.',
    );
  }
  return selection;
}

async function resolveMusicSourceAudio(
  sourceAudioArg: string | undefined,
  workspaceRoot: string,
): Promise<string | undefined> {
  if (!sourceAudioArg) return undefined;
  const resolved = await resolveRealWorkspacePath(sourceAudioArg, workspaceRoot);
  if (!(await isFileQuiet(resolved))) {
    throw new Error(
      `generate_music: source_audio_path "${sourceAudioArg}" is not a file inside the workspace.`,
    );
  }
  if (!isSupportedMusicAudioPath(resolved)) {
    throw new Error(
      `generate_music: source_audio_path must be MP3, OGG/Opus, M4A, WAV, FLAC, AAC or WebM audio, not ` +
        `"${path.basename(resolved)}".`,
    );
  }
  return resolved;
}

async function resolveMusicDuration(
  deps: MediaToolDeps,
  media: MediaConfig,
  selection: MusicSelection,
  sourceAudio: string | undefined,
  ffmpegTools: FfmpegTools,
  requestedSeconds: number | undefined,
): Promise<{ secondsValue: number; secondsNotes: string[] }> {
  let secondsValue = requestedSeconds;
  const secondsNotes: string[] = [];
  if (secondsValue === undefined) {
    if (sourceAudio) {
      const probed = await (deps.probeDuration ?? defaultProbeDuration)(sourceAudio, ffmpegTools);
      secondsValue = probed !== undefined && probed > 0 ? probed : media.music.default_seconds;
      secondsNotes.push(
        probed !== undefined && probed > 0
          ? `length taken from the source (${Math.round(probed)} s)`
          : 'length from media.music.default_seconds: ffprobe gave no duration for the source',
      );
    } else {
      secondsValue = media.music.default_seconds;
    }
  }
  if (selection.engine.kind === 'comfyui_sa3' && secondsValue > selection.engine.max_seconds) {
    secondsNotes.push(
      `length capped at the engine's max_seconds of ${selection.engine.max_seconds}s ` +
        `(asked for ${secondsValue}s)`,
    );
    secondsValue = selection.engine.max_seconds;
  }
  return { secondsValue: secondsValue ?? media.music.default_seconds, secondsNotes };
}

function formatMusicResult(plan: MusicRunPlan, started: MediaRenderStart): string {
  const { parsed, folders, selection, adapterEngine, secondsValue, secondsNotes, sourceAudio } =
    plan;
  const { analyze, seed, lyricsMode, replicate } = parsed;
  const engine = selection.engine;
  const tempoKeyLine = explicitTempoKeyResultLine(parsed);
  return [
    `generate_music: ${analyze ? 'analysis stage started; the render stage starts when it ends' : 'render started'} in the background.`,
    `Run id ${folders.runId}, folder ${displayPath(folders.runDir)}.`,
    `Engine ${selection.id} (${adapterEngine}) on GPU ${engine.cuda_devices.join(', ')}: ` +
      `${secondsValue} s${seed !== undefined ? `, seed ${seed}` : ''}${
        secondsNotes.length ? ` (${secondsNotes.join('; ')})` : ''
      }.`,
    ...(tempoKeyLine ? [tempoKeyLine] : []),
    `Lyrics: ${
      lyricsMode === 'none'
        ? 'none: instrumental'
        : `${lyricsMode}, from "${displayPath(requireMusicField(plan.lyricsPathResolved, 'lyrics_path'))}"`
    }.`,
    ...(sourceAudio
      ? [
          `Source ${displayPath(sourceAudio)}: ${
            analyze
              ? 'Music Flamingo DLT analyses it first; the render caption comes from that analysis' +
                (replicate ? replicateSourceNote(engine.kind) : ' as your style prompt')
              : 'kept with the run; no analysis stage was asked for'
          }.`,
        ]
      : []),
    ...(replicate ? [replicateModeResult(engine.kind)] : []),
    ...(lyricsMode === 'analysis'
      ? [
          'lyrics: analysis uses Flamingo\u2019s partial, unverified hearing. lyrics: user is how the ' +
            'real words get in.',
        ]
      : []),
    `Models unloaded to free those cards: ${started.unloaded.length ? started.unloaded.join(', ') : 'none: no loaded model overlaps them'}.`,
    `Execution ${started.executionId}${started.pid ? ` (pid ${started.pid})` : ''}. ` +
      'This chat is woken when the render ends, with the run manifest summary; the track lands at ' +
      `${displayPath(path.join(folders.runDir, 'output', 'track.mp3'))}.`,
  ].join('\n');
}

async function runGenerateMusic(
  deps: MediaToolDeps,
  args: Record<string, unknown>,
  context: ToolHandlerContext | undefined,
): Promise<string> {
  const config = deps.getConfig();
  const media = config.media;
  if (!media?.enabled) {
    throw new Error(
      'generate_music: media generation is off (media.enabled). Add a media: block to config.yaml ' +
        'with media.enabled: true and a music engine, then call it again.',
    );
  }
  const workspaceRoot = toolWorkspaceRoot(deps);
  const parsed = parseMusicArgs(args, media);
  const ffmpegTools = deps.ffmpegTools ?? resolveFfmpeg(media.ffmpeg, 'media.ffmpeg');
  const selection = resolveAndCheckMusicEngine(deps, media, workspaceRoot, ffmpegTools, parsed);

  let sourceAudio = await resolveMusicSourceAudio(parsed.sourceAudioArg, workspaceRoot);
  const lyricsPathResolved = parsed.lyricsPathArg
    ? await resolveRealWorkspacePath(parsed.lyricsPathArg, workspaceRoot, { allowMissing: true })
    : undefined;

  // Both of these need no run folder, and both used to throw after one had been
  // made: the VRAM gate reads engine config only, and a source the probe cannot
  // measure is refused before anything is copied. Asking them first is what keeps a
  // refused call from leaving an orphan folder with just the copied input in it.
  await assertMediaEngineVram(deps, selection.engine, {
    label: `generate_music: engine "${selection.id}"`,
    configKey: `media.music.engines[${selection.index}]`,
    modelPath:
      selection.engine.kind === 'ace_standalone'
        ? selection.engine.checkpoints
        : selection.engine.checkpoint,
    nothingRan: 'no music was generated',
    alternativeMessage: 'another configured music engine or a GPU with enough free VRAM',
  });

  // The length comes from the workspace source. `copyRunInputFile` below is a plain
  // `fs.copyFile`, so the copy measures the same thing, and reading the original
  // first means a probe refusal costs no folder and no copy.
  const { secondsValue, secondsNotes } = await resolveMusicDuration(
    deps,
    media,
    selection,
    sourceAudio,
    ffmpegTools,
    parsed.seconds,
  );

  // From here a run folder exists, so every throw has to answer for it. The hand-off
  // flag says whether a render child really took over, which is the only thing that
  // makes a folder worth keeping.
  const handoff: MediaRenderHandoff = { handedOff: false };
  let folders: MediaRunFolders | undefined;
  let plan: MusicRunPlan;
  let started: MediaRenderStart;
  try {
    folders = await prepareRunFolders(media, 'music', workspaceRoot);
    if (sourceAudio) {
      // Still copied, and the job, the result text and `media_job.py` all name the
      // copy: the run folder has to stay self-contained.
      sourceAudio = await copyRunInputFile(sourceAudio, folders.inputDir, 'source-audio');
    }
    plan = {
      workspaceRoot,
      media,
      ffmpegTools,
      selection,
      adapterEngine: adapterEngineName(selection.engine),
      folders,
      sourceAudio,
      lyricsPathResolved,
      secondsValue,
      secondsNotes,
      timeoutMs: (COMFYUI_STARTUP_TIMEOUT_SECONDS + COMFYUI_JOB_TIMEOUT_SECONDS) * 1_000,
      comfy: comfyUiBlock(media.comfyui, folders.runDir, workspaceRoot),
      parsed,
      context,
      handoff,
    };
    const onFinished = createMusicOnFinished(
      deps,
      folders,
      workspaceRoot,
      ffmpegTools,
      context?.conversationId,
    );
    started = parsed.analyze
      ? await startMusicAnalysisStage(deps, plan, onFinished)
      : await startMusicDirectStage(deps, plan, onFinished);
  } catch (error) {
    // Setup failed while nothing was running — a lyrics file that turned out to be
    // missing, an engine that takes none, a job file that could not be written — so
    // the folder this call made goes and the original error is rethrown unchanged.
    // Once a child was spawned the folder stays its owner's, even if the manager
    // then refused to record it: that cleanup kill answers nothing, so removing
    // here could take the folder out from under a process still writing into it.
    if (folders && !handoff.handedOff) await removeRunFolderAfterFailedSetup(folders.runDir);
    throw error;
  }
  // Outside the catch on purpose: the render is running, and a formatting fault must
  // not delete the folder a live child is writing into.
  return formatMusicResult(plan, started);
}
