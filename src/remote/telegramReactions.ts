/**
 * The reaction a remote prompt leaves on the sender's own message.
 *
 * A receipt used to be a text line that deleted itself after ten seconds; a
 * reaction is the message the sender already has, marked in place. Two states
 * only: the prompt was taken up (👀) and its turn finished (👍). ✅ is not here
 * because the Bot API refuses it as a message reaction, so "done" reads as 👍.
 *
 * The chat is remembered once a reaction call fails: an old client, or a group
 * without reaction rights, would otherwise be asked again on every prompt of
 * that window's life. The state is in memory on purpose — a restart tries once
 * more, which is the only way a client that gained the ability gets it back.
 */
import { getLogger } from '../util/logger';

const log = getLogger();

/** Put on the sender's message when the prompt is taken up. */
export const REACTION_ACCEPTED = '👀';
/** Put on the same message when its turn finishes. */
export const REACTION_COMPLETED = '👍';

/**
 * Bot API's `reaction` field: an array of ReactionType, never a bare emoji
 * string — Telegram refuses a string with 400 and the chat would switch its
 * reactions off on the very first prompt.
 */
type TelegramMessageReaction = ReadonlyArray<{ type: 'emoji'; emoji: string }>;

/**
 * The `setMessageReaction` body, typed so a bare emoji cannot compile into it.
 * A type alias rather than an interface: the Bot API call takes
 * `Record<string, unknown>`, and only an alias carries the implicit index
 * signature that assignment needs.
 */
export type TelegramReactionCallBody = {
  chat_id: string;
  message_id: number;
  reaction: TelegramMessageReaction;
};

type SetReactionCall = (
  chatId: string,
  messageId: number,
  emoji: string,
  signal?: AbortSignal,
) => Promise<void>;

export class TelegramReactionReceipts {
  /** Chats whose reaction call has already failed; never retried this window. */
  private readonly disabledChats = new Set<string>();

  constructor(
    private readonly set: SetReactionCall,
    private readonly onError?: ((message: string) => void) | undefined,
  ) {}

  /** Mark one message. Never throws: a reaction is presentation, not a turn. */
  async react(
    chatId: string,
    providerMessageId: string,
    emoji: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.disabledChats.has(chatId)) return;
    // A record whose id is not a message id has nothing the Bot API can mark.
    // That is not a failure, so the chat keeps its reactions.
    const messageId = Number(providerMessageId);
    if (!Number.isSafeInteger(messageId) || messageId <= 0) return;
    try {
      await this.set(chatId, messageId, emoji, signal);
    } catch (err) {
      // Two reactions of one chat can be in flight when the first fails: the
      // entry check above ran before this mark existed. Re-checking here keeps
      // the report to one per chat.
      if (this.disabledChats.has(chatId)) return;
      this.disabledChats.add(chatId);
      const message = `Forge Telegram reaction failed for chat ${chatId} and reactions are off for it: ${
        err instanceof Error ? err.message : String(err)
      }`;
      if (this.onError) this.onError(message);
      else log.warn(message);
    }
  }
}
