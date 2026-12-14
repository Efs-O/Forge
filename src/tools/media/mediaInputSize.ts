/**
 * The picture size of a staged input still, read with ffprobe, so a still whose
 * shape differs from the clip can be reported instead of silently reframed.
 * Nothing in the render path resizes the still: the engine reconciles the two,
 * and an agent that animated a square card into a wide clip had no way to learn
 * the composition had changed.
 */
import * as path from 'path';
import { z } from 'zod';
import { spawnAndWait } from '../../util/processSpawn';
import { parseJson } from '../../util/jsonInput';
import type { FfmpegTools } from '../ffmpegLocate';
import type { RunFfmpeg } from '../videoExtract';

/** ffprobe is a metadata read; a still that needs longer than this is pathological. */
const PROBE_TIMEOUT_MS = 20_000;

const streamSchema = z.object({
  codec_type: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
});

const probeSchema = z.object({ streams: z.array(streamSchema).optional() });

const defaultRun: RunFfmpeg = async (bin, argv, opts) => {
  const result = await spawnAndWait(bin, argv, path.dirname(bin), opts.timeoutMs, {}, opts.signal);
  return { code: result.exitCode ?? -1, stdout: result.stdout, stderr: result.stderr };
};

export interface PictureSize {
  width: number;
  height: number;
}

/**
 * The first video stream's pixel size, or `undefined` when ffprobe cannot be
 * believed. A failed probe is never an error here: the caller is only warning
 * about an aspect ratio, and a still this could not measure is not a reason to
 * refuse a render the engine would have accepted.
 */
export async function probePictureSize(
  tools: FfmpegTools,
  file: string,
  run: RunFfmpeg = defaultRun,
): Promise<PictureSize | undefined> {
  if (!file.trim()) return undefined;
  try {
    const result = await run(
      tools.ffprobe,
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height',
        '-of',
        'json',
        file,
      ],
      { timeoutMs: PROBE_TIMEOUT_MS },
    );
    if (result.code !== 0) return undefined;
    const parsed = parseJson(result.stdout);
    if (!parsed.ok) return undefined;
    const checked = probeSchema.safeParse(parsed.value);
    if (!checked.success) return undefined;
    const stream = checked.data.streams?.[0];
    if (!stream?.width || !stream?.height) return undefined;
    return { width: stream.width, height: stream.height };
  } catch {
    return undefined;
  }
}

/** Two sizes have the same shape only when their ratios match exactly. */
function sameShape(a: PictureSize, b: PictureSize): boolean {
  return a.width * b.height === a.height * b.width;
}

/**
 * The line a video run carries when the still it was handed is not the clip's
 * shape. It names both sizes and what reconciles them, because the only thing an
 * agent can do with a silently reframed picture is ask for it back the way it
 * meant it.
 */
export function aspectMismatchNote(
  source: PictureSize,
  clip: PictureSize,
  engineReconciliation: string,
): string | undefined {
  if (source.width === clip.width && source.height === clip.height) return undefined;
  const sizes = `the still is ${source.width}x${source.height} and the clip is ${clip.width}x${clip.height}`;
  if (sameShape(source, clip)) {
    return (
      `Still size: ${sizes} — the same shape, so the engine scales it to fill the clip. ` +
      'Nothing in Forge resized your still.'
    );
  }
  return (
    `Aspect mismatch: ${sizes}. Nothing in Forge cropped or padded your still, and ` +
    `${engineReconciliation}, so the framing in the clip will not be the framing in the ` +
    'still. Pass a still with the clip\u2019s shape, or set width/height to the still\u2019s.'
  );
}
