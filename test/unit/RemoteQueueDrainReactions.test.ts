/**
 * The reaction receipts the queue drain leaves on the sender's own message:
 * 👀 once a claimed prompt is taken up, 👍 when its turn finishes.
 *
 * The drain does not await them — a reaction is presentation, not a step of the
 * turn — so the assertions wait for the two marks to land rather than sleeping.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeRemoteChannel } from '../support/FakeRemoteChannel';
import { RemoteAgentProgress, CLOCK_INTERVAL_MS } from '../../src/remote/RemoteAgentProgress';
import { drainRemoteQueue, type RemoteQueueDrainDeps } from '../../src/remote/RemoteQueueDrain';
import { RemoteOutboxDelivery } from '../../src/remote/RemoteOutboxDelivery';
import { RemoteRequestStore } from '../../src/remote/RemoteRequestStore';
import { REACTION_ACCEPTED, REACTION_COMPLETED } from '../../src/remote/telegramReactions';
import type { RemoteRequestRecord } from '../../src/remote/types';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const directory of tempDirs.splice(0))
    await fs.rm(directory, { recursive: true, force: true });
});

type TurnOutcome = { kind: 'completed'; finalText: string } | { kind: 'failed'; error: string };

async function drainWith(
  outcome: TurnOutcome,
  sessionTarget?: 'claude' | 'codex' | 'copilot',
): Promise<{ channel: FakeRemoteChannel; outbox: RemoteOutboxDelivery }> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-reactiontest-'));
  tempDirs.push(directory);
  const state = new RemoteRequestStore(path.join(directory, 'state.json'));
  await state.load();
  await state.setBinding({
    channel: 'telegram',
    chatId: 'chat-1',
    workspaceId: 'ws',
    conversationId: 'c1',
    announcedConversationId: 'c1',
  });
  const record: RemoteRequestRecord = {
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
    ...(sessionTarget ? { sessionTarget } : {}),
  };
  await state.enqueue(record);

  const channel = new FakeRemoteChannel('telegram');
  const signal = new AbortController().signal;
  const progress = new RemoteAgentProgress({
    channel,
    signal,
    canDeliver: () => true,
    maxMessageChars: 3_900,
    editIntervalMs: 0,
    clockIntervalMs: CLOCK_INTERVAL_MS,
  });
  const host = {
    getAgentLink: vi.fn(() => undefined),
    askAgent: vi.fn(async () => ({
      agent: sessionTarget ?? 'claude',
      status: 'completed' as const,
      finalText: 'Linked agent answer.',
      sessionTitle: 'Claude session',
      subject: 'hello',
      live: true,
    })),
    send: vi.fn(async () => outcome),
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
    canDeliver: async () => true,
  });
  const deps = {
    signal,
    channel,
    store: state,
    auth: { canDeliver: async () => true },
    host,
    progress,
    outbox,
    activeConversations: new Set<string>(),
    attachmentStore: () => undefined,
    isBusy: () => false,
  } as unknown as RemoteQueueDrainDeps;

  await drainRemoteQueue('c1', deps);
  return { channel, outbox };
}

describe('queue drain prompt reactions', () => {
  it('marks the prompt taken up and the turn completed', async () => {
    const { channel, outbox } = await drainWith({ kind: 'completed', finalText: 'Done.' });
    await vi.waitFor(() => expect(channel.reactions).toHaveLength(2));
    expect(channel.reactions).toEqual([
      { chatId: 'chat-1', messageId: 'message-1', emoji: REACTION_ACCEPTED },
      { chatId: 'chat-1', messageId: 'message-1', emoji: REACTION_COMPLETED },
    ]);
    await outbox.stop();
  });

  it('leaves the taken-up mark when the turn fails', async () => {
    const { channel, outbox } = await drainWith({ kind: 'failed', error: 'boom' });
    await vi.waitFor(() => expect(channel.reactions).toHaveLength(1));
    expect(channel.reactions).toEqual([
      { chatId: 'chat-1', messageId: 'message-1', emoji: REACTION_ACCEPTED },
    ]);
    await outbox.stop();
  });

  it('marks a linked agent exchange the same way', async () => {
    const { channel, outbox } = await drainWith(
      { kind: 'completed', finalText: 'ignored by the agent route' },
      'claude',
    );
    await vi.waitFor(() => expect(channel.reactions).toHaveLength(2));
    expect(channel.reactions.map((reaction) => reaction.emoji)).toEqual([
      REACTION_ACCEPTED,
      REACTION_COMPLETED,
    ]);
    await outbox.stop();
  });
});
