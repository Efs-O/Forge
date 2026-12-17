import { spawn } from 'child_process';
import * as fs from 'fs/promises';
import { joinWhisperSegments } from './TranscriptAcceptance';
import {
  VoiceTranscriptionError,
  type TranscribeOptions,
  type VoiceTranscript,
  type WhisperRunner,
} from './VoiceTypes';

/** Implements `WhisperRunner` with whisper.cpp’s `whisper-cli`.
 */

export interface WhisperCppOptions {
  /** Absolute path to `whisper-cli` / `whisper-cli.exe`. */
  readonly binary: string;
  /** Absolute path to a `ggml-*.bin`. */
  readonly model: string;
  /**
   * false passes `-ng`. Undefined leaves whisper-cli's own default, which is
   * GPU on for a CUDA build -- so this is about pinning placement, not enabling
   * acceleration that was otherwise off.
   */
  readonly useGpu?: boolean | undefined;
  /** `-dev N`. A CUDA ordinal, which is not necessarily nvidia-smi's ordering. */
  readonly gpuDevice?: number | undefined;
  /** `-t N`. */
  readonly threads?: number | undefined;
  /** `-bs N`. */
  readonly beamSize?: number | undefined;
  /** `-fa` / `-nfa`. Passed either way rather than relying on the CLI default,
   *  which has flipped between builds. */
  readonly flashAttn?: boolean | undefined;
  /** Hard ceiling on one transcription. A hung child must not hang a turn. */
  readonly timeoutMs?: number | undefined;
}

/**
 * `parakeet-cli.exe` ships alongside whisper-cli and prints the plain transcript
 * under `-np`, but accepts only `-m`, `-f`, `-np`, `-ng`, `-dev N` and `-t N`;
 * any other flag (`-l`, `-nt`, `-bs`, `-fa`, `--prompt`) makes it print its help
 * and exit 0 with no transcript. Match on the basename case-insensitively, with
 * or without `.exe`, splitting on both separators so a Windows path is covered
 * wherever the test or the runtime executes.
 */
function isParakeetCli(binary: string): boolean {
  const name = binary.split(/[\\/]/).pop() ?? '';
  return name.toLowerCase().startsWith('parakeet-cli');
}

/** Build whisper-cli arguments; unset options stay unset to honor CLI defaults. */
export function buildWhisperArgs(
  options: WhisperCppOptions,
  wavPath: string,
  transcribe: TranscribeOptions,
): string[] {
  if (isParakeetCli(options.binary)) {
    // Only the flags parakeet-cli knows; anything else prints help and exits 0.
    const args = ['-m', options.model, '-f', wavPath, '-np'];
    if (options.useGpu === false) args.push('-ng');
    // Same rule as whisper-cli below: `-dev` alongside `-ng` is contradictory.
    else if (options.gpuDevice !== undefined) args.push('-dev', String(options.gpuDevice));
    if (options.threads !== undefined) args.push('-t', String(options.threads));
    return args;
  }
  const args = [
    '-m',
    options.model,
    '-f',
    wavPath,
    '-l',
    transcribe.language || 'auto',
    '-np',
    '-nt',
  ];
  if (options.useGpu === false) args.push('-ng');
  // Only meaningful with the GPU in play; `-dev` alongside `-ng` is contradictory
  // enough to be worth not emitting rather than letting the CLI pick a winner.
  else if (options.gpuDevice !== undefined) args.push('-dev', String(options.gpuDevice));
  if (options.threads !== undefined) args.push('-t', String(options.threads));
  if (options.beamSize !== undefined) args.push('-bs', String(options.beamSize));
  if (options.flashAttn !== undefined) args.push(options.flashAttn ? '-fa' : '-nfa');
  // §6.4 decoder bias. whisper.cpp caps the initial prompt at the first
  // 224 tokens of context; a longer string is silently truncated, so keep it
  // to a vocabulary list rather than an instruction.
  if (transcribe.initialPrompt) args.push('--prompt', transcribe.initialPrompt);
  return args;
}

/**
 * Cold-start floor measured at ~4.2 s (§6.1b), so the default has to clear model
 * load plus a long utterance with room to spare. It exists to catch a wedged
 * process, not to enforce a latency target.
 */
const DEFAULT_TIMEOUT_MS = 120_000;

export class WhisperCppRunner implements WhisperRunner {
  constructor(private readonly options: WhisperCppOptions) {}

  /**
   * whisper-cli writes the transcript to stdout under `-nt` (no timestamps) and
   * `-np` (no progress prints). stdout is read rather than an `-otxt` artifact
   * because there is then no file to own, race on, or fail to delete -- and the
   * §7 admission rule's "read the artifact only after exit" condition is
   * satisfied for free by awaiting `close`.
   */
  async transcribe(wavPath: string, options: TranscribeOptions): Promise<VoiceTranscript> {
    await this.assertReadable(this.options.binary, 'whisper binary (voice.whisper_binary)');
    await this.assertReadable(this.options.model, 'whisper model (voice.whisper_model)');

    const args = buildWhisperArgs(this.options, wavPath, options);

    const started = Date.now();
    const stdout = await this.run(args, options.signal);
    return {
      text: stdout,
      transcribeMs: Date.now() - started,
      backend: 'whisper.cpp',
      model: this.options.model,
      device: this.options.useGpu === false ? 'cpu' : 'gpu',
      // Derived from the flag actually sent, not configured separately: the
      // audit row's job is to say what ran, and two sources for that guarantee
      // they disagree eventually. parakeet-cli never receives --prompt, so its
      // rows report false even when a bias prompt is configured (BL-106).
      biasPromptUsed: args.includes('--prompt'),
    };
  }

  /**
   * A missing binary or model is the single most likely misconfiguration, and
   * whisper-cli's own error for it is a bare non-zero exit. Checking first turns
   * that into a message naming the config key the user has to fix.
   */
  private async assertReadable(target: string, label: string): Promise<void> {
    try {
      await fs.access(target);
    } catch {
      throw new VoiceTranscriptionError('stt_failed', `${label} not found: ${target}`);
    }
  }

  private run(args: string[], signal: AbortSignal | undefined): Promise<string> {
    return new Promise((resolve, reject) => {
      // Name the program that actually ran: parakeet-cli exits 0 with its help
      // text on an unknown flag, so a failure blaming whisper-cli would send the
      // owner to the wrong program's diagnostics.
      const program = isParakeetCli(this.options.binary) ? 'parakeet-cli' : 'whisper-cli';
      const child = spawn(this.options.binary, args, { shell: false, windowsHide: true });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = (): void => {
        child.kill();
        finish(() => reject(new VoiceTranscriptionError('cancelled', 'transcription cancelled')));
      };
      const timer = setTimeout(() => {
        child.kill();
        finish(() =>
          reject(
            new VoiceTranscriptionError(
              'stt_failed',
              `${program} exceeded ${this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms`,
            ),
          ),
        );
      }, this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });

      // Decoded by the stream, not per chunk: a chunk boundary can fall inside
      // a multi-byte character, and decoding each half alone turns a Greek or
      // accented letter into U+FFFD in the transcript.
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: Buffer) => {
        // Bounded: whisper-cli prints per-segment diagnostics on some builds.
        if (stderr.length < 4096) stderr += chunk.toString('utf8');
      });
      child.on('error', (error) => {
        finish(() =>
          reject(
            new VoiceTranscriptionError(
              'stt_failed',
              `${program} failed to start: ${error.message}`,
            ),
          ),
        );
      });
      child.on('close', (code) => {
        // Condition 1 of the admission rule: a non-zero exit is never a
        // transcript, however much text arrived on stdout before it.
        if (code !== 0) {
          return finish(() =>
            reject(
              new VoiceTranscriptionError(
                'stt_failed',
                `${program} exited ${code}: ${stderr.trim() || 'no stderr'}`,
              ),
            ),
          );
        }
        // Segments arrive one per line. joinWhisperSegments glues back a word
        // the decoder split across lines (a break before a non-space character)
        // and collapses every other break to a single space; trim the ends.
        finish(() => resolve(joinWhisperSegments(stdout).trim()));
      });
    });
  }
}
