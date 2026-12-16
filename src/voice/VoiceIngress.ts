import { normalizeToWav, type NormalizeOptions } from './AudioNormalizer';
import { acceptTranscript } from './TranscriptAcceptance';
import { VoiceAuditLog } from './VoiceAudit';
import type { VoiceOperation } from './VoiceOperation';
import { VoiceLastRecorder } from './VoiceLastRecorder';
import {
  VoiceTranscriptionError,
  type VoiceAudioHandle,
  type VoiceRejectionReason,
  type VoiceSurface,
  type VoiceTranscript,
  type WhisperRunner,
} from './VoiceTypes';

/** Cancellable file-based transcription path before prompt admission. */

export interface VoiceIngressOptions {
  readonly surface: VoiceSurface;
  readonly language: string;
  readonly initialPrompt?: string | undefined;
  readonly audioMs?: number | undefined;
  readonly normalize?: NormalizeOptions | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type IngressResult =
  | { ok: true; text: string; transcript: VoiceTranscript }
  | { ok: false; reason: VoiceRejectionReason; detail: string };

/** Injectable normalization step; implementation lives in AudioNormalizer. */
export type NormalizeStep = typeof normalizeToWav;

/** What the insurance copy needs to know about a run, filled as it proceeds. */
interface LastTracking {
  /** Set once normalization resolved: the WAV whisper actually heard. */
  normalizedPath?: string | undefined;
  transcript?: VoiceTranscript | undefined;
}

export class VoiceIngress {
  constructor(
    private readonly runner: WhisperRunner,
    private readonly audit: VoiceAuditLog,
    private readonly normalize: NormalizeStep = normalizeToWav,
    private readonly lastRecorder?: VoiceLastRecorder | undefined,
  ) {}

  /**
   * Normalize, transcribe and apply admission for one operation. Emits
   * `started` and failures; draft resolution owns the terminal admitted/expired
   * row because it happens after disposal. Before disposal, the insurance copy
   * (VOICE_FIXES_BATCH_PLAN item 1) keeps the last recording when a recorder is
   * injected: both consumers write their terminal audit row AFTER disposal, so
   * a copy at either audit row would find the temp files already gone.
   */
  async run(
    operation: VoiceOperation,
    source: VoiceAudioHandle,
    options: VoiceIngressOptions,
  ): Promise<IngressResult> {
    this.audit.started({
      operation_id: operation.id,
      surface: options.surface,
      audio_ms: options.audioMs,
      bytes: source.bytes,
      media_type: source.mediaType,
    });
    const tracked: LastTracking = {};
    let result: IngressResult | undefined;
    try {
      result = await this.transcribe(operation, source, options, tracked);
      return result;
    } finally {
      if (this.lastRecorder) {
        await this.lastRecorder.keep(tracked.normalizedPath ?? source.path, {
          ts_ms: Date.now(),
          audio_ms: options.audioMs,
          backend: tracked.transcript?.backend,
          model: tracked.transcript?.model,
          language: options.language,
          surface: options.surface,
          outcome: result === undefined ? 'failed' : result.ok ? 'admitted' : 'rejected',
          reason: result !== undefined && !result.ok ? result.reason : undefined,
          transcript: tracked.transcript?.text,
          normalized: tracked.normalizedPath !== undefined,
        });
      }
      // Before any draft is constructed, and before the caller sees the text.
      await operation.dispose();
    }
  }

  private async transcribe(
    operation: VoiceOperation,
    source: VoiceAudioHandle,
    options: VoiceIngressOptions,
    tracked: LastTracking,
  ): Promise<IngressResult> {
    let transcript: VoiceTranscript;
    try {
      const wav = await this.normalize(operation, source, {
        ...options.normalize,
        signal: options.signal,
      });
      tracked.normalizedPath = wav.path;
      transcript = await this.runner.transcribe(wav.path, {
        language: options.language,
        initialPrompt: options.initialPrompt,
        signal: options.signal,
      });
      tracked.transcript = transcript;
    } catch (error) {
      return this.reject(operation.id, reasonOf(error), detailOf(error));
    }
    // Conditions 3-5 of the admission rule. Exit status and read-after-exit
    // (1, 2) are the runner's; cancellation (6) surfaced as a throw above.
    const accepted = acceptTranscript(transcript.text);
    if (!accepted.ok) {
      return this.reject(operation.id, accepted.reason, accepted.detail, transcript);
    }
    return { ok: true, text: accepted.text, transcript };
  }

  private reject(
    operationId: string,
    reason: VoiceRejectionReason,
    detail: string,
    transcript?: VoiceTranscript | undefined,
  ): IngressResult {
    this.audit.rejected({
      operation_id: operationId,
      reason,
      detail,
      backend: transcript?.backend,
      transcribe_ms: transcript?.transcribeMs,
    });
    return { ok: false, reason, detail };
  }
}

function reasonOf(error: unknown): VoiceRejectionReason {
  return error instanceof VoiceTranscriptionError ? error.reason : 'stt_failed';
}

function detailOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
