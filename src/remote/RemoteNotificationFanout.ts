import type { RemoteBinding } from './types';
import type { RemoteRequestStore } from './RemoteRequestStore';
import type { RemoteMediaOutboxPayload } from './types';
import type { RemoteAgentProgress } from './RemoteAgentProgress';
import type { RemoteOutboxDelivery } from './RemoteOutboxDelivery';

export interface NotificationFanoutDeps {
  store: RemoteRequestStore;
  /** This transport's name. Filtering by it is what keeps two transports from
   *  double-delivering: each controller reaches only its own chats. */
  channelName: RemoteBinding['channel'];
  workspaceId: string;
  /** `notifyOutbox` is a durable write only; without this an idle outbox would
   *  sit on the item until some unrelated retry woke the delivery loop. */
  kick: () => void;
  /** Whether a live remote progress message already reports this turn. */
  ownsProgress: (conversationId: string) => boolean;
  progress?: RemoteAgentProgress;
  outbox?: RemoteOutboxDelivery;
}

/** Address host notifications to chats and return delivery counts to callers.
 * Per-window toggles stay in memory; `/clanker` is scoped to its chat.
 */
export class RemoteNotificationFanout {
  /** Chats that have run /notify off. */
  private readonly muted = new Set<string>();
  /** Chats that disabled turn mirroring, independent of notify_user. */
  private readonly unmirrored = new Set<string>();

  constructor(private readonly deps: NotificationFanoutDeps) {}

  setNotify(chatId: string, on: boolean): void {
    if (on) this.muted.delete(chatId);
    else this.muted.add(chatId);
  }

  isNotifyOn(chatId: string): boolean {
    return !this.muted.has(chatId);
  }

  setMirror(chatId: string, on: boolean): void {
    if (on) this.unmirrored.delete(chatId);
    else this.unmirrored.add(chatId);
  }

  isMirrorOn(chatId: string): boolean {
    return !this.unmirrored.has(chatId);
  }

  /** Conversation-scoped: compaction lines, notify_user, "chat cleared". */
  async toConversation(
    conversationId: string,
    text: string,
    media?: RemoteMediaOutboxPayload,
  ): Promise<number> {
    if (media) return this.toConversationMedia(conversationId, text, media);
    return this.send(this.chatsOn(conversationId), text, { conversationId });
  }

  /** Durable file delivery; the same outbox owns its ordering, retries and acknowledgement. */
  async toConversationMedia(
    conversationId: string,
    text: string,
    media: RemoteMediaOutboxPayload,
  ): Promise<number> {
    if (this.deps.channelName !== 'telegram') return 0;
    const chats = this.chatsOn(conversationId);
    if (chats.length === 0) return 0;
    for (const chatId of chats) {
      await this.deps.store.notifyOutbox(this.deps.channelName, chatId, text, {
        media,
        conversationId,
      });
    }
    this.deps.kick();
    return chats.length;
  }

  /**
   * Window-scoped news — a model unloaded, the backend restarted.
   *
   * The conversation-keyed sibling cannot carry these: unloading a model
   * affects the window, not one conversation, so addressing it to a single
   * conversation's chats would skip a paired chat bound to a different one and
   * equally affected.
   */
  async toWorkspace(text: string, ephemeral?: boolean): Promise<number> {
    const bindings = this.deps.store
      .bindingsForWorkspace(this.deps.workspaceId, this.deps.channelName)
      .filter((binding) => !this.muted.has(binding.chatId));
    // A workspace can hold several chats bound to different conversations; a
    // window-scoped notice is one fact and must not arrive twice in one chat.
    return this.send([...new Set(bindings.map((binding) => binding.chatId))], text, {
      ...(ephemeral ? { ephemeral: true } : {}),
    });
  }

  /**
   * A finished sidebar turn, echoed to the chats bound to its conversation.
   *
   * Declines when a remote progress message already owns the turn: that means
   * the prompt came from a chat, RemoteQueueDrain is reporting it there, and
   * echoing would deliver the same answer twice. Asking the component that
   * holds the progress message is exact, and saves threading an origin flag
   * through the whole turn path to answer the same question worse.
   */
  async mirrorTurn(
    conversationId: string,
    text: string,
    speedLine?: string | undefined,
    before?: Promise<void>,
  ): Promise<number> {
    if (this.deps.ownsProgress(conversationId)) {
      await before;
      return 0;
    }
    const chatIds = this.chatsOn(conversationId).filter((id) => !this.unmirrored.has(id));
    const chatId = chatIds[0];
    const { outbox, progress } = this.deps;
    const live =
      chatId === undefined ? undefined : progress?.claimMirroredReply(conversationId, chatId);
    let ids: ReadonlySet<string> | undefined;
    try {
      await before;
      const telegramReply =
        live && outbox
          ? outbox.prepareTelegramReply(text, speedLine, await live.targets)
          : undefined;
      if (!telegramReply || chatId === undefined) {
        const count = await this.send(chatIds, text, {
          ...(speedLine ? { speedLine } : {}),
          conversationId,
        });
        if (live && chatId !== undefined) await outbox?.flush(chatId);
        return count;
      }
      await this.deps.store.notifyOutbox(this.deps.channelName, chatId, text, {
        speedLine,
        telegramReply,
        conversationId,
      });
      ids = new Set(telegramReply.flatMap((part) => part.messageId ?? []));
      return (
        1 +
        (await this.send(chatIds.slice(1), text, {
          ...(speedLine ? { speedLine } : {}),
          conversationId,
        }))
      );
    } finally {
      if (live) await live.finish(ids);
      if (ids) this.deps.kick();
    }
  }

  /** Notify bound chats of failures when no live progress channel already reports them. */
  async failureNotice(conversationId: string, text: string): Promise<number> {
    if (this.deps.ownsProgress(conversationId)) return 0;
    return this.send(this.chatsOn(conversationId), text, { conversationId });
  }

  /** Select one chat for progress mirroring using the same mute rule as final answers. */
  mirrorTarget(conversationId: string): string | undefined {
    return this.chatsOn(conversationId).find((chatId) => !this.unmirrored.has(chatId));
  }

  /**
   * How many chats a notification for this conversation would reach.
   *
   * Deliberately the same `chatsOn` the sends use, muting included: a count
   * that ignored mutes would tell a turn someone was listening when the only
   * bound chat had silenced it.
   */
  countOn(conversationId: string): number {
    return this.chatsOn(conversationId).length;
  }

  private chatsOn(conversationId: string): string[] {
    return this.deps.store
      .bindingsForConversation(conversationId, this.deps.channelName)
      .filter((binding) => !this.muted.has(binding.chatId))
      .map((binding) => binding.chatId);
  }

  private async send(
    chatIds: string[],
    text: string,
    options?: { ephemeral?: boolean; speedLine?: string; conversationId?: string },
  ): Promise<number> {
    if (chatIds.length === 0) return 0;
    for (const chatId of chatIds) {
      await this.deps.store.notifyOutbox(this.deps.channelName, chatId, text, options);
    }
    this.deps.kick();
    return chatIds.length;
  }
}
