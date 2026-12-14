/** Stage job construction, analysis-to-render handoff, and Telegram delivery for `generate_music`. */
import * as path from 'path';
import type { MediaConfig } from '../../config/mediaSchema';
import type { BackgroundExecutionCompletion } from '../BackgroundExecutionManager';
import type { FfmpegTools } from '../ffmpegLocate';
import type { ToolHandlerContext } from '../ToolRegistry';
import { MUSIC_TOOL_NAME, POWERSHELL } from './generateMusicSchema';
import { prepareTelegramPreview, workspaceRelativePath } from './mediaDelivery';
import { adapterEngineName, resolveMusicEngine } from './mediaEngineSetup';
import {
  MEDIA_JOB_SCHEMA_VERSION,
  absolutePath,
  aceBlock,
  analyzerBlock,
  comfyUiBlock,
  musicBlock,
  writeJobFile,
  type MediaJobFile,
  type MusicTempoKeyValues,
} from './mediaJobFile';
import {
  extractAnalysisEstimates,
  explicitTempoKeyValues,
  mergeTempoKeyValues,
  sa3TempoKeyReport,
  tempoKeyOriginNotes,
  tempoKeyPromptSentence,
} from './musicTempoKey';
import {
  captionOriginReport,
  flamingoCaption,
  flamingoLyrics,
  readAnalysis,
  resolveSuppliedLyrics,
  writeInstrumentalLyrics,
  writeLyricsFile,
  type MediaLyricsResolution,
} from './mediaLyrics';
import {
  startMediaRender,
  type MediaRenderHandoff,
  type MediaRenderRequest,
  type MediaRenderStart,
} from './mediaRenderRunner';
import { adapterInvocation, writeRunNotes, type MediaRunFolders } from './mediaRun';
import { noConversationDeliveryReason, type MediaDeliveryReport } from './mediaRunDelivery';
import type { MediaGpuFreeingResult } from './mediaGpuFreeing';
import { assertMediaEngineVram, renderDepsFrom, type MediaToolDeps } from './mediaToolDeps';

export type MusicSelection = NonNullable<ReturnType<typeof resolveMusicEngine>>;

export interface ParsedMusicArgs {
  lyricsMode: 'user' | 'agent' | 'analysis' | 'none';
  style: string | undefined;
  lyricsPathArg: string | undefined;
  sourceAudioArg: string | undefined;
  analyze: boolean;
  replicate: boolean;
  requestedEngine: string | undefined;
  seconds: number | undefined;
  seed: number | undefined;
  /** Tempo the call itself set; `undefined` means the analysis or the engine decides. */
  bpm: number | undefined;
  /** Key, already in the engine's form (`C minor`); `undefined` means undecided. */
  key: string | undefined;
  /** Beats per bar, one of 2, 3, 4 or 6; `undefined` means undecided. */
  timeSignature: string | undefined;
  /** Output file stem; `undefined` keeps the default `track.*` names. */
  label: string | undefined;
  /** The audio to edit with Stable Audio 3; `undefined` means text2music. */
  initAudioPathArg: string | undefined;
  /** Where the edited region starts; `undefined` means defaulted or absent. */
  maskStartSeconds: number | undefined;
  /** Where the edited region ends; `undefined` means defaulted or absent. */
  maskEndSeconds: number | undefined;
  /** How much of the source to regenerate (audio-to-audio); `undefined` means absent. */
  denoise: number | undefined;
  /** The optional tone stage; `undefined` means off. */
  eq: 'bright' | 'warm' | undefined;
}

export interface MusicRunPlan {
  workspaceRoot: string;
  media: MediaConfig;
  ffmpegTools: FfmpegTools;
  selection: MusicSelection;
  adapterEngine: ReturnType<typeof adapterEngineName>;
  folders: MediaRunFolders;
  sourceAudio: string | undefined;
  /** The copied Stable Audio 3 edit source; `undefined` means text2music. */
  initAudio: string | undefined;
  /** Resolved continuation mask bounds; absent for text2music and audio-to-audio. */
  maskBounds: { start: number; end: number } | undefined;
  lyricsPathResolved: string | undefined;
  secondsValue: number;
  secondsNotes: string[];
  timeoutMs: number;
  comfy: ReturnType<typeof comfyUiBlock>;
  parsed: ParsedMusicArgs;
  context: ToolHandlerContext | undefined;
  /**
   * Shared with the render request, so the tool that created this plan can see
   * whether a stage really started before it decides to delete the run folder.
   */
  handoff: MediaRenderHandoff;
}

export function requireMusicField<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new Error(`${MUSIC_TOOL_NAME}: ${label} is required.`);
  }
  return value;
}

export function createMusicOnFinished(
  deps: MediaToolDeps,
  folders: MediaRunFolders,
  workspaceRoot: string,
  ffmpegTools: FfmpegTools,
  conversationId: string | undefined,
  label: string | undefined,
): (completion: BackgroundExecutionCompletion) => Promise<MediaDeliveryReport | undefined> {
  const deliverMediaFile = deps.deliverMediaFile;
  return async (completion: BackgroundExecutionCompletion) => {
    if (completion.status !== 'completed') return undefined;
    const trackPath = path.join(
      folders.runDir,
      'output',
      label === undefined ? 'track.mp3' : `${label}.mp3`,
    );
    // A run with no conversation attached — a job, a background lane — used to get
    // no finished hook at all, so its delivery line was written zero times for
    // exactly the unattended runs the missing report was about.
    if (!conversationId || !deliverMediaFile) {
      return {
        label: 'track',
        filePath: trackPath,
        chats: 0,
        reason: noConversationDeliveryReason(trackPath),
      };
    }
    const workspacePath = workspaceRelativePath(trackPath, workspaceRoot);
    if (!workspacePath) throw new Error('the completed track is outside the workspace');
    const preview = await prepareTelegramPreview(trackPath, 'audio', ffmpegTools.ffmpeg);
    const previewPath = preview ? workspaceRelativePath(preview, workspaceRoot) : undefined;
    if (preview && !previewPath) {
      throw new Error('the audio preview is outside the workspace');
    }
    // The count used to be discarded, so a finished track that reached no chat and
    // a track that reached one looked the same from the chat. The report goes back
    // to the runner, which writes it: a notes write that fails is not a delivery
    // that failed.
    const delivery = await deliverMediaFile({
      conversationId,
      kind: 'audio',
      workspacePath,
      ...(previewPath ? { previewPath } : {}),
      text: 'Forge: music render completed.',
    });
    return {
      label: 'track',
      filePath: trackPath,
      chats: delivery.chats,
      ...(delivery.reason ? { reason: delivery.reason } : {}),
    };
  };
}

function buildMusicStageTwoJob(
  plan: MusicRunPlan,
  caption: string,
  lyrics: MediaLyricsResolution | undefined,
  tempoKey: MusicTempoKeyValues,
  toolReports: readonly string[] = [],
): MediaJobFile {
  const { folders, adapterEngine, parsed, selection, ffmpegTools, workspaceRoot, comfy } = plan;
  // SA3 has no tempo or key settings of its own, so anything the user asked
  // for goes into the prompt text, as the last sentence. Nothing given leaves
  // the prompt exactly as the caption builders wrote it.
  const sa3Sentence =
    selection.engine.kind === 'comfyui_sa3' ? tempoKeyPromptSentence(tempoKey) : undefined;
  // The edit source and its region go into `inputs` the way the mode contract
  // decided: mask bounds for a continuation, neither for audio-to-audio (the
  // guards refused every ambiguous combination before the job was written).
  const inputs: Record<string, string | number> = {};
  if (lyrics) inputs.lyrics_path = lyrics.path;
  if (plan.initAudio !== undefined) {
    inputs.init_audio_path = plan.initAudio;
    if (plan.maskBounds !== undefined) {
      inputs.mask_start_seconds = plan.maskBounds.start;
      inputs.mask_end_seconds = plan.maskBounds.end;
    }
  }
  const base: MediaJobFile = {
    schema_version: MEDIA_JOB_SCHEMA_VERSION,
    run_id: folders.runId,
    run_dir: folders.runDir,
    kind: 'music',
    engine: adapterEngine,
    prompt: sa3Sentence ? `${caption} ${sa3Sentence}` : caption,
    seconds: plan.secondsValue,
    ...(parsed.seed !== undefined ? { seed: parsed.seed } : {}),
    ...(parsed.label !== undefined ? { label: parsed.label } : {}),
    cuda_devices: selection.engine.cuda_devices,
    ffmpeg: ffmpegTools.ffmpeg,
    ffprobe: ffmpegTools.ffprobe,
    ...(toolReports.length ? { tool_reports: [...toolReports] } : {}),
    // Stable Audio 3 has no lyrics input at all; a sung engine always does.
    ...(Object.keys(inputs).length ? { inputs } : {}),
  };
  if (selection.engine.kind === 'ace_standalone') {
    base.ace = aceBlock(selection.engine, workspaceRoot, tempoKey);
  } else {
    base.comfyui = comfy;
    base.models = {
      checkpoint: absolutePath(selection.engine.checkpoint, workspaceRoot),
      text_encoder: absolutePath(selection.engine.text_encoder, workspaceRoot),
    };
    base.music = musicBlock(selection.engine.max_seconds, {
      ...(parsed.denoise !== undefined ? { denoise: parsed.denoise } : {}),
      ...(parsed.eq !== undefined ? { eq: parsed.eq } : {}),
    });
  }
  return base;
}

function buildMusicStageRequest(
  deps: MediaToolDeps,
  plan: MusicRunPlan,
  jobFile: string,
  stageLabel: string,
  onFinished: (
    completion: BackgroundExecutionCompletion,
  ) => Promise<MediaDeliveryReport | undefined>,
  /** False for a stage that loads something else (the analyzer), where these numbers describe no model that will start. */
  loadsMusicEngine: boolean,
): MediaRenderRequest {
  const { media, folders, selection, context, handoff } = plan;
  const invocation = adapterInvocation(
    deps.adaptersDir,
    media.comfyui.python,
    jobFile,
    folders.runDir,
    selection.engine.cuda_devices,
    { ...(context?.conversationId ? { FORGE_CONVERSATION_ID: context.conversationId } : {}) },
  );
  return {
    runId: folders.runId,
    runDir: folders.runDir,
    kind: 'music',
    engineId: stageLabel,
    cudaDevices: selection.engine.cuda_devices,
    command: invocation.command,
    args: invocation.args,
    cwd: invocation.cwd,
    jobFile,
    env: invocation.env,
    timeoutMs: plan.timeoutMs,
    ...(context?.conversationId ? { conversationId: context.conversationId } : {}),
    ...(context?.abortSignal ? { abortSignal: context.abortSignal } : {}),
    onFinished,
    handoff,
    // The guard runs AFTER the cards were freed, so a refusal describes the card
    // as the render left it and names the one model it would not unload. Its
    // numbers are the render engine's own checkpoint and `min_free_vram_mb`, so it
    // belongs only on a stage that loads that checkpoint: on the analysis path it
    // used to measure the music model before Flamingo ran, while the stage that
    // really loads it was never measured at all. The analyzer's config carries no
    // VRAM floor, so that stage gets no guard rather than a wrong one.
    ...(loadsMusicEngine
      ? {
          vramGuard: (freed: MediaGpuFreeingResult) =>
            assertMediaEngineVram(deps, selection.engine, {
              label: `generate_music: engine "${selection.id}"`,
              configKey: `media.music.engines[${selection.index}]`,
              modelPath:
                selection.engine.kind === 'ace_standalone'
                  ? selection.engine.checkpoints
                  : selection.engine.checkpoint,
              nothingRan: 'no music was generated',
              alternativeMessage: 'another configured music engine or a GPU with enough free VRAM',
              freed,
            }),
        }
      : {}),
  };
}

async function resolveRenderStageLyrics(
  plan: MusicRunPlan,
  analysis: Awaited<ReturnType<typeof readAnalysis>>,
  reports: string[],
): Promise<MediaLyricsResolution | undefined> {
  const { lyricsMode } = plan.parsed;
  if (lyricsMode === 'analysis') {
    const extracted = flamingoLyrics(analysis, plan.folders.runDir);
    const resolvedLyricsPath = requireMusicField(plan.lyricsPathResolved, 'lyrics_path');
    const trimReport = await writeLyricsFile(resolvedLyricsPath, extracted.text);
    if (trimReport) reports.push(trimReport);
    return {
      path: resolvedLyricsPath,
      text: extracted.text,
      source: extracted.source,
      reports: [],
    };
  }
  if (lyricsMode === 'none') {
    return plan.selection.engine.kind === 'ace_standalone'
      ? await writeInstrumentalLyrics(plan.folders.runDir)
      : undefined;
  }
  return await resolveSuppliedLyrics(
    requireMusicField(plan.lyricsPathResolved, 'lyrics_path'),
    lyricsMode,
    plan.folders.inputDir,
  );
}

/** Prepare the final stage from this run's analysis while the lease is held; missing evidence fails closed. */
async function prepareMusicRenderStage(
  deps: MediaToolDeps,
  plan: MusicRunPlan,
  onFinished: (
    completion: BackgroundExecutionCompletion,
  ) => Promise<MediaDeliveryReport | undefined>,
): Promise<MediaRenderRequest | undefined> {
  const { folders, selection, parsed } = plan;
  const analysis = await readAnalysis(folders.runDir, MUSIC_TOOL_NAME);
  const caption = parsed.replicate
    ? flamingoCaption(analysis, selection.engine.kind)
    : { text: requireMusicField(parsed.style, 'style'), reports: [] };
  const reports = [...caption.reports];
  const lyrics = await resolveRenderStageLyrics(plan, analysis, reports);
  if (!lyrics && !(parsed.lyricsMode === 'none' && selection.engine.kind === 'comfyui_sa3')) {
    throw new Error(
      `generate_music: engine "${selection.id}" takes no lyrics file, and lyrics: none needs one ` +
        'for this route. Nothing was rendered.',
    );
  }
  if (lyrics) reports.push(...lyrics.reports);
  const explicit = explicitTempoKeyValues(parsed);
  const analysisTempoKey = extractAnalysisEstimates(analysis);
  const tempoKey = mergeTempoKeyValues(explicit, analysisTempoKey.values);
  reports.push(...tempoKeyOriginNotes(explicit, tempoKey, analysisTempoKey.ignored));
  const sa3Line = sa3TempoKeyReport(selection.engine.kind, tempoKey);
  if (sa3Line) reports.push(sa3Line);
  reports.push(`Lyrics: ${lyrics?.source ?? 'none: Stable Audio instrumental'}`);
  reports.push(`Caption: ${captionOriginReport(parsed.replicate, selection.engine.kind)}`);
  await writeRunNotes(folders.runDir, reports);
  const jobFile = await writeJobFile(
    folders.runDir,
    buildMusicStageTwoJob(plan, caption.text, lyrics, tempoKey, reports),
  );
  return buildMusicStageRequest(deps, plan, jobFile, selection.id, onFinished, true);
}

export async function startMusicAnalysisStage(
  deps: MediaToolDeps,
  plan: MusicRunPlan,
  onFinished: (
    completion: BackgroundExecutionCompletion,
  ) => Promise<MediaDeliveryReport | undefined>,
): Promise<MediaRenderStart> {
  const { folders, selection, parsed, ffmpegTools, media, workspaceRoot, context } = plan;
  const analysisJob: MediaJobFile = {
    schema_version: MEDIA_JOB_SCHEMA_VERSION,
    run_id: folders.runId,
    run_dir: folders.runDir,
    kind: 'music',
    engine: 'flamingo_dlt',
    seconds: plan.secondsValue,
    ...(parsed.seed !== undefined ? { seed: parsed.seed } : {}),
    cuda_devices: selection.engine.cuda_devices,
    ffmpeg: ffmpegTools.ffmpeg,
    ffprobe: ffmpegTools.ffprobe,
    inputs: { source_audio_path: requireMusicField(plan.sourceAudio, 'source_audio_path') },
    analyzer: analyzerBlock(media.music.analyzer, POWERSHELL, workspaceRoot),
  };
  const analysisJobFile = await writeJobFile(folders.runDir, analysisJob, 'job.analyze.json');
  return startMediaRender(
    {
      ...buildMusicStageRequest(
        deps,
        plan,
        analysisJobFile,
        `${selection.id}+analyze`,
        onFinished,
        false,
      ),
      // The render stage is prepared only once the analysis exists: its caption
      // and, in analysis mode, its lyric text are read from this run's own
      // files, never retyped by the model.
      next: () => prepareMusicRenderStage(deps, plan, onFinished),
    },
    renderDepsFrom(deps, context),
  );
}

export async function startMusicDirectStage(
  deps: MediaToolDeps,
  plan: MusicRunPlan,
  onFinished: (
    completion: BackgroundExecutionCompletion,
  ) => Promise<MediaDeliveryReport | undefined>,
): Promise<MediaRenderStart> {
  const { folders, selection, parsed, lyricsPathResolved, context } = plan;
  const caption = requireMusicField(parsed.style, 'style');
  const lyrics =
    parsed.lyricsMode === 'none'
      ? selection.engine.kind === 'ace_standalone'
        ? await writeInstrumentalLyrics(folders.runDir)
        : undefined
      : await resolveSuppliedLyrics(
          requireMusicField(lyricsPathResolved, 'lyrics_path'),
          parsed.lyricsMode,
          folders.inputDir,
        );
  const reports = lyrics
    ? [...lyrics.reports, `Lyrics: ${lyrics.source}`]
    : ['Lyrics: none: instrumental'];
  const tempoKey = explicitTempoKeyValues(parsed);
  const sa3Line = sa3TempoKeyReport(selection.engine.kind, tempoKey);
  if (sa3Line) reports.push(sa3Line);
  // No analysis in this stage: every value the render sends is an argument.
  reports.push(...tempoKeyOriginNotes(tempoKey, tempoKey, {}));
  const jobFile = await writeJobFile(
    folders.runDir,
    buildMusicStageTwoJob(plan, caption, lyrics, tempoKey, reports),
  );
  await writeRunNotes(folders.runDir, reports);
  return startMediaRender(
    buildMusicStageRequest(deps, plan, jobFile, selection.id, onFinished, true),
    renderDepsFrom(deps, context),
  );
}
