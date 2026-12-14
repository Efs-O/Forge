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
import { MUSIC_DEFINITION, MUSIC_TOOL_NAME, withMusicEngineEnum } from './generateMusicSchema';
import {
  isFileQuiet,
  prepareRunFolders,
  removeRunFolderAfterFailedSetup,
  type MediaRunFolders,
} from './mediaRun';
import { copyRunInputFile, isSupportedMusicAudioPath } from './mediaInputFiles';
import {
  parseMusicArgs,
  refuseInvalidMusicEditRequest,
  refuseOverlongAceStyle,
} from './generateMusicGuards';
import { replicateModeResult, replicateSourceNote } from './mediaLyrics';
import type { MediaRenderHandoff, MediaRenderStart } from './mediaRenderRunner';
import { describeGpuFreeing, unloadedOwnModelNote } from './mediaGpuFreeing';
import { explicitTempoKeyResultLine } from './musicTempoKey';
import {
  createMusicOnFinished,
  requireMusicField,
  startMusicAnalysisStage,
  startMusicDirectStage,
  type MusicRunPlan,
  type MusicSelection,
  type ParsedMusicArgs,
} from './generateMusicRunner';
import type { FfmpegTools } from '../ffmpegLocate';
import { defaultProbeDuration, toolWorkspaceRoot, type MediaToolDeps } from './mediaToolDeps';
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
  fieldName: string,
): Promise<string | undefined> {
  if (!sourceAudioArg) return undefined;
  const resolved = await resolveRealWorkspacePath(sourceAudioArg, workspaceRoot);
  if (!(await isFileQuiet(resolved))) {
    throw new Error(
      `generate_music: ${fieldName} "${sourceAudioArg}" is not a file inside the workspace.`,
    );
  }
  if (!isSupportedMusicAudioPath(resolved)) {
    throw new Error(
      `generate_music: ${fieldName} must be MP3, OGG/Opus, M4A, WAV, FLAC, AAC or WebM audio, not ` +
        `"${path.basename(resolved)}".`,
    );
  }
  return resolved;
}

/**
 * The Stable Audio 3 continuation region. Audio-to-audio (denoise, no mask
 * bounds) carries no bounds at all — the guards have already refused every
 * ambiguous combination, so the mode here is decided. Explicit bounds are
 * validated; defaulted bounds start at the measured length of the edit source
 * and end at the requested track length, so a continuation runs past the end
 * of the source and a region that does not grow is refused with the fix named.
 */
async function resolveMusicEditBounds(
  deps: MediaToolDeps,
  selection: MusicSelection,
  parsed: ParsedMusicArgs,
  initAudio: string | undefined,
  secondsValue: number,
  ffmpegTools: FfmpegTools,
): Promise<{ start: number; end: number } | undefined> {
  if (initAudio === undefined || parsed.denoise !== undefined) return undefined;
  const maxSeconds =
    selection.engine.kind === 'comfyui_sa3' ? selection.engine.max_seconds : undefined;
  let start = parsed.maskStartSeconds;
  let end = parsed.maskEndSeconds;
  if (start === undefined || end === undefined) {
    const probed = await (deps.probeDuration ?? defaultProbeDuration)(initAudio, ffmpegTools);
    if (probed === undefined || probed <= 0) {
      throw new Error(
        "generate_music: the edit source's length could not be measured, so the default " +
          'continuation region is unknown. Pass mask_start_seconds and mask_end_seconds, or a ' +
          'source whose length ffprobe can read.',
      );
    }
    start = probed;
    end = secondsValue;
  }
  if (start >= end) {
    throw new Error(
      `generate_music: the edit region must end after it starts (start ${start} s, end ${end} s). ` +
        'For a continuation past the end of the source, pass seconds beyond the source length, ' +
        'or explicit mask bounds.',
    );
  }
  if (maxSeconds !== undefined && end > maxSeconds) {
    throw new Error(
      `generate_music: mask_end_seconds ${end} s is past the engine's max_seconds of ${maxSeconds} s.`,
    );
  }
  return { start, end };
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

/**
 * Resolve every input that must be decided before a run folder exists: the source
 * and edit audio, the lyrics path, the VRAM gate, the track length, and the
 * continuation region. All of these can refuse cheaply — the VRAM gate reads engine
 * config only, and a source the probe cannot measure is refused before anything is
 * copied — so asking them first keeps a refused call from leaving an orphan folder.
 */
async function resolveMusicRunInputs(
  deps: MediaToolDeps,
  media: MediaConfig,
  workspaceRoot: string,
  ffmpegTools: FfmpegTools,
  selection: MusicSelection,
  parsed: ParsedMusicArgs,
): Promise<{
  sourceAudio: string | undefined;
  initAudio: string | undefined;
  lyricsPathResolved: string | undefined;
  secondsValue: number;
  secondsNotes: string[];
  maskBounds: { start: number; end: number } | undefined;
}> {
  const sourceAudio = await resolveMusicSourceAudio(
    parsed.sourceAudioArg,
    workspaceRoot,
    'source_audio_path',
  );
  const initAudio = await resolveMusicSourceAudio(
    parsed.initAudioPathArg,
    workspaceRoot,
    'init_audio_path',
  );
  const lyricsPathResolved = parsed.lyricsPathArg
    ? await resolveRealWorkspacePath(parsed.lyricsPathArg, workspaceRoot, { allowMissing: true })
    : undefined;

  // The free-VRAM guard no longer runs here: it belongs after the render has
  // freed the cards that overlap it, and that happens inside `startMediaRender`
  // (see `buildMusicStageRequest`). Nothing here costs a folder or a lease.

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
  // The continuation region, resolved and validated before any folder exists:
  // explicit bounds, or the source's own length to the requested track length.
  const maskBounds = await resolveMusicEditBounds(
    deps,
    selection,
    parsed,
    initAudio,
    secondsValue,
    ffmpegTools,
  );
  return {
    sourceAudio,
    initAudio,
    lyricsPathResolved,
    secondsValue,
    secondsNotes,
    maskBounds,
  };
}

/** One line naming the edit source and the mode it selects, when there is one. */
function formatEditSourceLine(plan: MusicRunPlan): string | undefined {
  const { parsed } = plan;
  if (plan.initAudio === undefined) return undefined;
  const mode =
    parsed.denoise !== undefined
      ? `whole-track variation (audio-to-audio) at denoise ${parsed.denoise}`
      : `continuation of the region ${plan.maskBounds?.start ?? '?'}-${plan.maskBounds?.end ?? '?'} s`;
  return (
    `Edit source ${displayPath(plan.initAudio)}: ${mode}` +
    `${parsed.eq !== undefined ? `, tone stage "${parsed.eq}"` : ''}.`
  );
}

/**
 * The execution line: with `analyze: true` the id returned here is the ANALYSIS
 * stage only (its wake is suppressed, and its manifest is moved aside when the
 * render starts), so the text must not read as the track being ready (the
 * false-completion entry in docs/FORGE_TOOL_BUGS.md).
 */
function formatExecutionNotice(
  plan: MusicRunPlan,
  started: MediaRenderStart,
  trackName: string,
): string {
  const { parsed, folders } = plan;
  const pid = started.pid ? ` (pid ${started.pid})` : '';
  const landing = `the track lands at ${displayPath(path.join(folders.runDir, 'output', trackName))}.`;
  if (started.finished) {
    return `Execution ${started.executionId}${pid} finished here, in the foreground; ${landing}`;
  }
  if (started.cancelledWhileRendering) {
    return (
      `Execution ${started.executionId}${pid} is still rendering after the turn was cancelled and ` +
      `still holds the GPU lease until it ends; ${landing} then.`
    );
  }
  if (parsed.analyze) {
    return (
      `Execution ${started.executionId}${pid} is the ANALYSIS stage: its exit does not mean the ` +
      'track is ready. The render stage starts as its own execution when the analysis ends, and ' +
      `this chat is woken when the render ends, with the run manifest summary; ${landing}`
    );
  }
  return (
    `Execution ${started.executionId}${pid}. This chat is woken when the render ends, with the ` +
    `run manifest summary; ${landing}`
  );
}

/** The first line: what happened to the render, and where the caller is sitting. */
function musicResultHeader(plan: MusicRunPlan, started: MediaRenderStart): string {
  const finished = started.finished;
  if (finished) {
    return (
      `generate_music: ${plan.parsed.analyze ? 'analysis and render stages finished' : 'render finished'} ` +
      `in the foreground after ${Math.round(finished.elapsedMs / 1000)} s.`
    );
  }
  if (started.cancelledWhileRendering) {
    return 'generate_music: the turn was cancelled while the render was still running.';
  }
  return `generate_music: ${plan.parsed.analyze ? 'analysis stage started; the render stage starts when it ends' : 'render started'} in the background.`;
}

function formatMusicResult(plan: MusicRunPlan, started: MediaRenderStart): string {
  const { parsed, folders, selection, adapterEngine, secondsValue, secondsNotes, sourceAudio } =
    plan;
  const { analyze, seed, lyricsMode, replicate, label } = parsed;
  const engine = selection.engine;
  const tempoKeyLine = explicitTempoKeyResultLine(parsed);
  const trackName = label === undefined ? 'track.mp3' : `${label}.mp3`;
  const editSourceLine = formatEditSourceLine(plan);
  const finished = started.finished;
  const freed = {
    unloaded: started.unloaded,
    untouched: started.untouched,
    ...(started.unloadedOwnModel ? { unloadedOwnModel: started.unloadedOwnModel } : {}),
  };
  const ownNote = unloadedOwnModelNote(freed, engine.cuda_devices);
  return [
    musicResultHeader(plan, started),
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
    ...(editSourceLine ? [editSourceLine] : []),
    ...(parsed.eq !== undefined && !editSourceLine
      ? [`Tone stage "${parsed.eq}": the equalizer sits between decode and save.`]
      : []),
    ...(replicate ? [replicateModeResult(engine.kind)] : []),
    ...(lyricsMode === 'analysis'
      ? [
          'lyrics: analysis uses Flamingo\u2019s partial, unverified hearing. lyrics: user is how the ' +
            'real words get in.',
        ]
      : []),
    ...describeGpuFreeing(freed, engine.cuda_devices),
    ...(ownNote ? [ownNote] : []),
    ...(finished ? [finished.notice] : []),
    formatExecutionNotice(plan, started, trackName),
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
  refuseInvalidMusicEditRequest({
    engineKind: selection.engine.kind,
    lyricsMode: parsed.lyricsMode,
    initAudioPath: parsed.initAudioPathArg,
    maskStartSeconds: parsed.maskStartSeconds,
    maskEndSeconds: parsed.maskEndSeconds,
    denoise: parsed.denoise,
    eq: parsed.eq,
  });

  const inputs = await resolveMusicRunInputs(
    deps,
    media,
    workspaceRoot,
    ffmpegTools,
    selection,
    parsed,
  );
  let sourceAudio = inputs.sourceAudio;
  let initAudio = inputs.initAudio;
  const { lyricsPathResolved, secondsValue, secondsNotes, maskBounds } = inputs;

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
    if (initAudio) {
      initAudio = await copyRunInputFile(initAudio, folders.inputDir, 'init-audio');
    }
    plan = {
      workspaceRoot,
      media,
      ffmpegTools,
      selection,
      adapterEngine: adapterEngineName(selection.engine),
      folders,
      sourceAudio,
      initAudio,
      maskBounds,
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
      parsed.label,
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
