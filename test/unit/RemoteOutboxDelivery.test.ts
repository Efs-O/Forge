import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeRemoteChannel } from '../support/FakeRemoteChannel';
import { RemoteOutboxDelivery } from '../../src/remote/RemoteOutboxDelivery';
import { RemoteRequestStore } from '../../src/remote/RemoteRequestStore';
import { TelegramApiError } from '../../src/remote/telegramSendQueue';

const tempDirs: string[] = [];
/** Every outbox this file started, so a timed-out wait cannot leak one. */
const activeOutboxes: RemoteOutboxDelivery[] = [];

afterEach(async () => {
  // A `vi.waitFor` that times out leaves the delivery loop alive: it keeps
  // rewriting `state.json` while the removal below runs, and the temp guard
  // reports a leak. `stop()` is idempotent, so the explicit calls in the tests
  // are harmless here. Measured 2026-12-01: windows-latest run 46597007143.
  for (const outbox of activeOutboxes.splice(0)) {
    await outbox.stop();
  }
  for (const directory of tempDirs.splice(0)) {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

async function store(): Promise<RemoteRequestStore> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-outbox-delivery-'));
  tempDirs.push(directory);
  const result = new RemoteRequestStore(path.join(directory, 'state.json'));
  await result.load();
  return result;
}

async function addMessages(
  state: RemoteRequestStore,
  count: number,
  options: { ephemeralAt?: number } = {},
): Promise<void> {
  for (let index = 1; index <= count; index += 1) {
    await state.notifyOutbox('fake', 'chat-1', `message ${String(index)}\nsecond line`, {
      ephemeral: index === options.ephemeralAt,
    });
  }
}

function delivery(
  channel: FakeRemoteChannel,
  state: RemoteRequestStore,
  maxBacklog = 5,
  onError = vi.fn(),
  workspaceRoot?: string,
): RemoteOutboxDelivery {
  const outbox = new RemoteOutboxDelivery({
    channel,
    store: state,
    maxMessageChars: 2_000,
    signal: new AbortController().signal,
    retryDelayMs: 10_000,
    onError,
    canDeliver: async () => true,
    maxBacklog,
    workspaceRoot,
  });
  activeOutboxes.push(outbox);
  return outbox;
}

class MediaChannel extends FakeRemoteChannel {
  readonly sentMedia: Array<{ kind: string; chatId: string; filePath: string; caption: string }> =
    [];

  async sendVideo(chatId: string, filePath: string, caption: string): Promise<void> {
    this.sentMedia.push({ kind: 'video', chatId, filePath, caption });
  }

  async sendAudio(chatId: string, filePath: string, caption: string): Promise<void> {
    this.sentMedia.push({ kind: 'audio', chatId, filePath, caption });
  }

  async sendDocument(chatId: string, filePath: string, caption: string): Promise<void> {
    this.sentMedia.push({ kind: 'document', chatId, filePath, caption });
  }
}

describe('RemoteOutboxDelivery unlock backlog cap', () => {
  it('summarizes 13 held messages, then delivers the newest five in order', async () => {
    const state = await store();
    const channel = new FakeRemoteChannel();
    await addMessages(state, 18);
    const outbox = delivery(channel, state);

    outbox.start();
    await vi.waitFor(() => expect(channel.sent).toHaveLength(6), { timeout: 10_000 });
    await outbox.stop();

    expect(channel.sent[0]?.text).toContain('Forge: 13 earlier messages were held back');
    for (let index = 1; index <= 13; index += 1) {
      expect(channel.sent[0]?.text).toContain(`message ${String(index)}`);
    }
    expect(channel.sent.slice(1).map((message) => message.text)).toEqual([
      'message 14\nsecond line',
      'message 15\nsecond line',
      'message 16\nsecond line',
      'message 17\nsecond line',
      'message 18\nsecond line',
    ]);
    const records = state.contactRead((snapshot) => snapshot.outbox);
    expect(records.slice(0, 13).every((item) => item.state === 'coalesced')).toBe(true);
    expect(records.slice(13).every((item) => item.state === 'delivered')).toBe(true);
  });

  it('keeps older media outbox items deliverable when text backlog is coalesced', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-outbox-media-'));
    tempDirs.push(directory);
    const workspace = path.join(directory, 'workspace');
    await fs.mkdir(path.join(workspace, 'media'), { recursive: true });
    const clip = path.join(workspace, 'media', 'clip.mp4');
    await fs.writeFile(clip, 'clip');
    const state = new RemoteRequestStore(path.join(directory, 'state.json'));
    await state.load();
    const channel = new MediaChannel();
    await state.notifyOutbox('fake', 'chat-1', 'older text');
    await state.notifyOutbox('fake', 'chat-1', 'video finished', {
      media: { kind: 'video', workspacePath: 'media/clip.mp4' },
    });
    await state.notifyOutbox('fake', 'chat-1', 'newer text');
    const outbox = delivery(channel, state, 1, vi.fn(), workspace);

    outbox.start();
    await vi.waitFor(() => expect(channel.sentMedia).toHaveLength(1), { timeout: 10_000 });
    await outbox.stop();

    expect(channel.sentMedia[0]?.kind).toBe('video');
    expect(await fs.realpath(channel.sentMedia[0]!.filePath)).toBe(await fs.realpath(clip));
    const records = state.contactRead((snapshot) => snapshot.outbox);
    expect(records[1]?.state).toBe('delivered');
    expect(records[0]?.state).toBe('coalesced');
  });

  it('sends the Telegram preview and names the original path for an oversized render', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-outbox-preview-'));
    tempDirs.push(directory);
    const workspace = path.join(directory, 'workspace');
    const mediaDir = path.join(workspace, 'media');
    await fs.mkdir(mediaDir, { recursive: true });
    const original = path.join(mediaDir, 'large.mp4');
    const handle = await fs.open(original, 'w');
    await handle.truncate(50 * 1024 * 1024 + 1);
    await handle.close();
    const preview = path.join(mediaDir, 'large.telegram-preview.mp4');
    await fs.writeFile(preview, 'preview');
    const state = new RemoteRequestStore(path.join(directory, 'state.json'));
    await state.load();
    const channel = new MediaChannel();
    await state.notifyOutbox('fake', 'chat-1', 'Video render completed.', {
      media: {
        kind: 'video',
        workspacePath: 'media/large.mp4',
        previewPath: 'media/large.telegram-preview.mp4',
      },
    });
    const outbox = delivery(channel, state, 5, vi.fn(), workspace);
    // The preview is gone the moment the send lands, so its real path is taken
    // before the delivery starts.
    const previewReal = await fs.realpath(preview);

    outbox.start();
    await vi.waitFor(() => expect(channel.sentMedia).toHaveLength(1), { timeout: 10_000 });
    await outbox.stop();

    expect(channel.sentMedia[0]!.filePath).toBe(previewReal);
    expect(channel.sentMedia[0]?.caption).toContain('media/large.mp4');
    // Nothing archives a preview: once the message landed, only the original the
    // caption names is left behind.
    await expect(fs.stat(preview)).rejects.toThrow();
  });

  it('deletes only a preview: a previewPath naming the original is left alone', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-outbox-preview-name-'));
    tempDirs.push(directory);
    const workspace = path.join(directory, 'workspace');
    const mediaDir = path.join(workspace, 'media');
    await fs.mkdir(mediaDir, { recursive: true });
    const original = path.join(mediaDir, 'large.mp4');
    await fs.writeFile(original, 'small enough to send whole');
    const state = new RemoteRequestStore(path.join(directory, 'state.json'));
    await state.load();
    const channel = new MediaChannel();
    await state.notifyOutbox('fake', 'chat-1', 'Video render completed.', {
      media: {
        kind: 'video',
        workspacePath: 'media/large.mp4',
        previewPath: 'media/large.mp4',
      },
    });
    const outbox = delivery(channel, state, 5, vi.fn(), workspace);

    outbox.start();
    await vi.waitFor(() => expect(channel.sentMedia).toHaveLength(1), { timeout: 10_000 });
    await outbox.stop();

    expect(await fs.realpath(channel.sentMedia[0]!.filePath)).toBe(await fs.realpath(original));
    expect(await fs.readFile(original, 'utf8')).toBe('small enough to send whole');
  });

  it('omits ephemeral lines from the summary and preserves an uncapped backlog', async () => {
    const state = await store();
    const channel = new FakeRemoteChannel();
    await addMessages(state, 7, { ephemeralAt: 2 });
    const outbox = delivery(channel, state);

    outbox.start();
    await vi.waitFor(() => expect(channel.sent).toHaveLength(6), { timeout: 10_000 });
    await outbox.stop();

    expect(channel.sent[0]?.text).toContain('message 1');
    expect(channel.sent[0]?.text).not.toContain('message 2');
    expect(channel.sent[0]?.text).not.toContain('second line');
    expect(channel.sent.slice(1).map((message) => message.text)).toEqual([
      'message 3\nsecond line',
      'message 4\nsecond line',
      'message 5\nsecond line',
      'message 6\nsecond line',
      'message 7\nsecond line',
    ]);

    const uncappedState = await store();
    const uncappedChannel = new FakeRemoteChannel();
    await addMessages(uncappedState, 5);
    const uncapped = delivery(uncappedChannel, uncappedState);
    uncapped.start();
    await vi.waitFor(() => expect(uncappedChannel.sent).toHaveLength(5), { timeout: 10_000 });
    await uncapped.stop();
    expect(uncappedChannel.sent.map((message) => message.text)).toEqual(
      Array.from({ length: 5 }, (_, index) => `message ${String(index + 1)}\nsecond line`),
    );
  });

  it('restores all coalesced records when sending the summary fails', async () => {
    const state = await store();
    const channel = new FakeRemoteChannel();
    const onError = vi.fn();
    channel.sendError = 'summary failed';
    await addMessages(state, 18);
    const outbox = delivery(channel, state, 5, onError);

    outbox.start();
    await vi.waitFor(() => expect(onError).toHaveBeenCalled(), { timeout: 10_000 });
    await outbox.stop();

    expect(
      state.contactRead((snapshot) => snapshot.outbox).every((item) => item.state === 'pending'),
    ).toBe(true);
  });
});

describe('RemoteOutboxDelivery conversation binding guard', () => {
  it('delivers matching and unscoped items while abandoning mismatched and missing bindings', async () => {
    const state = await store();
    const channel = new FakeRemoteChannel();
    const speak = vi.fn<(chatId: string, text: string) => Promise<boolean>>(async () => true);
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat-1',
      workspaceId: 'ws',
      conversationId: 'conv-new',
    });
    await state.notifyOutbox('fake', 'chat-1', 'stale answer', { conversationId: 'conv-old' });
    await state.notifyOutbox('fake', 'chat-1', 'fresh answer', { conversationId: 'conv-new' });
    await state.notifyOutbox('fake', 'chat-1', 'unscoped notice');
    await state.notifyOutbox('fake', 'chat-missing', 'orphan answer', {
      conversationId: 'conv-old',
    });

    const outbox = new RemoteOutboxDelivery({
      channel,
      store: state,
      maxMessageChars: 2_000,
      signal: new AbortController().signal,
      retryDelayMs: 10_000,
      canDeliver: async () => true,
      speak,
    });
    activeOutboxes.push(outbox);
    outbox.start();
    await vi.waitFor(() => expect(state.pendingOutbox('fake')).toHaveLength(0), {
      timeout: 10_000,
    });
    await outbox.stop();

    expect(channel.sent.map((item) => item.text)).toEqual(['fresh answer', 'unscoped notice']);
    const states = state.contactRead((snapshot) =>
      snapshot.outbox.map((item) => ({ text: item.text, state: item.state })),
    );
    expect(states).toEqual([
      { text: 'stale answer', state: 'abandoned' },
      { text: 'fresh answer', state: 'delivered' },
      { text: 'unscoped notice', state: 'delivered' },
      { text: 'orphan answer', state: 'abandoned' },
    ]);
    expect(speak.mock.calls.map((call) => call[1])).toEqual(['fresh answer', 'unscoped notice']);
  });

  it('abandons stale items before coalescing a backlog over maxBacklog', async () => {
    const state = await store();
    const channel = new FakeRemoteChannel();
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat-1',
      workspaceId: 'ws',
      conversationId: 'conv-new',
    });
    for (let i = 1; i <= 5; i += 1) {
      await state.notifyOutbox('fake', 'chat-1', `stale ${String(i)}`, {
        conversationId: 'conv-old',
      });
    }
    for (let i = 1; i <= 4; i += 1) {
      await state.notifyOutbox('fake', 'chat-1', `fresh ${String(i)}`, {
        conversationId: 'conv-new',
      });
    }

    const outbox = delivery(channel, state, 2);
    outbox.start();
    await vi.waitFor(() => expect(channel.sent).toHaveLength(3), { timeout: 10_000 });
    await outbox.stop();

    expect(channel.sent[0]?.text).toContain('Forge: 2 earlier messages were held back');
    expect(channel.sent[0]?.text).toContain('fresh 1');
    expect(channel.sent[0]?.text).toContain('fresh 2');
    expect(channel.sent[0]?.text).not.toContain('stale');
    expect(channel.sent.slice(1).map((item) => item.text)).toEqual(['fresh 3', 'fresh 4']);
    const records = state.contactRead((snapshot) => snapshot.outbox);
    expect(records.slice(0, 5).every((item) => item.state === 'abandoned')).toBe(true);
    expect(records.slice(5, 7).every((item) => item.state === 'coalesced')).toBe(true);
    expect(records.slice(7).every((item) => item.state === 'delivered')).toBe(true);
  });

  it('abandons a telegramReply item without editing, sending, or speaking when unbound', async () => {
    const state = await store();
    const editMessage = vi.fn(async () => undefined);
    const sendProgress = vi.fn(async () => 'msg-new');
    const speak = vi.fn<(chatId: string, text: string) => Promise<boolean>>(async () => true);
    const channel = new FakeRemoteChannel();
    channel.editMessage = editMessage;
    channel.sendProgress = sendProgress;
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat-1',
      workspaceId: 'ws',
      conversationId: 'conv-new',
    });
    await state.notifyOutbox('fake', 'chat-1', 'old reply', {
      conversationId: 'conv-old',
      telegramReply: [{ text: 'part 1', messageId: 'msg-1' }, { text: 'part 2' }],
    });

    const outbox = new RemoteOutboxDelivery({
      channel,
      store: state,
      maxMessageChars: 2_000,
      signal: new AbortController().signal,
      retryDelayMs: 10_000,
      canDeliver: async () => true,
      speak,
    });
    activeOutboxes.push(outbox);
    outbox.start();
    await vi.waitFor(() => expect(state.pendingOutbox('fake')).toHaveLength(0), {
      timeout: 10_000,
    });
    await outbox.stop();

    expect(editMessage).not.toHaveBeenCalled();
    expect(sendProgress).not.toHaveBeenCalled();
    expect(speak).not.toHaveBeenCalled();
    expect(state.contactRead((snapshot) => snapshot.outbox[0]?.state)).toBe('abandoned');
  });

  it('abandons remaining telegramReply parts if the binding changes mid-send', async () => {
    const state = await store();
    const editMessage = vi.fn(async () => {
      await state.setBinding({
        channel: 'fake',
        chatId: 'chat-1',
        workspaceId: 'ws',
        conversationId: 'conv-new',
      });
    });
    const sendProgress = vi.fn(async () => 'msg-2');
    const speak = vi.fn<(chatId: string, text: string) => Promise<boolean>>(async () => true);
    const channel = new FakeRemoteChannel();
    channel.editMessage = editMessage;
    channel.sendProgress = sendProgress;
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat-1',
      workspaceId: 'ws',
      conversationId: 'conv-old',
    });
    await state.notifyOutbox('fake', 'chat-1', 'multi-part reply', {
      conversationId: 'conv-old',
      telegramReply: [{ text: 'part 1', messageId: 'msg-1' }, { text: 'part 2' }],
    });

    const outbox = new RemoteOutboxDelivery({
      channel,
      store: state,
      maxMessageChars: 2_000,
      signal: new AbortController().signal,
      retryDelayMs: 10_000,
      canDeliver: async () => true,
      speak,
    });
    activeOutboxes.push(outbox);
    outbox.start();
    await vi.waitFor(() => expect(state.pendingOutbox('fake')).toHaveLength(0), {
      timeout: 10_000,
    });
    await outbox.stop();

    expect(editMessage).toHaveBeenCalledTimes(1);
    expect(sendProgress).not.toHaveBeenCalled();
    expect(speak).not.toHaveBeenCalled();
    expect(state.contactRead((snapshot) => snapshot.outbox.map((item) => item.state))).toEqual([
      'abandoned',
    ]);
  });
});

/** Holds the first `send` until the test releases it, so a pass is provably in flight. */
class GatedFirstSendChannel extends FakeRemoteChannel {
  sendCalls = 0;
  private openGate: () => void = () => undefined;
  private readonly gate = new Promise<void>((resolve) => {
    this.openGate = resolve;
  });

  release(): void {
    this.openGate();
  }

  async send(
    chatId: string,
    text: string,
    options?: Parameters<FakeRemoteChannel['send']>[2],
  ): Promise<string[]> {
    this.sendCalls += 1;
    if (this.sendCalls === 1) await this.gate;
    return super.send(chatId, text, options);
  }
}

describe('RemoteOutboxDelivery kick during a pass', () => {
  it('runs one more pass for a kick that arrives mid-pass, without waiting for the retry timer', async () => {
    const state = await store();
    await addMessages(state, 1);
    const channel = new GatedFirstSendChannel();
    // retryDelayMs is 10 s in `delivery`, so a lost kick leaves message 2
    // waiting past the 3 s deadline below; the extra pass delivers it at once.
    const outbox = delivery(channel, state);

    outbox.start();
    await vi.waitFor(() => expect(channel.sendCalls).toBe(1), { timeout: 3_000 });
    await state.notifyOutbox('fake', 'chat-1', 'message 2\nsecond line');
    outbox.kick();
    channel.release();

    await vi.waitFor(() => expect(channel.sent).toHaveLength(2), { timeout: 3_000 });
    await outbox.stop();
    expect(channel.sent.map((message) => message.text)).toEqual([
      'message 1\nsecond line',
      'message 2\nsecond line',
    ]);
  });
});

describe('RemoteOutboxDelivery per-chat isolation', () => {
  it("does not let one chat's failing item delay another chat's items", async () => {
    const state = await store();
    const channel = new FakeRemoteChannel();
    const onError = vi.fn();
    await state.notifyOutbox('fake', 'chat-a', 'a first\nsecond line');
    await state.notifyOutbox('fake', 'chat-a', 'a second\nsecond line');
    await state.notifyOutbox('fake', 'chat-b', 'b first\nsecond line');
    // chat-a's first send fails with a transient 5xx; every other send lands.
    const send = channel.send.bind(channel);
    let failA = true;
    channel.send = async (chatId, text, options) => {
      if (chatId === 'chat-a' && failA) {
        failA = false;
        throw new TelegramApiError(500, 'Bad Gateway');
      }
      return send(chatId, text, options);
    };
    const outbox = delivery(channel, state, 5, onError);

    outbox.start();
    await vi.waitFor(
      () => expect(channel.sent.map((message) => message.chatId)).toContain('chat-b'),
      { timeout: 10_000 },
    );
    await outbox.stop();

    // chat-b landed in the same pass; chat-a's failed item went back to
    // pending and its later item waited behind it, in order.
    expect(channel.sent.map((message) => message.chatId)).toEqual(['chat-b']);
    const records = state.contactRead((snapshot) =>
      snapshot.outbox.map((item) => ({ chatId: item.chatId, state: item.state })),
    );
    expect(records).toEqual([
      { chatId: 'chat-a', state: 'pending' },
      { chatId: 'chat-a', state: 'pending' },
      { chatId: 'chat-b', state: 'delivered' },
    ]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('abandons a permanent refusal on the first attempt, reports it, and tries the next item', async () => {
    const state = await store();
    const channel = new FakeRemoteChannel();
    const onError = vi.fn();
    await state.notifyOutbox('fake', 'chat-1', 'item one\nsecond line');
    await state.notifyOutbox('fake', 'chat-1', 'item two\nsecond line');
    await state.notifyOutbox('fake', 'chat-b', 'b item\nsecond line');
    let sendCalls = 0;
    let refuse = true;
    const send = channel.send.bind(channel);
    channel.send = async (chatId, text, options) => {
      sendCalls += 1;
      if (refuse) {
        refuse = false;
        throw new TelegramApiError(403, 'Forbidden: bot was blocked by the user');
      }
      return send(chatId, text, options);
    };
    const outbox = delivery(channel, state, 5, onError);

    outbox.start();
    await vi.waitFor(() => expect(channel.sent).toHaveLength(2), { timeout: 10_000 });
    await outbox.stop();

    // The 403 item was refused once and never retried; the chat's next item
    // went in the same pass.
    expect(sendCalls).toBe(3);
    expect(channel.sent.map((message) => message.text)).toEqual([
      'item two\nsecond line',
      'b item\nsecond line',
    ]);
    const records = state.contactRead((snapshot) =>
      snapshot.outbox.map((item) => ({ text: item.text, state: item.state })),
    );
    expect(records).toEqual([
      { text: 'item one\nsecond line', state: 'abandoned' },
      { text: 'item two\nsecond line', state: 'delivered' },
      { text: 'b item\nsecond line', state: 'delivered' },
    ]);
    // The abandonment names the chat, the item kind and Telegram's reason.
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toContain('chat-1');
    expect(onError.mock.calls[0]?.[0]).toContain('text');
    expect(onError.mock.calls[0]?.[0]).toContain('bot was blocked by the user');
  });

  it('keeps retrying a 429 instead of abandoning it', async () => {
    const state = await store();
    const channel = new FakeRemoteChannel();
    const onError = vi.fn();
    await state.notifyOutbox('fake', 'chat-1', 'rate limited');
    channel.send = async (): Promise<string[]> => {
      throw new TelegramApiError(429, 'Too Many Requests: retry after 3');
    };
    const outbox = delivery(channel, state, 5, onError);

    outbox.start();
    await vi.waitFor(() => expect(state.pendingOutbox('fake')[0]?.attempts).toBe(1), {
      timeout: 10_000,
    });
    await outbox.stop();

    expect(state.contactRead((snapshot) => snapshot.outbox[0]?.state)).toBe('pending');
    expect(onError).not.toHaveBeenCalled();
  });

  it('does not abandon a 400 "message is not modified"', async () => {
    const state = await store();
    const channel = new FakeRemoteChannel();
    const onError = vi.fn();
    await state.notifyOutbox('fake', 'chat-1', 'already on screen');
    channel.send = async (): Promise<string[]> => {
      throw new TelegramApiError(400, 'Bad Request: message is not modified');
    };
    const outbox = delivery(channel, state, 5, onError);

    outbox.start();
    await vi.waitFor(() => expect(state.pendingOutbox('fake')[0]?.attempts).toBe(1), {
      timeout: 10_000,
    });
    await outbox.stop();

    // Retryable like any other non-permanent refusal: still pending, and no
    // abandonment was reported.
    expect(state.contactRead((snapshot) => snapshot.outbox[0]?.state)).toBe('pending');
    expect(onError).not.toHaveBeenCalled();
  });

  /**
   * Every permanent refusal is terminal on the first attempt: abandoned once,
   * reported once, with the chat and Telegram's reason. Only a 400 whose
   * description is "message is not modified" stays retryable.
   */
  const permanentRefusals: Array<[number, string]> = [
    [400, 'Bad Request: chat not found'],
    [403, 'Forbidden: bot was blocked by the user'],
    [404, 'Not Found: file to copy'],
    [413, 'Payload Too Large: entity too large'],
  ];
  it.each(permanentRefusals)(
    'abandons a %i permanent refusal on the first attempt and reports it',
    async (status, description) => {
      const state = await store();
      const channel = new FakeRemoteChannel();
      const onError = vi.fn();
      await state.notifyOutbox('fake', 'chat-1', 'one item');
      let sendCalls = 0;
      channel.send = async (): Promise<string[]> => {
        sendCalls += 1;
        throw new TelegramApiError(status, description);
      };
      const outbox = delivery(channel, state, 5, onError);

      outbox.start();
      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      await outbox.stop();

      // Attempted once: an abandoned item is never retried.
      expect(sendCalls).toBe(1);
      expect(state.contactRead((snapshot) => snapshot.outbox[0]?.state)).toBe('abandoned');
      expect(onError.mock.calls[0]?.[0]).toContain('chat-1');
      expect(onError.mock.calls[0]?.[0]).toContain(description);
    },
  );

  it('stops only its own chat when a backlog summary fails', async () => {
    const state = await store();
    const channel = new FakeRemoteChannel();
    const onError = vi.fn();
    for (let index = 1; index <= 7; index += 1) {
      await state.notifyOutbox('fake', 'chat-a', `a ${String(index)}\nsecond line`);
    }
    await state.notifyOutbox('fake', 'chat-b', 'b item\nsecond line');
    const send = channel.send.bind(channel);
    channel.send = async (chatId, text, options) => {
      if (chatId === 'chat-a') throw new Error('summary failed');
      return send(chatId, text, options);
    };
    const outbox = delivery(channel, state, 5, onError);

    outbox.start();
    await vi.waitFor(
      () => expect(channel.sent.map((message) => message.chatId)).toContain('chat-b'),
      { timeout: 10_000 },
    );
    await outbox.stop();

    // chat-a's coalesced records were rolled back to pending, and only that
    // chat was delayed; chat-b landed in the same pass.
    const records = state.contactRead((snapshot) =>
      snapshot.outbox.map((item) => ({ chatId: item.chatId, state: item.state })),
    );
    expect(
      records
        .filter((record) => record.chatId === 'chat-a')
        .every((record) => record.state === 'pending'),
    ).toBe(true);
    expect(records.find((record) => record.chatId === 'chat-b')?.state).toBe('delivered');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toContain('chat-a');
  });
});
