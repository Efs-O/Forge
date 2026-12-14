import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { z } from 'zod';
import { ExecCommandError, spawnAndWait } from '../util/processSpawn';
import { arrayMax } from '../util/arrayMax';
import { FfmpegMissingError, type FfmpegTools } from './ffmpegLocate';
import { parseJson } from '../util/jsonInput';

export { FfmpegMissingError, resolveFfmpeg, type FfmpegTools } from './ffmpegLocate';

/**
 * ffmpeg discovery, probing and frame extraction.
 *
 * `probeVideo` and the frame extraction serve `view_video`; `probeMediaDuration`
 * answers "how long is this file" for the media tools (generate_music) on any
 * audio or video container, with no video-stream requirement.
 *
 * Deliberately free of any `vscode` import: every dependency here is Node, so
 * the module is unit-testable outside the extension host. Path containment and
 * workspace resolution belong to `videoTool.ts`, which is the vscode-aware half.
 */

/** Injection seam. The real runner shells out; tests assert on `argv`. */
export type RunFfmpeg = (
  bin: string,
  argv: string[],
  opts: { timeoutMs: number; signal?: AbortSignal },
) => Promise<{ code: number; stdout: string; stderr: string }>;

/**
 * The one `RunFfmpeg` implementation: shell out through the shared process
 * helper and answer in the shape every ffmpeg/ffprobe reader expects. The image
 * reference reader, the one-shot upscaler and the video still-shape probe all
 * take this same wrapper, so it lives beside the type and is exported once.
 */
export const defaultRunFfmpeg: RunFfmpeg = async (bin, argv, opts) => {
  const result = await spawnAndWait(bin, argv, path.dirname(bin), opts.timeoutMs, {}, opts.signal);
  return { code: result.exitCode ?? -1, stdout: result.stdout, stderr: result.stderr };
};

export interface VideoProbe {
  durationSeconds: number;
  width: number;
  height: number;
  hasAudio: boolean;
}

// ── probe ────────────────────────────────────────────────────────────────────

/** ffprobe is a metadata read; a clip that needs longer than this is pathological. */
const PROBE_TIMEOUT_MS = 20_000;

/** One stream of ffprobe's `-show_entries` JSON. */
const ffprobeStreamSchema = z.object({
  codec_type: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  duration: z.string().optional(),
});

/** ffprobe's `-of json` answer for streams plus the container. */
const ffprobeOutputSchema = z.object({
  streams: z.array(ffprobeStreamSchema).optional(),
  format: z.object({ duration: z.string().optional() }).optional(),
});

type FfprobeOutput = z.infer<typeof ffprobeOutputSchema>;

function parseSeconds(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** Last few lines of stderr — enough to diagnose, short enough not to flood context. */
export function tailOf(stderr: string, maxChars = 400): string {
  const trimmed = stderr.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `…${trimmed.slice(-maxChars)}`;
}

/** One ffprobe run's answer, checked against the schemas; each wrapper interprets it its own way. */
interface FfprobeJson {
  code: number;
  stderr: string;
  /** False when stdout was not JSON at all — the wrapper throws its own "not JSON" message. */
  parsedJson: boolean;
  /** The `-of json` answer checked against `ffprobeOutputSchema`; undefined when it did not check. */
  data: FfprobeOutput | undefined;
}

/**
 * One ffprobe call for all streams plus the container, parsed as JSON. Shared
 * by `probeVideo` and `probeMediaDuration`, which own their own error texts so
 * `view_video`'s stay byte-identical while a duration-only caller can answer
 * undefined. Owns only the missing-executable mapping; timeout and abort errors
 * from the runner propagate unchanged.
 */
async function runFfprobeJson(
  tools: FfmpegTools,
  file: string,
  signal: AbortSignal | undefined,
  run: RunFfmpeg,
): Promise<FfprobeJson> {
  // JSON, never a stderr regex: the `Duration:` scrape used by the reference
  // implementation breaks on any ffmpeg build that reworks its banner.
  const argv = [
    '-v',
    'error',
    '-show_entries',
    'stream=codec_type,width,height,duration',
    '-show_entries',
    'format=duration',
    '-of',
    'json',
    file,
  ];

  let result: { code: number; stdout: string; stderr: string };
  try {
    result = await run(tools.ffprobe, argv, {
      timeoutMs: PROBE_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (error instanceof ExecCommandError && error.kind === 'missing_executable') {
      throw new FfmpegMissingError(`ffprobe could not be executed at ${tools.ffprobe}.`);
    }
    throw error;
  }

  const parsed = parseJson(result.stdout);
  const checked = parsed.ok ? ffprobeOutputSchema.safeParse(parsed.value) : undefined;
  return {
    code: result.code,
    stderr: result.stderr,
    parsedJson: parsed.ok,
    data: checked?.success ? checked.data : undefined,
  };
}

/**
 * Probe a file for `view_video`: dimensions, duration and audio presence. A
 * file with no decodable video stream is an error here — see
 * `probeMediaDuration` for files whose streams are not the point.
 */
export async function probeVideo(
  tools: FfmpegTools,
  file: string,
  signal?: AbortSignal,
  run: RunFfmpeg = defaultRunFfmpeg,
): Promise<VideoProbe> {
  // ffprobe has no `-nostdin` (it rejects the flag and dumps its build banner),
  // and with an empty input it reads stdin and blocks until the timeout fires.
  // Guard the argument instead.
  if (!file.trim()) throw new Error('view_video: probeVideo requires a file path.');
  const probed = await runFfprobeJson(tools, file, signal, run);

  if (probed.code !== 0) {
    throw new Error(
      `view_video: ffprobe could not read ${path.basename(file)} — it may not be a video file. ${tailOf(probed.stderr)}`,
    );
  }
  if (!probed.parsedJson) {
    throw new Error(
      `view_video: ffprobe returned output that is not JSON for ${path.basename(file)}.`,
    );
  }

  const streams = probed.data?.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === 'video');
  if (!video || !video.width || !video.height) {
    throw new Error(
      `view_video: ${path.basename(file)} contains no video stream. Use view_image for still images.`,
    );
  }

  // Container duration first: per-stream duration is routinely absent in MP4.
  const duration = parseSeconds(probed.data?.format?.duration) ?? parseSeconds(video.duration);
  if (duration === undefined) {
    throw new Error(
      `view_video: could not determine the duration of ${path.basename(file)}; the file may be truncated.`,
    );
  }

  return {
    durationSeconds: duration,
    width: video.width,
    height: video.height,
    hasAudio: streams.some((stream) => stream.codec_type === 'audio'),
  };
}

/**
 * How long an audio or video file is, with no requirement that it contain a
 * video stream — for `generate_music` matching a source track's length. Reads
 * the container duration, else the first audio stream's duration (so a cover
 * image never answers for an album track), else the longest parseable stream
 * duration; `undefined` when nothing reports one is not an error: the caller
 * falls back to `media.music.default_seconds` with a note.
 */
export async function probeMediaDuration(
  tools: FfmpegTools,
  file: string,
  run: RunFfmpeg = defaultRunFfmpeg,
): Promise<number | undefined> {
  if (!file.trim()) throw new Error('media: a file path is required to read its duration.');
  const probed = await runFfprobeJson(tools, file, undefined, run);

  if (probed.code !== 0) {
    throw new Error(
      `media: ffprobe could not read ${path.basename(file)} — it may not be an audio or video file. ${tailOf(probed.stderr)}`,
    );
  }
  if (!probed.parsedJson) {
    throw new Error(`media: ffprobe returned output that is not JSON for ${path.basename(file)}.`);
  }

  const streams = probed.data?.streams ?? [];
  // Container duration first: per-stream duration is routinely absent.
  const fromFormat = parseSeconds(probed.data?.format?.duration);
  if (fromFormat !== undefined) return fromFormat;
  const fromAudio = streams
    .filter((stream) => stream.codec_type === 'audio')
    .map((stream) => parseSeconds(stream.duration))
    .find((seconds) => seconds !== undefined);
  if (fromAudio !== undefined) return fromAudio;
  const all = streams
    .map((stream) => parseSeconds(stream.duration))
    .filter((seconds): seconds is number => seconds !== undefined);
  return all.length > 0 ? arrayMax(all) : undefined;
}

// ── frame extraction ─────────────────────────────────────────────────────────

/** A single ffmpeg frame decode. Generous, but bounded: a hung ffmpeg must not hang the round. */
const FRAME_TIMEOUT_MS = 30_000;

/** Backstop on the summed base64, mirroring MAX_VIEW_IMAGE_BYTES for a single image. */
export const MAX_VIDEO_FRAMES_BYTES = 12 * 1024 * 1024;

/** Never sample the final moments: the last frame is often a fade or a cut. */
const END_GUARD_SECONDS = 0.12;

/** Default sampling targets about one frame for every second of clip duration. */
const FRAMES_PER_SECOND = 1;
const MIN_DEFAULT_FRAMES = 4;
const MAX_DEFAULT_FRAMES = 10;
const VERY_SHORT_CLIP_SECONDS = 1;
const VERY_SHORT_CLIP_MIN_FRAMES = 3;

export interface VideoOptions {
  /** Hard ceiling from config. Never exceeded, whatever the caller asks for. */
  maxFrames: number;
  /** Explicit count from the caller. Overrides the duration heuristic, up to `maxFrames`. */
  requestedFrames?: number;
  frameMaxDimension: number;
  frameQuality: number;
  maxDurationSeconds: number;
  /** Sample only this slice of the clip. Both default to the full clip. */
  startSeconds?: number;
  endSeconds?: number;
}

/** The slice actually sampled. Equal to the whole clip unless a window was asked for. */
export interface SampleWindow {
  startSeconds: number;
  endSeconds: number;
  /** True when the caller narrowed the clip, so the summary can say so. */
  isWindowed: boolean;
}

/**
 * Validate the requested slice against the clip. Errors name the clip's real
 * length, because the caller is usually guessing at it.
 */
export function resolveWindow(probe: VideoProbe, options: VideoOptions): SampleWindow {
  const duration = probe.durationSeconds;
  const start = options.startSeconds ?? 0;
  const end = options.endSeconds ?? duration;

  if (start < 0) throw new Error('view_video: start_seconds cannot be negative.');
  if (start >= duration) {
    throw new Error(
      `view_video: start_seconds ${start} is at or past the end of the clip (${duration.toFixed(1)}s).`,
    );
  }
  if (end <= start) {
    throw new Error(
      `view_video: end_seconds (${end}) must be greater than start_seconds (${start}).`,
    );
  }
  // Past the end is a guess, not an error — clamp and carry on.
  const clampedEnd = Math.min(end, duration);
  return {
    startSeconds: start,
    endSeconds: clampedEnd,
    isWindowed: start > 0 || clampedEnd < duration,
  };
}

interface ExtractedFrame {
  jpegBase64: string;
  timeSeconds: number;
}

export interface VideoExtraction {
  frames: ExtractedFrame[];
  probe: VideoProbe;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/**
 * How many stills to take.
 *
 * An explicit `requestedFrames` wins, bounded only by the configured ceiling.
 * Otherwise take about one frame per second, between 4 and 10 frames. For
 * clips of one second or less, retain the existing 3-frame floor because they
 * may not contain four distinct decodable frames.
 */
export function frameCountFor(
  durationSeconds: number,
  maxFrames: number,
  requestedFrames?: number,
): number {
  const cap = Math.max(1, Math.floor(maxFrames));
  if (requestedFrames !== undefined) return clamp(Math.floor(requestedFrames), 1, cap);
  const minimum =
    durationSeconds <= VERY_SHORT_CLIP_SECONDS ? VERY_SHORT_CLIP_MIN_FRAMES : MIN_DEFAULT_FRAMES;
  return clamp(
    Math.round(durationSeconds * FRAMES_PER_SECOND),
    Math.min(minimum, cap),
    Math.min(MAX_DEFAULT_FRAMES, cap),
  );
}

/**
 * Centre of each slice, not its boundary. Sampling at boundaries lands on cuts
 * and transitions; the centre lands on the shot the slice is actually about.
 */
export function frameTimes(startSeconds: number, endSeconds: number, count: number): number[] {
  const span = endSeconds - startSeconds;
  const last = Math.max(startSeconds, endSeconds - END_GUARD_SECONDS);
  return Array.from({ length: count }, (_unused, index) =>
    clamp(startSeconds + span * ((index + 0.5) / count), startSeconds, last),
  );
}

/**
 * Target size, or undefined when the source already fits. Computed here rather
 * than delegated to an ffmpeg expression so the argv is deterministic and the
 * scaling decision is directly testable.
 */
export function computeScale(
  width: number,
  height: number,
  maxDimension: number,
): { width: number; height: number } | undefined {
  const longest = Math.max(width, height);
  if (longest <= maxDimension) return undefined;
  const ratio = maxDimension / longest;
  const even = (value: number): number => Math.max(2, Math.round((value * ratio) / 2) * 2);
  return { width: even(width), height: even(height) };
}

/** The argv for one frame. Exported so tests assert the contract without ffmpeg. */
export function frameArgv(
  file: string,
  timeSeconds: number,
  outputPath: string,
  probe: VideoProbe,
  options: VideoOptions,
): string[] {
  const scale = computeScale(probe.width, probe.height, options.frameMaxDimension);
  return [
    // Never inherit stdin. The upstream Windows video hang was a stdin pipe
    // that was never closed; Forge does not repeat that shape.
    '-nostdin',
    '-v',
    'error',
    // Input seeking: -ss before -i so ffmpeg jumps rather than decoding forward.
    '-ss',
    timeSeconds.toFixed(3),
    '-i',
    file,
    '-frames:v',
    '1',
    '-update',
    '1',
    ...(scale ? ['-vf', `scale=${scale.width}:${scale.height}:flags=lanczos`] : []),
    '-q:v',
    String(options.frameQuality),
    '-f',
    'image2',
    '-y',
    outputPath,
  ];
}

/**
 * Sample `frameCountFor()` stills across the clip and return them base64-encoded
 * in time order. The temp directory is removed on both success and failure.
 */
export async function extractFrames(
  tools: FfmpegTools,
  file: string,
  probe: VideoProbe,
  options: VideoOptions,
  signal?: AbortSignal,
  run: RunFfmpeg = defaultRunFfmpeg,
): Promise<VideoExtraction> {
  const window = resolveWindow(probe, options);
  const span = window.endSeconds - window.startSeconds;

  // The limit bounds what we SAMPLE, not what the file happens to contain — so
  // a window makes a long clip usable instead of refusing it outright.
  if (span > options.maxDurationSeconds) {
    const what = window.isWindowed
      ? `the requested ${span.toFixed(1)}s window of ${path.basename(file)}`
      : `${path.basename(file)} is ${span.toFixed(1)}s, which`;
    throw new Error(
      `view_video: ${what} exceeds the ${options.maxDurationSeconds}s limit. Narrow it with ` +
        'start_seconds/end_seconds, or raise video.max_duration_seconds in Forge config — ' +
        'note that every extra frame costs prompt tokens.',
    );
  }

  const count = frameCountFor(span, options.maxFrames, options.requestedFrames);
  const times = frameTimes(window.startSeconds, window.endSeconds, count);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'forge-video-'));
  try {
    const frames: ExtractedFrame[] = [];
    let totalBytes = 0;
    for (const [index, timeSeconds] of times.entries()) {
      const outputPath = path.join(dir, `frame-${String(index).padStart(3, '0')}.jpg`);
      const argv = frameArgv(file, timeSeconds, outputPath, probe, options);

      let result: { code: number; stdout: string; stderr: string };
      try {
        result = await run(tools.ffmpeg, argv, {
          timeoutMs: FRAME_TIMEOUT_MS,
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        if (error instanceof ExecCommandError && error.kind === 'missing_executable') {
          throw new FfmpegMissingError(`ffmpeg could not be executed at ${tools.ffmpeg}.`);
        }
        throw error;
      }
      if (result.code !== 0) {
        throw new Error(
          `view_video: ffmpeg failed extracting the frame at ${timeSeconds.toFixed(2)}s. ${tailOf(result.stderr)}`,
        );
      }

      let bytes: Buffer;
      try {
        bytes = await fsp.readFile(outputPath);
      } catch {
        throw new Error(
          `view_video: ffmpeg reported success but wrote no frame at ${timeSeconds.toFixed(2)}s.`,
        );
      }

      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_VIDEO_FRAMES_BYTES) {
        // Fail loudly rather than returning a truncated set: half a frame
        // sequence is worse than none, because the model reasons over it anyway.
        throw new Error(
          `view_video: extracted frames exceed ${(MAX_VIDEO_FRAMES_BYTES / 1024 / 1024).toFixed(0)} MB. ` +
            'Lower video.frame_max_dimension or video.max_frames.',
        );
      }
      frames.push({ jpegBase64: bytes.toString('base64'), timeSeconds });
    }
    return { frames, probe };
  } finally {
    // Scratch frames in a unique mkdtemp folder: a leftover costs disk and
    // nothing reads it, so a failed rm cannot change the answer.
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
