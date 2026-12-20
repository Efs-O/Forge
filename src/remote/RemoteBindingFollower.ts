import type { RemoteChannelName } from './types';
import type { RemoteRequestStore } from './RemoteRequestStore';
import { shortId, trimConversationTitle } from './RemoteReplyIdentity';
import { logDetachedRejection } from '../util/detachedPromise';

export const FOLLOW_NOTICE_DEBOUNCE_MS = 1_000;

interface RemoteBindingFollowerOptions {
  store: RemoteRequestStore;
  channelName: RemoteChannelName;
  workspaceId: string;
  conversationTitle: (conversationId: string) => string | undefined;
  kick: () => void;
  signal: AbortSignal;
  debounceMs?: number | undefined;
  onError?: ((message: string) => void) | undefined;
}

/**
 * Re-points this channel's workspace bindings to the sidebar's active
 * conversation and sends one debounced notice per moved chat.
 */
export class RemoteBindingFollower {
  private lastId: string | undefined;
  private pendingConversationId: string | undefined;
  private readonly pendingChats = new Set<string>();
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly debounceMs: number;
  private disposed = false;

  constructor(private readonly options: RemoteBindingFollowerOptions) {
    this.debounceMs = options.debounceMs ?? FOLLOW_NOTICE_DEBOUNCE_MS;
    options.signal.addEventListener('abort', this.onAbort, { once: true });
  }

  private readonly onAbort = (): void => {
    this.dispose();
  };

  async follow(conversationId: string): Promise<void> {
    if (this.disposed || this.options.signal.aborted) return;
    if (conversationId === this.lastId) return;
    this.lastId = conversationId;
    const bindings = this.options.store.bindingsForWorkspace(
      this.options.workspaceId,
      this.options.channelName,
    );
    if (bindings.length === 0) return;
    const moved = bindings.filter((binding) => binding.conversationId !== conversationId);
    if (moved.length === 0) return;
    for (const binding of moved) {
      await this.options.store.setBinding({
        channel: binding.channel,
        chatId: binding.chatId,
        workspaceId: binding.workspaceId,
        conversationId,
      });
      this.pendingChats.add(binding.chatId);
    }
    this.pendingConversationId = conversationId;
    this.scheduleNotice();
  }

  dispose(): void {
    this.disposed = true;
    this.options.signal.removeEventListener('abort', this.onAbort);
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = undefined;
    this.pendingChats.clear();
    this.pendingConversationId = undefined;
  }

  private scheduleNotice(): void {
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = undefined;
      logDetachedRejection(this.flushNotices(), 'remote: send active-chat switch notice');
    }, this.debounceMs);
  }

  private async flushNotices(): Promise<void> {
    if (this.disposed || this.options.signal.aborted) return;
    const conversationId = this.pendingConversationId;
    const chatIds = [...this.pendingChats];
    this.pendingConversationId = undefined;
    this.pendingChats.clear();
    if (!conversationId || chatIds.length === 0) return;
    const rawTitle = this.options.conversationTitle(conversationId) ?? conversationId;
    const text = `Forge: switched to ${trimConversationTitle(rawTitle)} (${shortId(conversationId)}).`;
    let enqueued = false;
    try {
      for (const chatId of chatIds) {
        if (
          this.options.store.binding(this.options.channelName, chatId)?.conversationId !==
          conversationId
        ) {
          continue;
        }
        await this.options.store.notifyOutbox(this.options.channelName, chatId, text, {
          conversationId,
        });
        enqueued = true;
      }
      if (enqueued) this.options.kick();
    } catch (err) {
      this.options.onError?.(
        `Forge remote active-chat notice failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
