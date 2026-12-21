import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FOLLOW_NOTICE_DEBOUNCE_MS,
  RemoteBindingFollower,
} from '../../src/remote/RemoteBindingFollower';
import { RemoteRequestStore } from '../../src/remote/RemoteRequestStore';
import { ConversationSwitchRelay } from '../../src/sidebar/conversation/ConversationTabs';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

async function makeStore(): Promise<{ filePath: string; store: RemoteRequestStore }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-binding-follower-'));
  tempDirs.push(dir);
  const filePath = path.join(dir, 'state.json');
  const store = new RemoteRequestStore(filePath);
  await store.load();
  return { filePath, store };
}

describe('RemoteBindingFollower', () => {
  it('moves all workspace bindings for this channel and enqueues one tagged notice per chat', async () => {
    vi.useFakeTimers();
    const { filePath, store } = await makeStore();
    await store.setBinding({
      channel: 'telegram',
      chatId: 'chat-1',
      workspaceId: 'ws-a',
      conversationId: 'conv-old-111',
    });
    await store.setBinding({
      channel: 'telegram',
      chatId: 'chat-2',
      workspaceId: 'ws-a',
      conversationId: 'conv-old-222',
    });
    // Another workspace must stay untouched.
    await store.setBinding({
      channel: 'telegram',
      chatId: 'chat-other-ws',
      workspaceId: 'ws-b',
      conversationId: 'conv-b',
    });

    const kick = vi.fn();
    const abort = new AbortController();
    const titles: Record<string, string> = {
      'conv-target-999': 'A'.repeat(160),
    };
    const follower = new RemoteBindingFollower({
      store,
      channelName: 'telegram',
      workspaceId: 'ws-a',
      conversationTitle: (id) => titles[id],
      kick,
      signal: abort.signal,
    });

    await follower.follow('conv-target-999');
    expect(store.binding('telegram', 'chat-1')?.conversationId).toBe('conv-target-999');
    expect(store.binding('telegram', 'chat-2')?.conversationId).toBe('conv-target-999');
    expect(store.binding('telegram', 'chat-other-ws')?.conversationId).toBe('conv-b');
    expect(store.pendingOutbox('telegram')).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(FOLLOW_NOTICE_DEBOUNCE_MS);
    // kick() runs only after every notifyOutbox write has resolved, so waiting on it
    // waits for the whole flush (the outbox can show both items a few ticks earlier).
    await vi.waitFor(() => expect(kick).toHaveBeenCalledTimes(1), { timeout: 10_000 });

    const outbox = store.pendingOutbox('telegram');
    expect(outbox).toHaveLength(2);
    expect(outbox.map((item) => item.chatId).sort()).toEqual(['chat-1', 'chat-2']);
    for (const item of outbox) {
      expect(item.conversationId).toBe('conv-target-999');
      expect(item.text).toBe(`Forge: switched to ${'A'.repeat(48)}… (con…999).`);
    }
    expect(kick).toHaveBeenCalledTimes(1);

    // Persisted state reflects the new conversationId for both moved chats.
    const reloaded = new RemoteRequestStore(filePath);
    await reloaded.load();
    expect(reloaded.binding('telegram', 'chat-1')?.conversationId).toBe('conv-target-999');
    expect(reloaded.binding('telegram', 'chat-2')?.conversationId).toBe('conv-target-999');
    expect(reloaded.binding('telegram', 'chat-other-ws')?.conversationId).toBe('conv-b');

    follower.dispose();
  });

  it('is a no-op when unchanged, when no binding exists, or when every binding already matches', async () => {
    vi.useFakeTimers();
    const { store } = await makeStore();
    const kick = vi.fn();
    const follower = new RemoteBindingFollower({
      store,
      channelName: 'telegram',
      workspaceId: 'ws-a',
      conversationTitle: () => 'Main',
      kick,
      signal: new AbortController().signal,
    });

    // No bindings at all.
    await follower.follow('conv-1');
    await vi.advanceTimersByTimeAsync(FOLLOW_NOTICE_DEBOUNCE_MS);
    expect(store.pendingOutbox('telegram')).toHaveLength(0);
    expect(kick).not.toHaveBeenCalled();

    // Same id again.
    await store.setBinding({
      channel: 'telegram',
      chatId: 'chat-1',
      workspaceId: 'ws-a',
      conversationId: 'conv-1',
    });
    await follower.follow('conv-1');
    await vi.advanceTimersByTimeAsync(FOLLOW_NOTICE_DEBOUNCE_MS);
    expect(store.pendingOutbox('telegram')).toHaveLength(0);

    // Different id, but already matches every binding.
    await store.setBinding({
      channel: 'telegram',
      chatId: 'chat-1',
      workspaceId: 'ws-a',
      conversationId: 'conv-2',
    });
    await follower.follow('conv-2');
    await vi.advanceTimersByTimeAsync(FOLLOW_NOTICE_DEBOUNCE_MS);
    expect(store.pendingOutbox('telegram')).toHaveLength(0);
    expect(kick).not.toHaveBeenCalled();

    follower.dispose();
  });

  it('debounces rapid switches within 1 second to one notice for the settled conversation', async () => {
    vi.useFakeTimers();
    const { store } = await makeStore();
    await store.setBinding({
      channel: 'telegram',
      chatId: 'chat-1',
      workspaceId: 'ws-a',
      conversationId: 'conv-start',
    });
    const kick = vi.fn();
    const titles: Record<string, string> = {
      'conv-mid': 'Middle Chat',
      'conv-end': 'Final Chat',
    };
    const follower = new RemoteBindingFollower({
      store,
      channelName: 'telegram',
      workspaceId: 'ws-a',
      conversationTitle: (id) => titles[id],
      kick,
      signal: new AbortController().signal,
    });

    await follower.follow('conv-mid');
    await vi.advanceTimersByTimeAsync(500);
    expect(store.pendingOutbox('telegram')).toHaveLength(0);

    await follower.follow('conv-end');
    await vi.advanceTimersByTimeAsync(FOLLOW_NOTICE_DEBOUNCE_MS - 1);
    expect(store.pendingOutbox('telegram')).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(kick).toHaveBeenCalledTimes(1), { timeout: 10_000 });

    const outbox = store.pendingOutbox('telegram');
    expect(outbox).toHaveLength(1);
    const [notice] = outbox;
    expect(notice?.conversationId).toBe('conv-end');
    expect(notice?.text).toBe('Forge: switched to Final Chat (con…end).');
    expect(kick).toHaveBeenCalledTimes(1);

    follower.dispose();
  });

  it('supports subscribe, emit, and dispose on ConversationSwitchRelay', () => {
    const relay = new ConversationSwitchRelay();
    const received: string[] = [];
    const sub = relay.subscribe((id) => received.push(id));
    relay.emit('c1');
    relay.emit('c2');
    sub.dispose();
    relay.emit('c3');
    expect(received).toEqual(['c1', 'c2']);
  });
});
