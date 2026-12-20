import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { callIndex, traceChatCalls } from '../support/chatCalls';
import { FakeRemoteChannel } from '../support/FakeRemoteChannel';
import { RemoteAgentProgress, CLOCK_INTERVAL_MS } from '../../src/remote/RemoteAgentProgress';
import { drainRemoteQueue, type RemoteQueueDrainDeps } from '../../src/remote/RemoteQueueDrain';
import { RemoteOutboxDelivery } from '../../src/remote/RemoteOutboxDelivery';
import { RemoteRequestStore } from '../../src/remote/RemoteRequestStore';
import { QUEUED_ACK_DELETE_SECONDS } from '../../src/remote/TelegramAcknowledgement';
import type { RemoteRequestRecord } from '../../src/remote/types';
import { CONVERSATION_GONE_ERROR } from '../../src/chat/chatErrors';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';

/**
 * The queue-drain seam on the turn's status bubble.
 *
 * The drain opens the turn's first bubble, streams the turn into it, and closes
 * it. Two invariants are under test here and they are not the same one:
 *
 * The outbox finalizes streamed Telegram bubbles in place. A turn with only a
 * working line still sends the answer before removing that line.
 *
 * The outbox here is the real delivery loop, not a stub: the order is only
 * meaningful if the delivery really happens inside the drain's `finally`, and
 * `flush` is what makes it awaitable. Every chat call is recorded in the order
 * it happened, so a "before/after" claim is checkable rather than inferred.
 */

const tempDirs: string[] = [];

afterEach(async () => {
  for (const directory of tempDirs.splice(0))
    await fs.rm(directory, { recursive: true, force: true });
});

async function store(): Promise<RemoteRequestStore> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-draintest-'));
  tempDirs.push(directory);
  const result = new RemoteRequestStore(path.join(directory, 'state.json'));
  await result.load();
  return result;
}

function request(overrides: Partial<RemoteRequestRecord> = {}): RemoteRequestRecord {
  return {
    id: 'r1',
    dedupKey: 'dedup-1',
    channel: 'telegram',
    chatId: 'chat-1',
    providerMessageId: 'message-1',
    conversationId: 'c1',
    text: 'hello',
    receivedAt: 1,
    state: 'queued',
    updatedAt: 1,
    ...overrides,
  };
}

interface DrainRig {
  state: RemoteRequestStore;
  channel: FakeRemoteChannel;
  calls: string[];
  armAfter: ReturnType<typeof vi.fn>;
  progress: RemoteAgentProgress;
  outbox: RemoteOutboxDelivery;
}

async function drainWith(
  outcome:
    | { kind: 'completed'; finalText: string }
    | { kind: 'cancelled' | 'interrupted'; finalText?: string; stopReason?: string }
    | { kind: 'failed'; error: string },
  canDeliver: () => Promise<boolean> = async () => true,
  duringTurn?: (progress: RemoteAgentProgress) => Promise<void>,
  sessionTarget?: 'claude' | 'codex' | 'copilot',
  captureAsk?: (request: { agent: string; message: string; origin?: unknown }) => void,
): Promise<DrainRig> {
  const state = await store();
  await state.setBinding({
    channel: 'telegram',
    chatId: 'chat-1',
    workspaceId: 'ws',
    conversationId: 'c1',
    announcedConversationId: 'c1',
  });
  await state.enqueue(request(sessionTarget ? { sessionTarget } : {}));

  const channel = new FakeRemoteChannel('telegram');
  const calls = traceChatCalls(channel);
  const armAfter = vi.fn();
  const signal = new AbortController().signal;
  // A 0 ms edit interval: a test that wants the streamed words on screen has to
  // let the throttle fire inside the turn, and one that has no events is
  // unaffected by it.
  const progress = new RemoteAgentProgress({
    channel,
    signal,
    canDeliver: () => true,
    maxMessageChars: 3_900,
    editIntervalMs: 0,
    armAfter,
    clockIntervalMs: CLOCK_INTERVAL_MS,
  });
  const host = {
    getAgentLink: vi.fn(() => undefined),
    askAgent: vi.fn(
      async (
        _conversationId: string,
        ask: { agent: string; message: string; origin?: unknown },
      ) => {
        captureAsk?.(ask);
        return {
          agent: sessionTarget ?? 'claude',
          status: 'completed' as const,
          finalText: 'Linked agent answer.',
          sessionTitle: 'Claude session',
          subject: 'hello',
          live: true,
        };
      },
    ),
    send: vi.fn(async () => {
      await duringTurn?.(progress);
      return outcome;
    }),
    cancel: vi.fn(),
    status: () => ({
      activeConversationId: 'c1',
      conversations: [{ id: 'c1', title: 'Remote', activeModel: 'local', archived: false }],
      requestChains: [],
      streamingConversationIds: [],
    }),
  } as unknown as ForgeHostFacade;

  const outbox = new RemoteOutboxDelivery({
    channel,
    store: state,
    maxMessageChars: 12_000,
    signal,
    retryDelayMs: 1_000,
    canDeliver: () => canDeliver(),
  });
  const deps = {
    signal,
    channel,
    store: state,
    auth: { canDeliver },
    host,
    progress,
    outbox,
    activeConversations: new Set<string>(),
    workspaceName: 'Forge',
    attachmentStore: () => undefined,
    isBusy: () => false,
  } as unknown as RemoteQueueDrainDeps;

  await drainRemoteQueue('c1', deps);
  return { state, channel, calls, armAfter, progress, outbox };
}

describe('queue drain status bubble', () => {
  it('marks an agent ask as the owner message received via Telegram', async () => {
    let received: unknown;
    const { outbox } = await drainWith(
      { kind: 'completed', finalText: 'ignored by agent route' },
      async () => true,
      undefined,
      'claude',
      (request) => {
        received = request;
      },
    );

    expect(received).toEqual({
      agent: 'claude',
      message: 'hello',
      origin: { kind: 'owner', channel: 'telegram' },
    });
    await outbox.stop();
  });

  it('opens a plain bubble, delivers the answer, then deletes the working line', async () => {
    const { state, channel, calls, armAfter } = await drainWith({
      kind: 'completed',
      finalText: 'Here is the answer.',
    });

    expect(channel.progress).toEqual([{ chatId: 'chat-1', text: 'Forge: working…' }]);
    // The answer first, then the teardown, and no status message in between:
    // the reply is on screen before the line the owner was reading goes.
    expect(calls).toEqual(['progress Forge: working…', 'send Here is the answer.', 'delete 1']);
    // Nothing was ever edited into an outcome line, so nothing is left to delete
    // ten seconds later.
    expect(channel.edits).toEqual([]);
    expect(armAfter).not.toHaveBeenCalled();
    // The answer is delivered once, on its own durable path, and leaves the queue.
    expect(state.pendingOutbox()).toEqual([]);
    expect(channel.sent.map((item) => item.text)).toEqual(['Here is the answer.']);
    expect(channel.edits.map((e) => e.text).join('\n')).not.toContain('Here is the answer.');
  });

  it('keeps audio source bytes out of the model attachment list while preserving its prompt path', async () => {
    const state = await store();
    const image = {
      name: 'still.jpg',
      mediaType: 'image/jpeg',
      relativePath: 'conversation/request/still.jpg',
      bytes: 12,
    };
    const audio = {
      name: 'voice.ogg',
      mediaType: 'audio/ogg',
      relativePath: 'conversation/request/voice.ogg',
      bytes: 20,
    };
    await state.setBinding({
      channel: 'telegram',
      chatId: 'chat-1',
      workspaceId: 'ws',
      conversationId: 'c1',
    });
    await state.enqueue(
      request({
        text: 'Use .forge/remote-inbox/conversation/request/voice.ogg as source_audio_path.',
        attachments: [image, audio],
      }),
    );
    const channel = new FakeRemoteChannel('telegram');
    const signal = new AbortController().signal;
    const progress = new RemoteAgentProgress({
      channel,
      signal,
      canDeliver: () => true,
      maxMessageChars: 3_900,
      editIntervalMs: 0,
    });
    const loaded: RemoteRequestRecord['attachments'][] = [];
    const received: Array<unknown[] | undefined> = [];
    const host = {
      send: async (_conversationId: string, _text: string, attachments?: unknown[]) => {
        received.push(attachments);
        return { kind: 'completed' as const, finalText: 'Done.' };
      },
      cancel: async () => undefined,
      status: () => ({
        activeConversationId: 'c1',
        conversations: [{ id: 'c1', title: 'Remote', activeModel: 'local', archived: false }],
        requestChains: [],
        streamingConversationIds: [],
      }),
    } as unknown as ForgeHostFacade;
    const outbox = new RemoteOutboxDelivery({
      channel,
      store: state,
      maxMessageChars: 3_900,
      signal,
    });
    const attachmentStore = {
      load: async (references: NonNullable<RemoteRequestRecord['attachments']>) => {
        loaded.push(references);
        return references.map((reference) => ({
          name: reference.name,
          mediaType: reference.mediaType,
          data: 'c3RpbGw=',
        }));
      },
    };
    const deps = {
      signal,
      channel,
      store: state,
      auth: { canDeliver: async () => true },
      host,
      progress,
      outbox,
      activeConversations: new Set<string>(),
      attachmentStore: () => attachmentStore,
      isBusy: () => false,
    } as unknown as RemoteQueueDrainDeps;

    await drainRemoteQueue('c1', deps);

    expect(loaded[0]).toEqual([image]);
    expect(received[0]).toHaveLength(1);
    expect(received[0]?.[0]).toMatchObject({ name: 'still.jpg', mediaType: 'image/jpeg' });
  });

  it('finalizes the streamed Telegram bubble without deleting or reposting it', async () => {
    const { channel, calls, armAfter } = await drainWith(
      { kind: 'completed', finalText: 'The full answer.' },
      async () => true,
      async (progress) => {
        progress.handle({ conversationId: 'c1', kind: 'commentary', text: 'Reading the file…' });
        // The edit throttle is the rig's `editIntervalMs: 0` timer, so the flush
        // has to go through the timer phase: a `setImmediate` would run before
        // that 0 ms timer and the edit would never land.
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
    );

    const streamed = callIndex(calls, 'edit 1 Reading the file');
    const answer = callIndex(calls, 'edit 1 The full answer.');
    expect(answer).toBeGreaterThan(streamed);
    expect(channel.edits.at(-1)).toMatchObject({ messageId: '1', text: 'The full answer.' });
    expect(armAfter).not.toHaveBeenCalled();
    expect(channel.deleted).toEqual([]);
    expect(channel.sent).toEqual([]);
  });

  it('keeps every streamed bubble for a multi-part reply', async () => {
    const first = 'A'.repeat(3_198);
    const last = 'B'.repeat(2_000);
    const finalText = first + last;
    const { channel } = await drainWith(
      { kind: 'completed', finalText },
      async () => true,
      async (progress) => {
        progress.handle({ conversationId: 'c1', kind: 'commentary', text: finalText });
        // Same as above: the rig's throttle is a 0 ms timer, so the flush waits
        // on the timer phase rather than a guessed 30 ms.
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
    );

    expect(channel.edits.at(-1)).toMatchObject({ messageId: '2', text: last });
    expect(channel.stopButtons.size).toBe(0);
    expect(channel.edits.some((edit) => edit.messageId === '1' && edit.text === first)).toBe(true);
    expect(channel.sent).toEqual([]);
    expect(channel.deleted).toEqual([]);
    expect(channel.progress).toHaveLength(2);
  });

  it('reuses a checkpointed overflow bubble when a later send fails', async () => {
    const state = await store();
    const channel = new FakeRemoteChannel('telegram');
    const signal = new AbortController().signal;
    const outbox = new RemoteOutboxDelivery({
      channel,
      store: state,
      maxMessageChars: 12_000,
      signal,
    });
    const sendProgress = channel.sendProgress.bind(channel);
    const first = (await sendProgress('chat-1', 'Working'))!;
    let fail = true;
    vi.spyOn(channel, 'sendProgress').mockImplementation(async (...args) => {
      if (args[1] === 'Last' && fail) {
        fail = false;
        throw new Error('temporary send failure');
      }
      return sendProgress(...args);
    });
    await state.notifyOutbox('telegram', 'chat-1', 'First\nMiddle\nLast', {
      telegramReply: [{ text: 'First', messageId: first }, { text: 'Middle' }, { text: 'Last' }],
    });
    try {
      await expect(outbox.flush('chat-1')).resolves.toBe(true);
      expect(channel.progress.map((message) => message.text)).toEqual([
        'Working',
        'Middle',
        'Last',
      ]);
      expect(channel.edits).toContainEqual({ chatId: 'chat-1', messageId: '2', text: 'Middle' });
      expect(channel.sent).toEqual([]);
    } finally {
      await outbox.stop();
    }
  });

  it('explains config reload interruption with a recovery action', async () => {
    const { channel } = await drainWith({ kind: 'cancelled', stopReason: 'config reload' });
    expect(channel.sent.map((item) => item.text)).toContain(
      'Forge: request interrupted by a config reload. Send your request again to continue.\nWorkspace: Forge\nOriginal request: hello',
    );
  });

  it('closes a cancelled turn with its own status', async () => {
    const { channel, armAfter } = await drainWith({ kind: 'cancelled' });
    expect(channel.sent[0]?.text).toBe(
      'Forge: request cancelled.\nWorkspace: Forge\nOriginal request: hello',
    );
    expect(channel.edits.at(-1)?.text).toBe('Forge: cancelled.');
    expect(armAfter).toHaveBeenCalledWith('chat-1', ['1'], QUEUED_ACK_DELETE_SECONDS);
  });

  it.each(['cancelled', 'interrupted'] as const)(
    'keeps a %s notice identifiable while locked and delivers it once after a retry',
    async (kind) => {
      let unlocked = true;
      const { channel, state, outbox } = await drainWith(
        { kind, finalText: 'Partial answer.' },
        async () => unlocked,
        async () => {
          unlocked = false;
        },
      );
      try {
        expect(channel.sent).toEqual([]);
        const notice =
          'Forge: request cancelled.\nWorkspace: Forge\nOriginal request: hello\n\nPartial answer.';
        expect(state.pendingOutbox('telegram')).toEqual([
          expect.objectContaining({ text: notice, requestId: 'r1', state: 'pending' }),
        ]);
        expect(state.getRequest('r1')?.finalText).toBe('Partial answer.');
        const send = vi.spyOn(channel, 'send').mockRejectedValueOnce(new Error('offline'));
        unlocked = true;
        await outbox.flush('chat-1');
        await outbox.flush('chat-1');
        expect(send).toHaveBeenCalledTimes(2);
        expect(channel.sent.map((item) => item.text)).toEqual([notice]);
        expect(state.pendingOutbox('telegram')).toEqual([]);
        await outbox.flush('chat-1');
        expect(send).toHaveBeenCalledTimes(2);
      } finally {
        await outbox.stop();
      }
    },
  );

  it('closes a failed turn with a status that is not the error text', async () => {
    const { channel, state } = await drainWith({ kind: 'failed', error: 'backend exploded' });
    expect(channel.edits.at(-1)?.text).toBe('Forge: failed.');
    expect(channel.edits.map((e) => e.text).join('\n')).not.toContain('backend exploded');
    // The error still reaches the user — on the notification path, once, and
    // delivered before the status line is written.
    expect(state.pendingOutbox()).toEqual([]);
    expect(channel.sent.map((item) => item.text)).toEqual([
      'Forge request failed: backend exploded',
    ]);
  });

  it('a bound chat that has closed says what to send next', async () => {
    // What the owner saw in the 0.17.117 live test was the sidebar's sentence,
    // `Forge: the queued conversation is no longer open.`, which names nothing a
    // person looking at a handset recognises. The record keeps that sentence —
    // the two surfaces must not disagree about what happened — and only the
    // reply that has to be acted on is rewritten.
    const { channel, state } = await drainWith({
      kind: 'failed',
      error: CONVERSATION_GONE_ERROR,
    });
    expect(channel.sent.map((item) => item.text)).toEqual([
      'Forge: the chat this Telegram chat was bound to is closed. Send /new for a new chat, or /chats to pick an open one.',
    ]);
    expect(state.getRequest('r1')?.error).toBe(CONVERSATION_GONE_ERROR);
    // It is an actionable notice, not a failure stamp: the working line still
    // closes with its own status, unchanged.
    expect(channel.edits.at(-1)?.text).toBe('Forge: failed.');
    expect(state.pendingOutbox()).toEqual([]);
  });

  it('keeps the outcome line when the answer could not be delivered', async () => {
    // Unlocked long enough to open the bubble, then locked for the delivery:
    // with no answer on screen the outcome line is still the only signal.
    const authChecks = [true, true, true, false, false, false, false];
    const { channel, armAfter, state } = await drainWith(
      { kind: 'completed', finalText: 'Here is the answer.' },
      async () => authChecks.shift() ?? false,
    );

    expect(channel.sent).toEqual([]);
    expect(channel.edits.at(-1)?.text).toBe('Forge: completed.');
    expect(armAfter).toHaveBeenCalledWith('chat-1', ['1'], QUEUED_ACK_DELETE_SECONDS);
    // Nothing was lost: the answer is still queued for when the chat unlocks.
    expect(state.pendingOutbox('telegram')).toEqual([
      expect.objectContaining({ text: expect.stringContaining('Here is the answer.') }),
    ]);
  });

  it('runs without a bubble if the chat locks after claim and queues the answer', async () => {
    const authChecks = [true, true, false];
    const { state, channel } = await drainWith(
      { kind: 'completed', finalText: 'Here is the answer.' },
      async () => authChecks.shift() ?? false,
    );

    expect(channel.progress).toEqual([]);
    expect(state.pendingOutbox('telegram')).toEqual([
      expect.objectContaining({ text: expect.stringContaining('Here is the answer.') }),
    ]);
  });

  it('leaves a queued request queued when its chat is no longer bound to the conversation', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'telegram',
      chatId: 'chat-1',
      workspaceId: 'ws',
      conversationId: 'other',
    });
    await state.enqueue(request());
    const channel = new FakeRemoteChannel('telegram');
    const send = vi.fn();
    const signal = new AbortController().signal;
    const progress = new RemoteAgentProgress({
      channel,
      signal,
      canDeliver: () => true,
      maxMessageChars: 3_900,
      editIntervalMs: 0,
    });
    const outbox = new RemoteOutboxDelivery({
      channel,
      store: state,
      maxMessageChars: 3_900,
      signal,
    });
    await drainRemoteQueue('c1', {
      signal,
      channel,
      store: state,
      auth: { canDeliver: async () => true },
      host: {
        send,
        cancel: async () => undefined,
        status: () => ({
          activeConversationId: 'c1',
          conversations: [{ id: 'c1', title: 'Remote', activeModel: 'local', archived: false }],
          requestChains: [],
          streamingConversationIds: [],
        }),
      },
      progress,
      outbox,
      activeConversations: new Set<string>(),
      attachmentStore: () => undefined,
      isBusy: () => false,
    } as unknown as RemoteQueueDrainDeps);

    expect(send).not.toHaveBeenCalled();
    expect(state.getRequest('r1')?.state).toBe('queued');
    expect(channel.sent).toEqual([]);
  });

  it('requeues a request if its binding moves during claim and abandons the answer of a running turn', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'telegram',
      chatId: 'chat-1',
      workspaceId: 'ws',
      conversationId: 'c1',
    });
    await state.enqueue(request());
    const channel = new FakeRemoteChannel('telegram');
    const send = vi.fn();
    const signal = new AbortController().signal;
    const origClaim = state.claimNext.bind(state);
    vi.spyOn(state, 'claimNext').mockImplementationOnce(async (conversationId, ch) => {
      const claimed = await origClaim(conversationId, ch);
      await state.setBinding({
        channel: 'telegram',
        chatId: 'chat-1',
        workspaceId: 'ws',
        conversationId: 'other',
      });
      return claimed;
    });
    const progress = new RemoteAgentProgress({
      channel,
      signal,
      canDeliver: () => true,
      maxMessageChars: 3_900,
      editIntervalMs: 0,
    });
    const outbox = new RemoteOutboxDelivery({
      channel,
      store: state,
      maxMessageChars: 3_900,
      signal,
    });
    await drainRemoteQueue('c1', {
      signal,
      channel,
      store: state,
      auth: { canDeliver: async () => true },
      host: {
        send,
        cancel: async () => undefined,
        status: () => ({
          activeConversationId: 'c1',
          conversations: [{ id: 'c1', title: 'Remote', activeModel: 'local', archived: false }],
          requestChains: [],
          streamingConversationIds: [],
        }),
      },
      progress,
      outbox,
      activeConversations: new Set<string>(),
      attachmentStore: () => undefined,
      isBusy: () => false,
    } as unknown as RemoteQueueDrainDeps);

    expect(send).not.toHaveBeenCalled();
    expect(state.getRequest('r1')?.state).toBe('queued');

    // Now test a turn already running when the binding moves: it finishes,
    // and outbox delivery abandons its answer.
    await state.setBinding({
      channel: 'telegram',
      chatId: 'chat-1',
      workspaceId: 'ws',
      conversationId: 'c1',
    });
    const hostSend = vi.fn(async () => {
      await state.setBinding({
        channel: 'telegram',
        chatId: 'chat-1',
        workspaceId: 'ws',
        conversationId: 'other',
      });
      return { kind: 'completed' as const, finalText: 'Late answer.' };
    });
    await drainRemoteQueue('c1', {
      signal,
      channel,
      store: state,
      auth: { canDeliver: async () => true },
      host: {
        send: hostSend,
        cancel: async () => undefined,
        status: () => ({
          activeConversationId: 'c1',
          conversations: [{ id: 'c1', title: 'Remote', activeModel: 'local', archived: false }],
          requestChains: [],
          streamingConversationIds: [],
        }),
      },
      progress,
      outbox,
      activeConversations: new Set<string>(),
      attachmentStore: () => undefined,
      isBusy: () => false,
    } as unknown as RemoteQueueDrainDeps);

    expect(hostSend).toHaveBeenCalledTimes(1);
    expect(state.getRequest('r1')?.state).toBe('completed');
    const outboxItem = state.contactRead((snap) => snap.outbox[0]);
    expect(outboxItem?.conversationId).toBe('c1');
    outbox.start();
    await vi.waitFor(() => expect(state.pendingOutbox('telegram')).toHaveLength(0));
    await outbox.stop();
    expect(state.contactRead((snap) => snap.outbox[0]?.state)).toBe('abandoned');
    expect(channel.sent).toEqual([]);
  });
});
