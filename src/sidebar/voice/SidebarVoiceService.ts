import type { ForgeConfig } from '../../config/types';
import type { HostToWebview } from '../messageBridge';
import { VoiceIngress, type NormalizeStep } from '../../voice/VoiceIngress';
import { VoiceAuditLog, admittedFrom, type VoiceAuditSink } from '../../voice/VoiceAudit';
import { VoiceAuditFileSink } from '../../voice/VoiceAuditFileSink';
import {
  SidebarVoiceRecorder,
  enumerateAudioDevices,
  type RecorderStopResult,
} from './SidebarVoiceRecorder';
import {
  getSharedWhisperRunnerService,
  type SharedWhisperRunnerService,
  type StartConfirmer,
} from './SharedWhisperRunner';
import { logDetachedRejection } from '../../util/detachedPromise';
import { voiceEnabledFor } from '../sidebarPayloads';
import type { ChildProcess } from 'child_process';
import type { FfmpegTools } from '../../tools/ffmpegLocate';

/**
 * The sidebar half of desktop dictation (SIDEBAR_VOICE_INPUT_PLAN.md): a
 * per-conversation recorder map, the normalize→transcribe→post pipeline with
 * `surface: 'sidebar'`, the terminal `admitted` audit row the sidebar has to
 * write itself (Claude MEDIUM-4 — there is no draft step), and the
 * `voiceState`/`voiceTranscript` posts carrying `conversationId`.
 *
 * Semantics pinned by the plan: `voiceStop` for a conversation that is not
 * recording is an idempotent no-op posting `voiceState idle`; a second
 * `voiceStart` for a recording conversation is rejected with a `voiceState`
 * error; a quick press (under ~300 ms, or a stop while the child is still
 * starting) aborts before normalize/whisper, so it never reaches whisper.
 */

export interface SidebarVoiceServiceOptions {
  /** Live config read: a mode or device change must be seen on the next press. */
  getConfig: () => ForgeConfig;
  post: (msg: HostToWebview) => void;
  /** The visible conversation the toggle command targets (Claude LOW-3). */
  activeConversationId: () => string;
  /** Test seam: the extension-level shared runner; defaults to the host singleton. */
  shared?: SharedWhisperRunnerService | undefined;
  /** Test seam: the start confirmer handed to the shared service. */
  confirmStart?: StartConfirmer | undefined;
  /** Test seam: the audit sink; defaults to the session-log file sink. */
  auditSink?: VoiceAuditSink | undefined;
  /** Test seam: the normalization step. */
  normalize?: NormalizeStep | undefined;
  /** Test seams: binary lookup and child spawn for the recorder. */
  resolveFfmpegFn?: ((configuredPath?: string) => FfmpegTools) | undefined;
  spawnFn?: ((binary: string, args: string[]) => ChildProcess) | undefined;
  /** Test seam: device enumeration; defaults to running `-list_devices`. */
  enumerateDevicesFn?: (
    ffmpegPath?: string | undefined,
    resolveFfmpegFn?: ((configuredPath?: string) => FfmpegTools) | undefined,
    spawnFn?: ((binary: string, args: string[]) => ChildProcess) | undefined,
  ) => Promise<string[]>;
  /** Test seam: temp-dir base for the recording operations. */
  operationBaseDir?: string | undefined;
}

export class SidebarVoiceService {
  private readonly recorders = new Map<string, SidebarVoiceRecorder>();
  /** Stopped recorders whose transcription is still running; disposed aborts them. */
  private readonly inFlight = new Set<SidebarVoiceRecorder>();
  private readonly audit: VoiceAuditLog;
  private readonly shared: SharedWhisperRunnerService;
  private deviceCache: string[] | undefined;

  constructor(private readonly options: SidebarVoiceServiceOptions) {
    this.audit = new VoiceAuditLog(options.auditSink ?? new VoiceAuditFileSink());
    this.shared = options.shared ?? getSharedWhisperRunnerService();
  }

  /** True when a recording is live for this conversation. */
  isRecording(conversationId: string): boolean {
    return this.recorders.has(conversationId);
  }

  /**
   * Start a recording for one conversation. A second start while one is live is
   * rejected with a `voiceState` error (AC3).
   */
  async voiceStart(conversationId: string): Promise<void> {
    if (this.recorders.has(conversationId)) {
      this.postState(conversationId, 'idle', 'Already recording for this chat.');
      return;
    }
    const config = this.options.getConfig();
    if (!voiceEnabledFor(config)) {
      this.postState(conversationId, 'idle', 'Voice input is not available in this window.');
      return;
    }
    const voice = config.voice;
    const input = voice?.input;
    const maxSeconds = input?.max_seconds ?? 300;
    const ffmpegPath = config.video?.ffmpeg_path;
    try {
      const device = input?.device ?? (await this.firstAudioDevice(ffmpegPath));
      if (!device) {
        this.postState(
          conversationId,
          'idle',
          'No audio capture device found. Set voice.input.device to the exact dshow name.',
        );
        return;
      }
      const recorder = await SidebarVoiceRecorder.start(conversationId, {
        device,
        maxSeconds,
        ...(ffmpegPath ? { ffmpegPath } : {}),
        onAutoStop: () =>
          logDetachedRejection(this.voiceStop(conversationId), 'sidebar: dictation auto-stop'),
        onEarlyFailure: (message) => this.handleEarlyFailure(conversationId, message),
        ...(this.options.resolveFfmpegFn ? { resolveFfmpegFn: this.options.resolveFfmpegFn } : {}),
        ...(this.options.spawnFn ? { spawnFn: this.options.spawnFn } : {}),
        ...(this.options.operationBaseDir ? { baseDir: this.options.operationBaseDir } : {}),
      });
      // A child that died before start() returned (a privacy block, a bad
      // device) fired onEarlyFailure while the map was still empty; the
      // recorder carries the message so this branch can report it.
      const earlyFailure = recorder.earlyFailure();
      if (earlyFailure) {
        recorder.dispose();
        logDetachedRejection(
          recorder.operation.dispose(),
          'sidebar: dispose a failed dictation operation',
        );
        this.postState(conversationId, 'idle', earlyFailure);
        return;
      }
      this.recorders.set(conversationId, recorder);
      this.postState(conversationId, 'recording');
    } catch (error) {
      // `FfmpegMissingError`'s message already fits the voiceState error path.
      this.postState(
        conversationId,
        'idle',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /**
   * Stop the recording for one conversation. No recorder is an idempotent
   * no-op posting `voiceState idle` — never a second transcript, never a crash
   * (plan §Semantics).
   */
  async voiceStop(conversationId: string): Promise<void> {
    const recorder = this.recorders.get(conversationId);
    if (!recorder) {
      this.postState(conversationId, 'idle');
      return;
    }
    this.recorders.delete(conversationId);
    // Quick press: the stop lands while the child is still starting, or the
    // hold was under ~300 ms. Abort before normalize/whisper — no orphan, no
    // transcript, idle (plan §8, AC15).
    if (recorder.isQuickPress()) {
      recorder.abort();
      await recorder.operation.dispose();
      this.postState(conversationId, 'idle');
      return;
    }
    const durationMs = recorder.durationMs();
    let result: RecorderStopResult;
    try {
      result = await recorder.stop();
    } catch (error) {
      recorder.abort();
      await recorder.operation.dispose();
      this.postState(
        conversationId,
        'idle',
        error instanceof Error ? error.message : String(error),
      );
      return;
    }
    if (result !== 'finished') {
      // Stuck (killed at the deadline) or non-zero exit: the WAV is not trusted,
      // so nothing reaches whisper (Claude MEDIUM-5, AC2/AC8).
      const message =
        result === 'stuck'
          ? 'The recording did not stop cleanly; ffmpeg was killed after 3 seconds.'
          : recorder.failureMessage();
      recorder.abort();
      await recorder.operation.dispose();
      this.postState(conversationId, 'idle', message);
      return;
    }
    logDetachedRejection(
      this.transcribe(conversationId, recorder, durationMs),
      'sidebar: dictation transcription',
    );
    this.inFlight.add(recorder);
  }

  /**
   * `forge.toggleDictation` (Claude LOW-3): ALWAYS toggles for the visible
   * conversation, whatever the mode. VS Code keybindings have no key-up event,
   * so HOLD cannot be bound to a key; tap can.
   */
  toggle(): void {
    const conversationId = this.options.activeConversationId();
    if (this.recorders.has(conversationId)) {
      logDetachedRejection(this.voiceStop(conversationId), 'sidebar: dictation toggle stop');
    } else {
      logDetachedRejection(this.voiceStart(conversationId), 'sidebar: dictation toggle start');
    }
  }

  /** Provider dispose: every child dies and every operation goes (AC10), including
   *  a transcription in flight — the recorder left the map at stop, so the abort
   *  that cancels whisper mid-run comes from this set. */
  dispose(): void {
    for (const recorder of [...this.recorders.values(), ...this.inFlight]) {
      recorder.dispose();
      logDetachedRejection(recorder.operation.dispose(), 'sidebar: dispose a dictation operation');
    }
    this.recorders.clear();
    this.inFlight.clear();
  }

  private async firstAudioDevice(ffmpegPath: string | undefined): Promise<string | undefined> {
    // Cached per service: the device list does not change between presses, and
    // re-running `-list_devices` on every start is a spawn per press.
    if (!this.deviceCache) {
      const enumerate =
        this.options.enumerateDevicesFn ??
        ((
          path?: string,
          resolveFn?: (p?: string) => FfmpegTools,
          spawn?: (b: string, a: string[]) => ChildProcess,
        ) => enumerateAudioDevices(path, resolveFn, spawn));
      this.deviceCache = await enumerate(
        ffmpegPath,
        this.options.resolveFfmpegFn,
        this.options.spawnFn,
      );
    }
    return this.deviceCache[0];
  }

  private handleEarlyFailure(conversationId: string, message: string): void {
    const recorder = this.recorders.get(conversationId);
    if (!recorder) return;
    this.recorders.delete(conversationId);
    recorder.dispose();
    logDetachedRejection(
      recorder.operation.dispose(),
      'sidebar: dispose a failed dictation operation',
    );
    this.postState(conversationId, 'idle', message);
  }

  private async transcribe(
    conversationId: string,
    recorder: SidebarVoiceRecorder,
    durationMs: number,
  ): Promise<void> {
    const config = this.options.getConfig();
    const voice = config.voice;
    const input = voice?.input;
    try {
      this.postState(conversationId, 'transcribing');
      // ONE resolution function for both consumers (HIGH-A): the own live
      // server, our own start with the extension-level confirmer, or the CLI
      // fallback / named error. The gateStartup throw never escapes here.
      const resolved = await this.shared.resolve(config, this.options.confirmStart);
      const source = await recorder.operation.adopt(recorder.getSourcePath(), 'audio/wav');
      const ingress = new VoiceIngress(resolved.runner, this.audit, this.options.normalize);
      const runIngress = (): ReturnType<VoiceIngress['run']> =>
        ingress.run(recorder.operation, source, {
          surface: 'sidebar',
          language: voice?.language ?? 'auto',
          ...(voice?.bias_prompt ? { initialPrompt: voice.bias_prompt } : {}),
          audioMs: durationMs,
          normalize: {
            ...(config.video?.ffmpeg_path ? { ffmpegPath: config.video.ffmpeg_path } : {}),
            trimSilence: voice?.trim_silence !== false,
          },
          signal: recorder.signal,
        });
      // Residency activity covers normalization as well as the HTTP request, so
      // the idle timer cannot stop the server between those two phases.
      const result = resolved.withActivity
        ? await resolved.withActivity(runIngress)
        : await runIngress();
      if (!result.ok && result.reason === 'cancelled' && recorder.signal.aborted) {
        // A dispose mid-transcription cancelled whisper: silent idle, no error.
        this.postState(conversationId, 'idle');
        return;
      }
      if (!result.ok) {
        const cause = result.detail.trim().split(/\r?\n/).pop()?.slice(0, 300) ?? '';
        this.postState(
          conversationId,
          'idle',
          cause
            ? `Could not transcribe (${result.reason}): ${cause}`
            : `Could not transcribe (${result.reason}).`,
        );
        return;
      }
      const autoSend = input?.auto_send === true && wordCount(result.text) >= 3;
      // Terminal audit row: the sidebar has no draft step, so the service writes
      // `admitted` itself (Claude MEDIUM-4).
      this.audit.admitted(
        admittedFrom(recorder.operation.id, result.transcript, {
          audioMs: durationMs,
          autoSubmitted: autoSend,
          editedBeforeSubmit: false,
          grammarMatch: null,
        }),
      );
      this.options.post({
        type: 'voiceTranscript',
        conversationId,
        text: result.text,
        ...(autoSend ? { autoSend: true } : {}),
      });
      this.postState(conversationId, 'idle');
    } catch (error) {
      if (recorder.signal.aborted) {
        // A dispose during transcription cancelled whisper: silent idle, no error row.
        this.postState(conversationId, 'idle');
        return;
      }
      this.postState(
        conversationId,
        'idle',
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      this.inFlight.delete(recorder);
      await recorder.operation.dispose();
    }
  }

  private postState(
    conversationId: string,
    state: 'recording' | 'transcribing' | 'idle',
    error?: string,
  ): void {
    this.options.post({
      type: 'voiceState',
      conversationId,
      state,
      ...(error ? { error } : {}),
    });
  }
}

/** Whisper turns silence into "Thank you."; the ≥3-word gate guards auto-send (Claude MEDIUM-2). */
function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}
