import type { ForgeConfig } from '../config/types';
import { VoiceAuditLog, type VoiceAuditSink } from '../voice/VoiceAudit';
import { VoiceAuditFileSink } from '../voice/VoiceAuditFileSink';
import type { PendingGate } from '../voice/VoiceGrammar';
import { PendingVoiceDraft } from '../voice/PendingVoiceDraft';
import type { RemoteInboundDisposition, RemoteInboundEvent, RemoteChannel } from './types';
import {
  type SpokenGateContext,
  type VoiceBridgeBundle,
  type VoiceBridgeSettings,
  type RemoteVoiceBridgeOptions,
} from './RemoteVoiceBridge';
import type { WhisperRunner } from '../voice/VoiceTypes';
import {
  getSharedWhisperRunnerService,
  type SharedWhisperRunnerService,
  type StartConfirmer,
} from '../sidebar/voice/SharedWhisperRunner';

export interface VoiceBridgeLifecycle {
  readonly confirmServerStart?: ((detail: string) => Promise<boolean>) | undefined;
  /** The transport's: stopping it cancels in-flight transcription and replies. */
  readonly signal?: AbortSignal | undefined;
  /** Test seam: the extension-level shared runner; defaults to the host singleton. */
  readonly shared?: SharedWhisperRunnerService | undefined;
}

export type VoiceBridgeFactory = (options: RemoteVoiceBridgeOptions) => VoiceBridgeBundle['bridge'];

export function buildVoiceBridge(
  channel: RemoteChannel,
  config: ForgeConfig,
  sink: VoiceAuditSink = new VoiceAuditFileSink(),
  lifecycle: VoiceBridgeLifecycle = {},
  createBridge: VoiceBridgeFactory,
): VoiceBridgeBundle | undefined {
  const voice = config.voice;
  if (voice?.enabled !== true || !voice.whisper_model) return undefined;
  const serverConfig = voice.server?.enabled === true ? voice.server : undefined;
  // The one binary whichever path runs needs: the server's when the server is
  // enabled, otherwise the runner's. The guard is the same one this function
  // always had — a path without its binary builds no bridge at all.
  const whisperBinary = serverConfig ? serverConfig.binary : voice.whisper_binary;
  if (!whisperBinary) return undefined;
  const drafts = new PendingVoiceDraft();
  // The extension-level shared service (SIDEBAR_VOICE_INPUT_PLAN.md §4,
  // HIGH-2/HIGH-A): ONE resolution function both consumers route through, so a
  // channel restart never stops the server and a foreign window's server is
  // never adopted. Resolution runs lazily at first use — a bridge is built
  // without probing, and the gateStartup throw never escapes to this consumer.
  const shared = lifecycle.shared ?? getSharedWhisperRunnerService();
  const confirmStart: StartConfirmer | undefined = lifecycle.confirmServerStart;
  const runner: WhisperRunner = {
    transcribe: async (wavPath, options) => {
      const resolved = await shared.resolve(config, confirmStart);
      return await resolved.runner.transcribe(wavPath, options);
    },
  };
  const bridge = createBridge({
    channel,
    runner,
    audit: new VoiceAuditLog(sink),
    drafts,
    settings: () => voiceSettings(config),
    ...(lifecycle.signal ? { signal: lifecycle.signal } : {}),
    // Residency activity covers normalization as well as the HTTP request, so
    // the idle timer cannot stop the server between those two phases; the CLI
    // fallback resolves without an activity wrapper.
    withActivity: async (operation) => {
      const resolved = await shared.resolve(config, confirmStart);
      return resolved.withActivity ? await resolved.withActivity(operation) : await operation();
    },
  });
  // Consumers never dispose the shared server: deactivate disposes it after
  // every provider dispose (plan §4 lifetime, Claude MEDIUM-1 — no refcount).
  return { bridge, drafts, dispose: async () => undefined };
}

function voiceSettings(config: ForgeConfig): VoiceBridgeSettings {
  const voice = config.voice;
  return {
    enabled: voice?.enabled === true,
    language: voice?.language ?? 'auto',
    maxBytes: voice?.input?.max_bytes ?? 25 * 1024 * 1024,
    maxSeconds: voice?.input?.max_seconds ?? 300,
    biasPrompt: voice?.bias_prompt ?? '',
    trimSilence: voice?.trim_silence !== false,
    ...(config.video?.ffmpeg_path ? { ffmpegPath: config.video.ffmpeg_path } : {}),
  };
}

export function buildSpokenGateContext(
  event: Extract<RemoteInboundEvent, { kind: 'voice' }>,
  nonce: string | undefined,
  deps: {
    pendingGates(chatId: string): PendingGate[];
    resolveSpoken(gateId: string, approve: boolean, chatId: string, nonce?: string): boolean;
    conversationFor(channel: string, chatId: string): string | undefined;
    interrupt(conversationId: string): void;
  },
): SpokenGateContext {
  return {
    gates: deps.pendingGates(event.chatId),
    nonce,
    resolve: (gateId, approve, resolveNonce) =>
      deps.resolveSpoken(gateId, approve, event.chatId, resolveNonce),
    cancel: () => {
      const conversationId = deps.conversationFor(event.channel, event.chatId);
      if (!conversationId) return false;
      deps.interrupt(conversationId);
      return true;
    },
  };
}

export async function resolveVoiceDraft(
  event: Extract<RemoteInboundEvent, { kind: 'text' }>,
  voice: VoiceBridgeBundle,
  deps: {
    touch(): void;
    say(text: string): Promise<void>;
    rerun(text: string): Promise<RemoteInboundDisposition>;
  },
): Promise<RemoteInboundDisposition | undefined> {
  const resolution = voice.drafts.resolve(event.channel, event.chatId, event.text);
  if (resolution.kind === 'none') return undefined;
  const text = voice.bridge.finishDraft(resolution);
  deps.touch();
  if (text === undefined) {
    await deps.say('Forge: draft discarded.');
    return { kind: 'handled' };
  }
  return await deps.rerun(text);
}
