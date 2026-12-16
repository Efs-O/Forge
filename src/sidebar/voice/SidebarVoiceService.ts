import type { ForgeConfig } from '../../config/types';
import type { HostToWebview } from '../messageBridge';
import { VoiceIngress, type NormalizeStep } from '../../voice/VoiceIngress';
import { VoiceAuditLog, admittedFrom, type VoiceAuditSink } from '../../voice/VoiceAudit';
import { VoiceAuditFileSink } from '../../voice/VoiceAuditFileSink';
import { VoiceLastRecorder } from '../../voice/VoiceLastRecorder';
import {
  SidebarVoiceRecorder,
  MIN_CLIP_MS,
  enumerateAudioDevices,
  type RecorderStopResult,
} from './SidebarVoiceRecorder';
import type { SharedWhisperRunnerService, StartConfirmer } from '../../voice/SharedWhisperRunner';
import { logDetachedRejection } from '../../util/detachedPromise';
import { voiceEnabledFor } from '../sidebarPayloads';
import * as fs from 'fs/promises';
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
 * error; a stop under `MIN_CLIP_MS` (1000 ms) never reaches whisper — it posts
 * the too-short message with a started+rejected audit pair (VOICE_FIXES_BATCH_PLAN
 * item 3), replacing the old silent quick-press cancel.
 */

/** The guard's user-facing line: one threshold, one message. */
const TOO_SHORT_MESSAGE = 'Too short to transcribe — speak a little longer.';

/** The friendly line for whisper-server's raw HTTP 400 (no raw HTTP text). */
const BAD_CLIP_MESSAGE = 'Could not transcribe that clip — please try again';

/** Matches the raw 400 ANYWHERE in the full detail, not just its last line. */
const HTTP_400_DETAIL = /HTTP 400/;

export interface SidebarVoiceServiceOptions {
  /** Live config read: a mode or device change must be seen on the next press. */
  getConfig: () => ForgeConfig;
  post: (msg: HostToWebview) => void;
  /** The visible conversation the toggle command targets (Claude LOW-3). */
  activeConversationId: () => string;
  /** The extension-level shared runner. */
  shared: SharedWhisperRunnerService;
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
  /** Test seam: the voice-last insurance dir; defaults to `~/.forge/voice-last`. */
  voiceLastDir?: string | undefined;
}

export class SidebarVoiceService {
  private readonly recorders = new Map<string, SidebarVoiceRecorder>();
  /** Starts in flight, keyed by conversation, each with its own abort (FIX-2). */
  private readonly pendingStarts = new Map<string, AbortController>();
  /** Stopped recorders whose transcription is still running; disposed aborts them. */
  private readonly inFlight = new Set<SidebarVoiceRecorder>();
  /**
   * Per-conversation start counter (Claude review, fix 3): a stop's late idle
   * post is dropped when a newer start already took over the chat.
   */
  private readonly startGenerations = new Map<string, number>();
  private readonly audit: VoiceAuditLog;
  private readonly shared: SharedWhisperRunnerService;
  private readonly lastRecorder: VoiceLastRecorder;
  private deviceCache: string[] | undefined;

  constructor(private readonly options: SidebarVoiceServiceOptions) {
    this.audit = new VoiceAuditLog(options.auditSink ?? new VoiceAuditFileSink());
    this.shared = options.shared;
    this.lastRecorder = new VoiceLastRecorder(options.voiceLastDir);
  }

  /** True when a recording is live for this conversation, including a start in flight. */
  isRecording(conversationId: string): boolean {
    return this.recorders.has(conversationId) || this.pendingStarts.has(conversationId);
  }

  /**
   * The rejection post for a second start while one is live: the CURRENT state
   * with the error attached, so the UI keeps its ring (AC3, validator LOW-1).
   */
  private rejectSecondStart(conversationId: string): boolean {
    if (this.recorders.has(conversationId) || this.pendingStarts.has(conversationId)) {
      this.postState(conversationId, 'recording', 'Already recording for this chat.');
      return true;
    }
    if (this.isTranscribing(conversationId)) {
      this.postState(conversationId, 'transcribing', 'Already transcribing for this chat.');
      return true;
    }
    return false;
  }

  /**
   * Start a recording for one conversation. A second start while one is live
   * (pending or recording) or transcribing is REJECTED with the conversation's
   * CURRENT state and the error attached, so the UI keeps its ring (AC3,
   * validator LOW-1). The start gap is covered by a pending entry with its own
   * abort: a voiceStop landing in it cancels THIS start instead of posting a
   * lost idle, and a double start cannot overwrite the first child (FIX-2).
   */
  async voiceStart(conversationId: string): Promise<void> {
    if (this.rejectSecondStart(conversationId)) return;
    const config = this.options.getConfig();
    if (!voiceEnabledFor(config)) {
      this.postState(conversationId, 'idle', 'Voice input is not available in this window.');
      return;
    }
    const voice = config.voice;
    const input = voice?.input;
    const maxSeconds = input?.max_seconds ?? 300;
    const ffmpegPath = config.video?.ffmpeg_path;
    const controller = new AbortController();
    this.pendingStarts.set(conversationId, controller);
    // Every accepted start takes over the chat: any stop still awaiting its
    // insurance copy must drop its late idle post (fix 3).
    this.startGenerations.set(conversationId, (this.startGenerations.get(conversationId) ?? 0) + 1);
    this.postState(conversationId, 'recording');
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
      if (controller.signal.aborted) {
        // FIX-2(a): the stop landed during enumeration — nothing was spawned.
        this.postState(conversationId, 'idle');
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
      if (controller.signal.aborted) {
        // FIX-2(a): the stop landed while the child was starting — kill it, so
        // no orphan survives and no transcript follows (AC15's pending case).
        recorder.dispose();
        await recorder.operation.dispose();
        this.postState(conversationId, 'idle');
        return;
      }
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
    } catch (error) {
      // `FfmpegMissingError`'s message already fits the voiceState error path.
      this.postState(
        conversationId,
        'idle',
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      this.pendingStarts.delete(conversationId);
    }
  }

  /**
   * Stop the recording for one conversation. No recorder is an idempotent
   * no-op posting `voiceState idle` — never a second transcript, never a crash
   * (plan §Semantics). A stop landing in a pending start cancels THAT start
   * (FIX-2); a stop while a transcription is in flight does not post idle
   * early — the transcribe path posts it when it settles (FIX-5).
   */
  async voiceStop(conversationId: string): Promise<void> {
    const recorder = this.recorders.get(conversationId);
    if (!recorder) {
      const pending = this.pendingStarts.get(conversationId);
      if (pending) {
        // FIX-2(a): cancel the start in flight; voiceStart's abort path posts
        // idle once it wakes, so no orphan child and no transcript follow.
        pending.abort();
        return;
      }
      // FIX-5 (Claude L1): an in-flight transcription keeps the ring — an
      // auto-stop mid-hold followed by a release must not drop transcribing→idle.
      if (this.isTranscribing(conversationId)) return;
      this.postState(conversationId, 'idle');
      return;
    }
    this.recorders.delete(conversationId);
    // The duration is read ONCE here and passed through: re-reading it after
    // abort() could log a 999 ms stop as 1000 ms (Claude review, fix 2).
    // Minimum-clip guard (VOICE_FIXES_BATCH_PLAN item 3): a stop under
    // MIN_CLIP_MS never calls whisper — the quick-press path stops ffmpeg
    // before the WAV header is finalised, so the kept insurance file is the
    // source clip, not the unfinished WAV.
    const durationMs = recorder.elapsedMs();
    if (durationMs < MIN_CLIP_MS) {
      await this.rejectTooShort(conversationId, recorder, durationMs);
      return;
    }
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
   * The too-short terminal outcome: the started audit row is emitted HERE,
   * before the terminal row, so every terminal row keeps a started pair
   * (`started` is only written inside `ingress.run` otherwise — the guard fires
   * before it, Forge F2). The insurance copy keeps the source clip with
   * `normalized: false`, then the child dies and the operation goes.
   *
   * The idle post is GENERATION-guarded (Claude review, fix 3): the copy and
   * the audit rows run before it, and a new press on this chat during that
   * window has already posted `recording` and bumped the generation — this
   * stale stop must not clobber it.
   */
  private async rejectTooShort(
    conversationId: string,
    recorder: SidebarVoiceRecorder,
    durationMs: number,
  ): Promise<void> {
    const generation = this.startGenerations.get(conversationId) ?? 0;
    recorder.abort();
    const sourcePath = recorder.getSourcePath();
    await this.lastRecorder.keep(sourcePath, {
      ts_ms: Date.now(),
      audio_ms: durationMs,
      language: this.options.getConfig().voice?.language ?? 'auto',
      surface: 'sidebar',
      outcome: 'rejected',
      reason: 'too_short',
      normalized: false,
    });
    let bytes = 0;
    try {
      bytes = (await fs.stat(sourcePath)).size;
    } catch {
      // An unreadable source still gets its audit pair; the copy already ran.
    }
    this.audit.started({
      operation_id: recorder.operation.id,
      surface: 'sidebar',
      audio_ms: durationMs,
      bytes,
      media_type: 'audio/wav',
    });
    this.audit.rejected({
      operation_id: recorder.operation.id,
      reason: 'too_short',
      detail: TOO_SHORT_MESSAGE,
    });
    await recorder.operation.dispose();
    if ((this.startGenerations.get(conversationId) ?? 0) === generation) {
      this.postState(conversationId, 'idle', TOO_SHORT_MESSAGE);
    }
  }

  /**
   * `forge.toggleDictation` (Claude LOW-3): ALWAYS toggles for the visible
   * conversation, whatever the mode. VS Code keybindings have no key-up event,
   * so HOLD cannot be bound to a key; tap can.
   */
  toggle(): void {
    const conversationId = this.options.activeConversationId();
    if (this.isRecording(conversationId)) {
      logDetachedRejection(this.voiceStop(conversationId), 'sidebar: dictation toggle stop');
    } else {
      logDetachedRejection(this.voiceStart(conversationId), 'sidebar: dictation toggle start');
    }
  }

  /** Provider dispose: every child dies and every operation goes (AC10), including
   *  a transcription in flight — the recorder left the map at stop, so the abort
   *  that cancels whisper mid-run comes from this set. */
  dispose(): void {
    for (const controller of this.pendingStarts.values()) controller.abort();
    this.pendingStarts.clear();
    for (const recorder of [...this.recorders.values(), ...this.inFlight]) {
      recorder.dispose();
      logDetachedRejection(recorder.operation.dispose(), 'sidebar: dispose a dictation operation');
    }
    this.recorders.clear();
    this.inFlight.clear();
    this.startGenerations.clear();
  }

  /** True when a transcription for this conversation is still running. */
  private isTranscribing(conversationId: string): boolean {
    for (const recorder of this.inFlight) {
      if (recorder.conversationId === conversationId) return true;
    }
    return false;
  }

  private async firstAudioDevice(ffmpegPath: string | undefined): Promise<string | undefined> {
    // FIX-6 (Claude L2): cache only a NON-EMPTY list — an empty result means no
    // mic was found NOW, not never; a device plugged in later must be found.
    if (this.deviceCache && this.deviceCache.length > 0) return this.deviceCache[0];
    const enumerate =
      this.options.enumerateDevicesFn ??
      ((
        path?: string,
        resolveFn?: (p?: string) => FfmpegTools,
        spawn?: (b: string, a: string[]) => ChildProcess,
      ) => enumerateAudioDevices(path, resolveFn, spawn));
    const devices = await enumerate(ffmpegPath, this.options.resolveFfmpegFn, this.options.spawnFn);
    if (devices.length > 0) this.deviceCache = devices;
    return devices[0];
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
      const ingress = new VoiceIngress(
        resolved.runner,
        this.audit,
        this.options.normalize,
        this.lastRecorder,
      );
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
        // The raw whisper-server 400 is technical noise for a one-second tap;
        // map it to the friendly line. The match runs on the FULL detail, not
        // the last-line trim below, so a status that is not on the last line
        // still maps (Claude B6). Other stt_failed causes keep the detail line.
        if (result.reason === 'stt_failed' && HTTP_400_DETAIL.test(result.detail)) {
          this.postState(conversationId, 'idle', BAD_CLIP_MESSAGE);
          return;
        }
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
