import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import type { VoiceRejectionReason, VoiceSurface } from './VoiceTypes';

/**
 * The dictation insurance copy (VOICE_FIXES_BATCH_PLAN.md item 1): after every
 * terminal outcome with audio, the recording is kept as exactly one file pair
 * in the voice-last directory -- `record.wav` plus `last.json` beside it. Each
 * outcome overwrites both; there is no TTL and no count knob (bounded by
 * `voice.input.max_seconds`).
 *
 * Concurrency has two layers. keep() calls are serialized on a MODULE-level
 * chain keyed by the resolved directory: the sidebar service and the Telegram
 * bridge each own an instance, and their dictations can finish at the same
 * time, so per-instance chains would let the pair mix two runs (Claude
 * revalidation, finding 1). The chain's tail is caught per link, so one
 * unexpected throw cannot break every later keep(). Across processes sharing
 * the directory, each call writes to its OWN temp name -- pid + random suffix
 * -- and renames into place; a failed rename deletes that call's own temps.
 * Nothing reads the `.tmp` files back.
 *
 * Best-effort: any failure logs a warning and never fails the dictation. A
 * source file that was never created (a tap so short ffmpeg wrote nothing)
 * keeps nothing, silently.
 */

/** The metadata beside the kept recording; `undefined` fields drop from the JSON. */
export interface VoiceLastMeta {
  readonly ts_ms?: number | undefined;
  readonly audio_ms?: number | undefined;
  readonly backend?: string | undefined;
  readonly model?: string | undefined;
  readonly language?: string | undefined;
  readonly surface?: VoiceSurface | undefined;
  readonly outcome?: 'admitted' | 'rejected' | 'failed' | undefined;
  readonly reason?: VoiceRejectionReason | undefined;
  readonly transcript?: string | undefined;
  /** True when normalization ran, so the kept file is the WAV whisper heard. */
  readonly normalized?: boolean | undefined;
}

/** Default base dir: `~/.forge/voice-last`. Inject a temp dir in tests. */
function defaultVoiceLastDir(): string {
  return path.join(os.homedir(), '.forge', 'voice-last');
}

/**
 * Serialization chains keyed by resolved directory, MODULE level: every
 * instance pointing at the same directory shares one chain, so the sidebar's
 * and the bridge's keeps interleave nowhere (finding 1). One entry per
 * directory ever used in the process.
 */
const chains = new Map<string, Promise<void>>();

export class VoiceLastRecorder {
  constructor(private readonly dir: string = defaultVoiceLastDir()) {}

  /**
   * Copy `audioPath` to `<dir>/record.wav` and write the meta to
   * `<dir>/last.json`, each via a per-call temp name + rename. Never throws.
   */
  keep(audioPath: string, meta: VoiceLastMeta): Promise<void> {
    const key = path.resolve(this.dir);
    const previous = chains.get(key) ?? Promise.resolve();
    // The tail is caught per link: one unexpected throw cannot break later keeps.
    const guarded = previous.then(() => this.keepOnce(audioPath, meta)).catch(() => undefined);
    chains.set(key, guarded);
    return guarded;
  }

  private async keepOnce(audioPath: string, meta: VoiceLastMeta): Promise<void> {
    try {
      await fs.access(audioPath);
    } catch {
      // Nothing was ever recorded here (a tap so short ffmpeg created no
      // file): "nothing to keep" is not a failure, so no warning either.
      return;
    }
    const token = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    const wavTmp = path.join(this.dir, `record.wav.tmp-${token}`);
    const jsonTmp = path.join(this.dir, `last.json.tmp-${token}`);
    try {
      await fs.mkdir(this.dir, { recursive: true });
      await fs.copyFile(audioPath, wavTmp);
      await fs.rename(wavTmp, path.join(this.dir, 'record.wav'));
      await fs.writeFile(jsonTmp, JSON.stringify(meta, null, 2));
      await fs.rename(jsonTmp, path.join(this.dir, 'last.json'));
    } catch (error) {
      // This call's own temps only: another writer's tmp may sit beside it.
      await fs.rm(wavTmp, { force: true }).catch(() => undefined);
      await fs.rm(jsonTmp, { force: true }).catch(() => undefined);
      // The dictation itself already succeeded or failed on its own merits;
      // losing the insurance copy is worth a warning, never a thrown turn.
      getLogger().warn(`voice: could not keep the last recording: ${describeError(error)}`);
    }
  }
}
