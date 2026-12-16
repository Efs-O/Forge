import { spawn, type ChildProcess } from 'child_process';
import { resolveFfmpeg, type FfmpegTools } from '../../tools/ffmpegLocate';
import { abortableSleep } from '../../util/abortableSleep';
import { VoiceOperation } from '../../voice/VoiceOperation';

/**
 * One dictation recording: a single ffmpeg dshow child per conversation, with
 * the plan's cancellation mechanism (SIDEBAR_VOICE_INPUT_PLAN.md §2, LOW-1).
 *
 * Graceful stop writes `q\n` to the child's stdin so ffmpeg finalises the WAV
 * header, waits ≤ `GRACEFUL_EXIT_MS` for the exit, and only then kills the
 * child if it is still alive (a wedged dshow graph never exits on `q`). Error
 * and dispose abort immediately — never abort before the header is finalised
 * on the stop path. One `AbortController` per recording: aborting kills a live
 * child and cancels the ingress call handed the same signal.
 */

/**
 * The minimum clip guard (VOICE_FIXES_BATCH_PLAN item 3): a stop before this
 * elapsed time never calls whisper — it posts the friendly too-short message
 * and an audit pair. This replaces the old 300 ms `QUICK_PRESS_MS` silent
 * cancel: one threshold, one message. 1000 ms sits between the observed
 * whisper-server 400 failures (961 ms, 450 ms) and the shortest success
 * (2001 ms); a judgement value, not a measured server limit.
 */
export const MIN_CLIP_MS = 1_000;
/** How long a graceful stop waits for ffmpeg to exit before killing it. */
const GRACEFUL_EXIT_MS = 3_000;
/** Bounded wait for a killed child to actually close, so stop() is never a hang. */
const KILL_GRACE_MS = 1_000;
/** Bound on captured stderr: a wedged graph can emit unboundedly. */
const STDERR_CAP = 8192;

export type RecorderStopResult =
  /** The child exited cleanly after `q`; the WAV header is finalised. */
  | 'finished'
  /** The child ignored `q` and was killed at the deadline. */
  | 'stuck'
  /** The child exited non-zero; `failureMessage()` carries the cause. */
  | 'failed';

export interface SidebarVoiceRecorderOptions {
  /** Exact dshow device name. */
  readonly device: string;
  /** Auto-stop ceiling in seconds (`voice.input.max_seconds`). */
  readonly maxSeconds: number;
  /** From `video.ffmpeg_path`; empty resolves from PATH/WinGet like AudioNormalizer. */
  readonly ffmpegPath?: string | undefined;
  /** Called when the auto-stop timer fires. */
  readonly onAutoStop: () => void;
  /** Called when the child dies while no stop was requested (early failure). */
  readonly onEarlyFailure: (message: string) => void;
  /** Test seam: binary lookup. */
  readonly resolveFfmpegFn?: ((configuredPath?: string) => FfmpegTools) | undefined;
  /** Test seam: child spawn. */
  readonly spawnFn?: ((binary: string, args: string[]) => ChildProcess) | undefined;
  /** Test seam: temp-dir base. */
  readonly baseDir?: string | undefined;
}

/** The Windows privacy-block denial, copied from Claude's sidebar text (Claude LOW-2). */
export const PRIVACY_BLOCK_MESSAGE =
  'Microphone blocked: Windows Settings → Privacy & security → Microphone → ' +
  'Let desktop apps access your microphone';

/** Map a failed recording run to a user-facing line; the privacy block gets its own text. */
function describeRecordingFailure(stderr: string): string {
  if (/could not run graph|I\/O error/i.test(stderr)) return PRIVACY_BLOCK_MESSAGE;
  const last = stderr.trim().split(/\r?\n/).pop();
  return last ? `recording failed: ${last}` : 'recording failed';
}

export class SidebarVoiceRecorder {
  private readonly controller = new AbortController();
  private readonly startedAt = Date.now();
  private maxTimer: ReturnType<typeof setTimeout> | undefined;
  private exitPromise: Promise<void>;
  private stderrText = '';
  private stopping = false;
  private settled = false;
  /** Set when the child died before `start()` returned; the service checks it. */
  private earlyFailureMessage: string | undefined;

  private constructor(
    readonly conversationId: string,
    readonly operation: VoiceOperation,
    private readonly child: ChildProcess,
    private readonly recordPath: string,
    private readonly options: SidebarVoiceRecorderOptions,
  ) {
    this.exitPromise = new Promise<void>((resolve) => {
      child.once('error', (error: Error) => {
        if (!this.stopping && !this.settled) {
          this.earlyFailureMessage = `recording failed to start: ${error.message}`;
          this.options.onEarlyFailure(this.earlyFailureMessage);
        }
        resolve();
      });
      child.once('close', () => {
        if (!this.stopping && !this.settled) {
          this.earlyFailureMessage = describeRecordingFailure(this.stderrText);
          this.options.onEarlyFailure(this.earlyFailureMessage);
        }
        resolve();
      });
    });
    this.controller.signal.addEventListener('abort', () => this.killIfAlive(), { once: true });
  }

  /** The early-failure message, when the child died before `start()` returned. */
  earlyFailure(): string | undefined {
    return this.earlyFailureMessage;
  }

  /**
   * Spawn the dshow child and arm the auto-stop timer. Throws when the binary
   * cannot be resolved (`FfmpegMissingError`); a spawn failure surfaces through
   * `onEarlyFailure`.
   */
  static async start(
    conversationId: string,
    options: SidebarVoiceRecorderOptions,
  ): Promise<SidebarVoiceRecorder> {
    const { ffmpeg } = (options.resolveFfmpegFn ?? resolveFfmpeg)(options.ffmpegPath);
    const operation = await VoiceOperation.create(options.baseDir);
    const target = operation.reserve('record.wav');
    const spawnFn =
      options.spawnFn ??
      ((binary: string, args: string[]) =>
        spawn(binary, args, {
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'ignore', 'pipe'],
        }));
    const child = spawnFn(ffmpeg, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'dshow',
      '-i',
      `audio=${options.device}`,
      '-ac',
      '1',
      '-ar',
      '16000',
      target,
    ]);
    // FIX-7 (Claude L3): a `q\n` write racing the child's exit surfaces as an
    // EPIPE stream 'error' event, not a throw; swallow it so it never becomes
    // an unhandled error on the stream.
    child.stdin?.on('error', () => undefined);
    const recorder = new SidebarVoiceRecorder(conversationId, operation, child, target, options);
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (recorder.stderrText.length < STDERR_CAP) recorder.stderrText += chunk;
    });
    recorder.maxTimer = setTimeout(() => {
      recorder.maxTimer = undefined;
      options.onAutoStop();
    }, options.maxSeconds * 1000);
    return recorder;
  }

  /** The abort signal handed to the ingress call: a mid-transcription dispose cancels whisper. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  elapsedMs(): number {
    return Date.now() - this.startedAt;
  }

  /** Duration of the recording for the audit row, measured at the stop. */
  durationMs(): number {
    return this.elapsedMs();
  }

  /** The captured stderr, for the failure message on a `failed` stop. */
  failureMessage(): string {
    return describeRecordingFailure(this.stderrText);
  }

  /** The recorded WAV's owned path; deterministic — the recorder owns one file. */
  getSourcePath(): string {
    return this.recordPath;
  }

  /**
   * Graceful stop: `q\n`, wait ≤ ~3 s for the exit, then kill (Claude MEDIUM-5).
   * Never throws; the result decides whether transcription runs.
   */
  async stop(): Promise<RecorderStopResult> {
    this.stopping = true;
    this.clearTimer();
    try {
      this.child.stdin?.write('q\n');
    } catch {
      // A stdin that refuses the write means the child is gone or wedged.
      this.abortController();
      return 'stuck';
    }
    await Promise.race([this.exitPromise, abortableSleep(GRACEFUL_EXIT_MS)]);
    if (!this.hasExited()) {
      this.abortController();
      await Promise.race([this.exitPromise, abortableSleep(KILL_GRACE_MS)]);
      return 'stuck';
    }
    return this.child.exitCode === 0 ? 'finished' : 'failed';
  }

  /** Immediate abort: the error and dispose paths (never waits for the header). */
  abort(): void {
    this.settled = true;
    this.clearTimer();
    this.abortController();
  }

  /** Release every timer and a live child; the caller disposes the operation. */
  dispose(): void {
    this.settled = true;
    this.stopping = true;
    this.clearTimer();
    this.abortController();
  }

  private hasExited(): boolean {
    return this.child.exitCode !== null;
  }

  private killIfAlive(): void {
    if (this.child.exitCode === null && !this.child.killed) this.child.kill();
  }

  private abortController(): void {
    if (!this.controller.signal.aborted) this.controller.abort();
  }

  private clearTimer(): void {
    if (this.maxTimer) clearTimeout(this.maxTimer);
    this.maxTimer = undefined;
  }
}

/**
 * Parse dshow audio capture devices from `-list_devices` stderr (Claude LOW-1):
 * the command always exits non-zero, so callers ignore the exit code, and both
 * the `(audio)` line tag (recent builds) and the "DirectShow audio devices"
 * header form parse. Returns [] when nothing parses — a clear error, not a crash.
 */
export function parseAudioDevices(stderr: string): string[] {
  const lines = stderr.split(/\r?\n/);
  const tagged: string[] = [];
  for (const line of lines) {
    const match = /"(.+)"\s*\(audio\)/.exec(line);
    if (match?.[1]) tagged.push(match[1]);
  }
  if (tagged.length > 0) return tagged;
  const header = lines.findIndex((line) => /DirectShow audio devices/i.test(line));
  if (header === -1) return [];
  const names: string[] = [];
  for (let i = header + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (/DirectShow \w+ devices/i.test(line)) break;
    const quoted = /^\s*"(.+)"/.exec(line);
    if (quoted?.[1]) names.push(quoted[1]);
  }
  return names;
}

/** Run `-list_devices` and parse the audio names; a non-zero exit is normal and ignored. */
export async function enumerateAudioDevices(
  ffmpegPath?: string | undefined,
  resolveFfmpegFn?: ((configuredPath?: string) => FfmpegTools) | undefined,
  spawnFn?: ((binary: string, args: string[]) => ChildProcess) | undefined,
): Promise<string[]> {
  const { ffmpeg } = (resolveFfmpegFn ?? resolveFfmpeg)(ffmpegPath);
  const spawnImpl =
    spawnFn ??
    ((binary: string, args: string[]) =>
      spawn(binary, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      }));
  const child = spawnImpl(ffmpeg, [
    '-hide_banner',
    '-list_devices',
    'true',
    '-f',
    'dshow',
    '-i',
    'dummy',
  ]);
  let stderr = '';
  await new Promise<void>((resolve) => {
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 65536) stderr += chunk;
    });
    child.once('error', () => resolve());
    child.once('close', () => resolve());
  });
  return parseAudioDevices(stderr);
}
