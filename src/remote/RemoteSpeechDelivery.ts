import { encodeToOpus } from '../voice/AudioNormalizer';
import { PiperRunner, type PiperOptions } from '../voice/PiperRunner';
import { isWorthSpeaking, renderForSpeech } from '../voice/SpeechRenderer';
import { VoiceOperation } from '../voice/VoiceOperation';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import { stripConversationIdentity } from './RemoteReplyIdentity';
import type { ForgeConfig } from '../config/types';
import type { RemoteChannel } from './types';

/** Speaks only after text delivery; speech supplements the readable reply.
 * TTS/upload failures never undo delivered text, but the first failure is
 * surfaced once so the optional channel does not fail silently.
 */

export interface SpeechSettings {
  readonly enabled: boolean;
  readonly voiceEn: string;
  readonly voiceEl: string;
  readonly maxChars: number;
  readonly ffmpegPath?: string | undefined;
}

export class RemoteSpeechDelivery {
  private warned = false;
  /**
   * Live on/off, flipped by `/voice` without rebuilding the transport: a
   * rebuild disposes the controller and with it the pending auto-deletes of
   * the very `/voice` command that caused it.
   */
  private on = true;

  constructor(
    private readonly channel: RemoteChannel,
    private readonly piper: PiperRunner,
    private readonly settings: () => SpeechSettings,
    private readonly signal?: AbortSignal,
    private readonly onError?: (message: string) => void,
  ) {}

  /**
   * Renders, synthesizes, encodes and uploads. Returns whether audio was sent,
   * which is false for every ordinary "nothing worth speaking" case as well as
   * for failures -- the caller treats both the same.
   */
  setEnabled(on: boolean): void {
    this.on = on;
  }

  async speak(chatId: string, markdown: string): Promise<boolean> {
    const settings = this.settings();
    if (!this.on || !settings.enabled || !this.channel.sendVoice) return false;
    // The chat label is a written navigation aid and nothing else. Its title is
    // the sender's own first prompt, so leaving it in made every spoken reply
    // open by reading the question back before answering it.
    const body = stripConversationIdentity(markdown);
    const language = detectLanguage(body);
    const spoken = renderForSpeech(body, { language, maxChars: settings.maxChars });
    if (!isWorthSpeaking(spoken)) return false;

    const operation = await VoiceOperation.create();
    try {
      const voice = language === 'el' ? settings.voiceEl : settings.voiceEn;
      const wav = await this.piper.synthesize(operation, spoken, voice, this.signal);
      const ogg = await encodeToOpus(operation, wav, {
        ffmpegPath: settings.ffmpegPath,
        ...(this.signal ? { signal: this.signal } : {}),
      });
      await this.channel.sendVoice(chatId, ogg, this.signal);
      return true;
    } catch (error) {
      // A stopped transport is not a failing voice: no warning, nowhere to send it.
      if (this.signal?.aborted) return false;
      if (!this.warned) {
        this.warned = true;
        const message = `Forge: spoken replies are failing (${
          error instanceof Error ? error.message : String(error)
        }). Text delivery is unaffected.`;
        this.onError?.(message);
        // The sender is usually away from the PC; a local popup alone is unseen.
        await this.channel
          .send(chatId, message, this.signal ? { signal: this.signal } : {})
          .catch((sendError: unknown) => {
            // The warning the sender never received is the one thing that had
            // to arrive, so the local report is not enough.
            getLogger().warn(
              `[remote] could not tell ${chatId} that spoken replies are failing: ${describeError(sendError)}`,
            );
          });
      }
      return false;
    } finally {
      await operation.dispose();
    }
  }
}

/**
 * Picks a voice from the script the reply is written in.
 *
 * Character counting rather than a language model: replies here are routinely
 * mixed ("κάνε commit τις αλλαγές"), and what matters is only which of two
 * voices pronounces the majority correctly. A Greek voice reading occasional
 * English technical terms is far more intelligible than the reverse, so any
 * meaningful Greek presence wins.
 */
function detectLanguage(text: string): 'en' | 'el' {
  const greek = text.match(/\p{Script=Greek}/gu)?.length ?? 0;
  const latin = text.match(/\p{Script=Latin}/gu)?.length ?? 0;
  return greek > 0 && greek * 4 >= latin ? 'el' : 'en';
}

/** Builds the delivery service from config, or undefined when speech is off. */
export function buildSpeechDelivery(
  channel: RemoteChannel,
  config: ForgeConfig,
  signal?: AbortSignal,
  onError?: (message: string) => void,
): RemoteSpeechDelivery | undefined {
  // Built whenever Piper is configured, so `/voice on|off` is a live flag
  // (setEnabled) rather than a transport rebuild.
  const output = config.voice?.output;
  if (!output?.piper_binary || !output.voices_dir) return undefined;
  const piperOptions: PiperOptions = {
    binary: output.piper_binary,
    voicesDir: output.voices_dir,
  };
  const delivery = new RemoteSpeechDelivery(
    channel,
    new PiperRunner(piperOptions),
    () => ({
      enabled: true,
      voiceEn: output.voice_en ?? 'en_US-amy-medium',
      voiceEl: output.voice_el ?? 'el_GR-joy-medium',
      maxChars: output.max_chars ?? 600,
      ...(config.video?.ffmpeg_path ? { ffmpegPath: config.video.ffmpeg_path } : {}),
    }),
    signal,
    onError,
  );
  delivery.setEnabled(output.enabled === true);
  return delivery;
}
