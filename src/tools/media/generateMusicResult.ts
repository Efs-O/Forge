import * as path from 'path';
import { displayPath } from '../displayPath';
import { explicitTempoKeyResultLine } from './musicTempoKey';
import { requireMusicField, type MusicRunPlan } from './generateMusicRunner';
import { replicateModeResult, replicateSourceNote } from './mediaLyrics';
import { describeGpuFreeing, unloadedOwnModelNote } from './mediaGpuFreeing';
import type { MediaRenderStart } from './mediaRenderRunner';

/**
 * The `generate_music` result text: the header line, the execution notice, the
 * edit-source line, and the assembled result. They read a finished `MusicRunPlan`
 * and a `MediaRenderStart`, so they live apart from the run orchestration in
 * `generateMusicTool.ts`; `formatMusicResult` is re-exported from there.
 */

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

export { formatMusicResult };
