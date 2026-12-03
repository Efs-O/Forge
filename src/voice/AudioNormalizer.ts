import { spawn } from 'child_process';
import { resolveFfmpeg } from '../tools/ffmpegLocate';
import type { VoiceAudioHandle } from './VoiceTypes';
import { VoiceTranscriptionError } from './VoiceTypes';
import type { VoiceOperation } from './VoiceOperation';

/** Normalize audio to 16 kHz mono s16 WAV; ffmpeg lookup stays in ffmpegLocate.ts. */

/** Trim trailing silence conservatively: the filter can clip soft consonants or
 * short negations. Retained silence risks only a trailing hallucination, which
 * the draft echo exposes before submission.
 */
const SILENCE_TRIM_FILTER =
  'silenceremove=start_periods=1:start_duration=0.15:start_threshold=-50dB:' +
  'stop_periods=1:stop_duration=0.6:stop_threshold=-50dB:detection=peak';

export interface NormalizeOptions {
  /** From `video.ffmpeg_path`; empty resolves from PATH/WinGet. */
  readonly ffmpegPath?: string | undefined;
  /** Off only for the Phase 0 A/B that measures the filter's cost. */
  readonly trimSilence?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Hard ceiling on the ffmpeg run; defaults to FFMPEG_TIMEOUT_MS. */
  readonly timeoutMs?: number | undefined;
}

/**
 * A wedged ffmpeg (a stalled network-drive read, a decoder spinning on a
 * corrupt file) must not hold the voice turn forever. Decoding the 300-second
 * input cap takes a few seconds, so a minute is far past any honest run.
 */
export const FFMPEG_TIMEOUT_MS = 60_000;

/**
 * Decodes and resamples `source` into a WAV owned by the same operation.
 *
 * argv is fixed and never shell-interpolated: paths come from a temp directory
 * Forge created, and `shell: false` keeps operator characters in a filename
 * inert.
 */
export async function normalizeToWav(
  operation: VoiceOperation,
  source: VoiceAudioHandle,
  options: NormalizeOptions = {},
): Promise<VoiceAudioHandle> {
  const { ffmpeg } = resolveFfmpeg(options.ffmpegPath);
  const target = operation.reserve('normalized.wav');
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
    '-i',
    source.path,
    ...(options.trimSilence === false ? [] : ['-af', SILENCE_TRIM_FILTER]),
    '-ac',
    '1',
    '-ar',
    '16000',
    '-c:a',
    'pcm_s16le',
    target,
  ];
  await runFfmpeg(ffmpeg, args, options);
  return operation.adopt(target, 'audio/wav');
}

function runFfmpeg(
  ffmpeg: string,
  args: string[],
  options: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined },
): Promise<void> {
  const { signal } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(new VoiceTranscriptionError('cancelled', 'audio normalization cancelled'));
    }
    const child = spawn(ffmpeg, args, { shell: false, windowsHide: true });
    let stderr = '';
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const timeoutMs = options.timeoutMs ?? FFMPEG_TIMEOUT_MS;
    const timer = setTimeout(() => {
      child.kill();
      finish(() =>
        reject(
          new VoiceTranscriptionError('decode_failed', `ffmpeg timed out after ${timeoutMs} ms`),
        ),
      );
    }, timeoutMs);
    const onAbort = (): void => {
      child.kill();
      finish(() =>
        reject(new VoiceTranscriptionError('cancelled', 'audio normalization cancelled')),
      );
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr.on('data', (chunk: Buffer) => {
      // Bounded: a decoder failing on every frame can emit unboundedly.
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) =>
      finish(() =>
        reject(
          new VoiceTranscriptionError('decode_failed', `ffmpeg failed to start: ${error.message}`),
        ),
      ),
    );
    child.on('close', (code) =>
      finish(() =>
        code === 0
          ? resolve()
          : reject(
              new VoiceTranscriptionError(
                'decode_failed',
                `ffmpeg exited ${code}: ${stderr.trim() || 'no stderr'}`,
              ),
            ),
      ),
    );
  });
}

/** Encode WAV as OGG/Opus for Telegram's inline voice playback. */
export async function encodeToOpus(
  operation: VoiceOperation,
  wavPath: string,
  options: {
    ffmpegPath?: string | undefined;
    signal?: AbortSignal | undefined;
    timeoutMs?: number | undefined;
  } = {},
): Promise<string> {
  const { ffmpeg } = resolveFfmpeg(options.ffmpegPath);
  const target = operation.reserve('speech.ogg');
  await runFfmpeg(
    ffmpeg,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-i',
      wavPath,
      '-c:a',
      'libopus',
      '-b:a',
      '32k',
      '-ar',
      '24000',
      '-ac',
      '1',
      target,
    ],
    options,
  );
  return target;
}
