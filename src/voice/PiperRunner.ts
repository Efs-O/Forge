import { spawn } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import { isPathInside } from '../util/pathContainment';
import type { VoiceOperation } from './VoiceOperation';

/** Synthesizes each utterance to WAV with a one-shot Piper process. Piper is
 * CPU-side; a resident server is acceptable if startup latency warrants it.
 */

class PiperSynthesisError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PiperSynthesisError';
  }
}

export interface PiperOptions {
  /** `piper` / `piper.exe`. */
  readonly binary: string;
  /** Directory holding `<voice>.onnx` and its `.json` sidecar. */
  readonly voicesDir: string;
  /** Hard ceiling on one synthesis; a wedged child must not hang delivery. */
  readonly timeoutMs?: number | undefined;
}

/** Comfortably past the measured worst case, tight enough to notice a hang. */
const DEFAULT_TIMEOUT_MS = 30_000;

export class PiperRunner {
  constructor(private readonly options: PiperOptions) {}

  /**
   * Synthesizes `text` into a WAV owned by `operation`.
   *
   * Text goes in over stdin, never as an argv element: a reply can be hundreds
   * of characters and contain anything at all, and Windows argv limits and
   * quoting rules are not a place to discover that.
   *
   * `signal` is the transport's: stopping it kills the child rather than
   * leaving it to run out the timeout against a channel that is gone.
   */
  async synthesize(
    operation: VoiceOperation,
    text: string,
    voice: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const voicesDir = path.resolve(this.options.voicesDir);
    const model = path.resolve(voicesDir, `${voice}.onnx`);
    if (!isPathInside(voicesDir, model)) {
      throw new PiperSynthesisError('Piper voice must be a safe voice identifier.');
    }
    try {
      await fs.access(model);
    } catch {
      throw new PiperSynthesisError(`Piper voice not found: ${model}`);
    }
    const target = operation.reserve(`speech-${voice}.wav`);
    await this.run(['--model', model, '--output_file', target], text, signal);
    return target;
  }

  private run(args: string[], input: string, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new PiperSynthesisError('piper cancelled'));
      const child = spawn(this.options.binary, args, { shell: false, windowsHide: true });
      let stderr = '';
      let settled = false;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const timer = setTimeout(() => {
        child.kill();
        finish(() => reject(new PiperSynthesisError('piper timed out')));
      }, this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const onAbort = (): void => {
        child.kill();
        finish(() => reject(new PiperSynthesisError('piper cancelled')));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 4096) stderr += chunk.toString('utf8');
      });
      child.on('error', (error) =>
        finish(() => reject(new PiperSynthesisError(`piper failed to start: ${error.message}`))),
      );
      child.on('close', (code) =>
        finish(() =>
          code === 0
            ? resolve()
            : reject(
                new PiperSynthesisError(`piper exited ${code}: ${stderr.trim() || 'no stderr'}`),
              ),
        ),
      );
      // EPIPE if the child died before reading stdin; the close handler above
      // already owns that failure, so this must not raise a second one.
      child.stdin.on('error', () => undefined);
      child.stdin.end(input, 'utf8');
    });
  }
}
