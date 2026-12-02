import * as crypto from 'crypto';

/**
 * Hold one unconfirmed transcript per chat in memory with a TTL; reload drops
 * it. Drafts are created after `VoiceOperation.dispose()`, so they cannot retain
 * audio.
 */

/** Matches `RemotePendingPrompt`: long enough to read, short enough to forget. */
const DEFAULT_TTL_MS = 10 * 60_000;

export interface VoiceDraft {
  /** Short and user-visible; shown in the echo so the user can name it. */
  readonly draftId: string;
  readonly channel: string;
  readonly chatId: string;
  /** Exactly what STT produced. Never edited in place. */
  readonly transcript: string;
  /** Ties this draft to its §20.1 audit rows. */
  readonly operationId: string;
  readonly createdAt: number;
}

/**
 * What an inbound message means while a draft is pending.
 *
 * `correct` is what makes editing work without a verb: the user reads the echo,
 * types what they meant, and it sends. No `/edit`, no correlation id to quote.
 */
export type DraftResolution =
  | { kind: 'send'; draft: VoiceDraft; text: string; edited: boolean }
  | { kind: 'discard'; draft: VoiceDraft }
  | { kind: 'none' };

/**
 * Confirm verbs are slash-prefixed and deliberately NOT `yes`/`approve`/`cancel`.
 * Reusing approval vocabulary for draft confirmation is exactly how the two
 * gates collide, and a slash verb cannot be produced accidentally by a
 * transcript nor collide with the §8A grammar, which matches bare words only.
 */
const SEND_VERBS = new Set(['/ok', '/send']);
const DISCARD_VERBS = new Set(['/no', '/discard']);

export class PendingVoiceDraft {
  private readonly held = new Map<string, VoiceDraft>();

  constructor(private readonly ttlMs: number = DEFAULT_TTL_MS) {}

  /**
   * Holds one draft per chat, replacing any older one.
   *
   * One-per-chat mirrors `RemotePendingPrompt.hold()` and removes any need to
   * correlate an ambiguous reply against several outstanding drafts. The caller
   * tells the user when this replaced something.
   */
  hold(
    input: Omit<VoiceDraft, 'draftId' | 'createdAt'>,
    now = Date.now(),
  ): { draft: VoiceDraft; replaced: VoiceDraft | undefined } {
    const mapKey = key(input.channel, input.chatId);
    const replaced = this.peek(input.channel, input.chatId, now);
    const draft: VoiceDraft = {
      ...input,
      draftId: crypto.randomBytes(2).toString('hex'),
      createdAt: now,
    };
    this.held.set(mapKey, draft);
    return { draft, replaced };
  }

  /** The live draft for a chat, or undefined when there is none or it aged out. */
  peek(channel: string, chatId: string, now = Date.now()): VoiceDraft | undefined {
    const mapKey = key(channel, chatId);
    const draft = this.held.get(mapKey);
    if (!draft) return undefined;
    if (now - draft.createdAt > this.ttlMs) {
      this.held.delete(mapKey);
      return undefined;
    }
    return draft;
  }

  /**
   * Interprets one inbound text against the pending draft and clears it on any
   * terminal outcome.
   *
   * Callers must consult this AFTER the approval gate: an approval is blocking a
   * running turn while a draft is blocking nothing, and the cost of a wrong
   * answer is asymmetric -- a mis-routed "approve" could authorise a file write,
   * a mis-routed "/ok" sends a prompt the user is looking at.
   */
  resolve(channel: string, chatId: string, text: string, now = Date.now()): DraftResolution {
    const draft = this.peek(channel, chatId, now);
    if (!draft) return { kind: 'none' };
    const verb = text.trim().toLowerCase();
    this.clear(channel, chatId);
    if (SEND_VERBS.has(verb)) {
      return { kind: 'send', draft, text: draft.transcript, edited: false };
    }
    if (DISCARD_VERBS.has(verb)) return { kind: 'discard', draft };
    return { kind: 'send', draft, text: text.trim(), edited: true };
  }

  clear(channel: string, chatId: string): void {
    this.held.delete(key(channel, chatId));
  }

  /**
   * Drops every draft for a chat on re-auth. An unconfirmed transcript must not
   * survive a session lock or TOTP challenge: the draft holds a transcript, it
   * does not hold an authorization.
   */
  clearChannel(channel: string): void {
    for (const mapKey of [...this.held.keys()]) {
      if (mapKey.startsWith(`${channel}\0`)) this.held.delete(mapKey);
    }
  }
}

function key(channel: string, chatId: string): string {
  return `${channel}\0${chatId}`;
}
