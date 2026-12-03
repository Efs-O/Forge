import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemoteAgentProgress } from '../../src/remote/RemoteAgentProgress';
import { RemoteRequestStore } from '../../src/remote/RemoteRequestStore';
import { RemoteNotificationFanout } from '../../src/remote/RemoteNotificationFanout';
import { RemoteOutboxDelivery } from '../../src/remote/RemoteOutboxDelivery';
import { FakeRemoteChannel } from '../support/FakeRemoteChannel';
import { routeHostActivity } from '../../src/remote/remoteActivityRouting';
import type { RemoteController } from '../../src/remote/RemoteController';
import {
  createWebviewSendAction,
  emitWebviewPrompt,
  wireTurnMirror,
} from '../../src/sidebar/turnMirrorWiring';
import { HostProgressOpener } from '../../src/remote/remoteHostProgress';
import type { HostActivityEvent } from '../../src/sidebar/HostActivity';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import type { SidebarProviderEvents } from '../../src/sidebar/AgentLoop';
import { createTurnSpeedLedger } from '../../src/sessions/turnSpeedTotals';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const directory of tempDirs.splice(0)) {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

async function store(): Promise<RemoteRequestStore> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-activity-test-'));
  tempDirs.push(directory);
  const result = new RemoteRequestStore(path.join(directory, 'state.json'));
  await result.load();
  return result;
}

function conversation(messages: ConversationRuntime['messages']): ConversationRuntime {
  return { id: 'conv-1', title: 'T', createdAt: 0, updatedAt: 0, messages };
}

describe('window-scoped fan-out', () => {
  // The conversation-keyed sibling cannot carry "models unloaded": a chat bound
  // to a different conversation in the same window is equally affected, and
  // used to hear nothing.
  it('reaches every chat in the workspace, once each, regardless of conversation', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'telegram',
      chatId: 'chat-a',
      workspaceId: 'ws',
      conversationId: 'conv-1',
    });
    await state.setBinding({
      channel: 'telegram',
      chatId: 'chat-b',
      workspaceId: 'ws',
      conversationId: 'conv-2',
    });
    await state.setBinding({
      channel: 'telegram',
      chatId: 'chat-elsewhere',
      workspaceId: 'other-ws',
      conversationId: 'conv-3',
    });

    const here = state.bindingsForWorkspace('ws', 'telegram');
    expect(here.map((binding) => binding.chatId).sort()).toEqual(['chat-a', 'chat-b']);
    // The conversation-scoped path would have reached only one of them.
    expect(state.bindingsForConversation('conv-1', 'telegram')).toHaveLength(1);
  });

  it('does not cross transports', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'telegram',
      chatId: 'chat-a',
      workspaceId: 'ws',
      conversationId: 'conv-1',
    });
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat-f',
      workspaceId: 'ws',
      conversationId: 'conv-1',
    });
    expect(state.bindingsForWorkspace('ws', 'telegram')).toHaveLength(1);
    expect(state.bindingsForWorkspace('ws')).toHaveLength(2);
  });
});

describe('window-scoped ephemeral host notifications', () => {
  // The flag must land on the durable outbox record: delivery happens later,
  // possibly after a restart, and only the record can carry it that far.
  async function makeFanout(): Promise<{
    fanout: RemoteNotificationFanout;
    store: RemoteRequestStore;
  }> {
    const state = await store();
    await state.setBinding({
      channel: 'telegram',
      chatId: 'chat-a',
      workspaceId: 'ws',
      conversationId: 'conv-1',
    });
    const fanout = new RemoteNotificationFanout({
      store: state,
      channelName: 'telegram',
      workspaceId: 'ws',
      kick: vi.fn(),
      ownsProgress: () => false,
    });
    return { fanout, store: state };
  }

  it('writes ephemeral: true onto the durable outbox record when asked', async () => {
    const { fanout, store } = await makeFanout();
    await expect(fanout.toWorkspace('Forge: all models unloaded.', true)).resolves.toBe(1);
    expect(store.pendingOutbox('telegram')).toEqual([
      expect.objectContaining({ text: 'Forge: all models unloaded.', ephemeral: true }),
    ]);
  });

  it('writes no ephemeral field on a plain notification, byte-identical to before', async () => {
    const { fanout, store } = await makeFanout();
    await expect(fanout.toWorkspace('Forge: backend restarted.')).resolves.toBe(1);
    const [record] = store.pendingOutbox('telegram');
    expect(record).toBeDefined();
    expect('ephemeral' in record).toBe(false);
  });
});

it('keeps the mirrored reply bubble through turn end and outbox delivery', async () => {
  const state = await store();
  await state.setBinding({
    channel: 'telegram',
    chatId: 'chat-a',
    workspaceId: 'ws',
    conversationId: 'c1',
  });
  const channel = new FakeRemoteChannel('telegram');
  const signal = new AbortController().signal;
  const outbox = new RemoteOutboxDelivery({
    channel,
    store: state,
    maxMessageChars: 12_000,
    signal,
  });
  const progress = new RemoteAgentProgress({
    channel,
    signal,
    canDeliver: () => true,
    maxMessageChars: 3_900,
    editIntervalMs: 0,
  });
  const fanout = new RemoteNotificationFanout({
    store: state,
    channelName: 'telegram',
    workspaceId: 'ws',
    kick: () => outbox.kick(),
    ownsProgress: (id) => progress.owns(id),
    progress,
    outbox,
  });
  const id = (await channel.sendProgress('chat-a', 'Working'))!;
  progress.begin('c1', 'chat-a', id, 'host');
  progress.handle({ conversationId: 'c1', kind: 'commentary', text: 'The reply.' });
  const delivery = fanout.mirrorTurn('c1', 'The reply.', 'Speed: 20 tok/s');
  progress.handle({ conversationId: 'c1', kind: 'end', outcome: 'ok' });
  await expect(delivery).resolves.toBe(1);
  await expect(outbox.flush('chat-a')).resolves.toBe(true);
  expect(channel.edits.at(-1)).toMatchObject({
    messageId: id,
    text: 'The reply.\n\nSpeed: 20 tok/s',
  });
  expect(channel.deleted).toEqual([]);
  expect(channel.sent).toEqual([]);
  await outbox.stop();
});

describe('routeHostActivity ephemeral forwarding', () => {
  function fakeController() {
    return {
      broadcastHostNotification: vi.fn(async () => 1),
      mirrorTurn: vi.fn(async () => 1),
      mirrorPrompt: vi.fn(async () => 1),
      reportTurnFailure: vi.fn(async () => 1),
      enqueueHostNotification: vi.fn(async () => 1),
    };
  }

  it('forwards the ephemeral flag on window-scoped events', async () => {
    const controller = fakeController();
    await routeHostActivity(
      { text: 'Forge: all models unloaded.', ephemeral: true },
      controller as unknown as RemoteController,
    );
    expect(controller.broadcastHostNotification).toHaveBeenCalledWith(
      'Forge: all models unloaded.',
      true,
    );
  });

  it('forwards undefined, not false, when the flag is absent', async () => {
    const controller = fakeController();
    await routeHostActivity(
      { text: 'Forge: backend restarted.' },
      controller as unknown as RemoteController,
    );
    expect(controller.broadcastHostNotification).toHaveBeenCalledWith(
      'Forge: backend restarted.',
      undefined,
    );
  });

  it('never forwards the flag on conversation-scoped events', async () => {
    const controller = fakeController();
    await routeHostActivity(
      { text: 'compacted', conversationId: 'c1', ephemeral: true },
      controller as unknown as RemoteController,
    );
    expect(controller.enqueueHostNotification).toHaveBeenCalledWith('c1', 'compacted');
    expect(controller.broadcastHostNotification).not.toHaveBeenCalled();
  });

  it('routes prompt activity through the dedicated mirror path', async () => {
    const controller = fakeController();
    await routeHostActivity(
      { text: 'You (VS Code): check this', conversationId: 'c1', kind: 'prompt' },
      controller as unknown as RemoteController,
    );
    expect(controller.mirrorPrompt).toHaveBeenCalledWith('c1', 'You (VS Code): check this');
    expect(controller.enqueueHostNotification).not.toHaveBeenCalled();
  });
});

describe('webview prompt activity formatting', () => {
  it('emits one prompt event with attachment count before the turn starts', () => {
    const emitted: HostActivityEvent[] = [];
    emitWebviewPrompt((event) => emitted.push(event), 'c1', 'look here', 2);
    expect(emitted).toEqual([
      { text: 'You (VS Code): look here [+2 attachments]', conversationId: 'c1', kind: 'prompt' },
    ]);
  });

  it('skips slash commands and empty text and truncates prompt text at 500 characters', () => {
    const emitted: HostActivityEvent[] = [];
    const emit = (event: HostActivityEvent) => emitted.push(event);
    emitWebviewPrompt(emit, 'c1', '/status', 0);
    emitWebviewPrompt(emit, 'c1', '   ', 0);
    emitWebviewPrompt(emit, 'c1', 'x'.repeat(501), 0);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.text).toBe(`You (VS Code): ${'x'.repeat(499)}…`);
    expect(emitted[0]?.text.slice('You (VS Code): '.length)).toHaveLength(500);
  });

  it('emits the prompt before routing can start the turn', () => {
    const order: string[] = [];
    const send = createWebviewSendAction(
      (event) => order.push(event.text),
      () => 'active-conversation',
      ({ text, conversationId }) => {
        order.push(`route:${conversationId}:${text}`);
      },
    );

    send('inspect this', [{ name: 'note.txt', mediaType: 'text/plain', data: 'hello' }]);

    expect(order).toEqual([
      'You (VS Code): inspect this [+1 attachments]',
      'route:undefined:inspect this',
    ]);
  });
});

describe('turn mirroring', () => {
  function wire(conv: ConversationRuntime | undefined): {
    events: SidebarProviderEvents;
    emitted: HostActivityEvent[];
    inner: ReturnType<typeof vi.fn>;
    outcomes: string[];
  } {
    const emitted: HostActivityEvent[] = [];
    const outcomes: string[] = [];
    const inner = vi.fn();
    const events: SidebarProviderEvents = { onGenerationFinished: inner };
    wireTurnMirror(events, {
      lookup: () => conv,
      emit: (event) => emitted.push(event),
      endProgress: (_id, outcome) => outcomes.push(outcome),
      turnSpeeds: createTurnSpeedLedger(),
    });
    return { events, emitted, inner, outcomes };
  }

  it('mirrors the assistant answer and keeps the original listener', () => {
    const { events, emitted, inner } = wire(
      conversation([
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'the answer' },
      ]),
    );
    events.onGenerationFinished?.('m', 'conv-1', undefined, 'completed');
    expect(emitted).toEqual([{ text: 'the answer', conversationId: 'conv-1', kind: 'turn' }]);
    // Decorating must not swallow the status-bar update it wraps.
    expect(inner).toHaveBeenCalledWith('m', 'conv-1', undefined, 'completed');
  });

  it('does not re-send a narrated tool round when a stopped turn has no final answer', () => {
    const { events, emitted, outcomes } = wire(
      conversation([
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: 'Let me check the guard module.',
          tool_calls: [
            { id: 't1', type: 'function', function: { name: 'read_file', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: 't1', content: 'file text' },
      ]),
    );
    events.onGenerationFinished?.('m', 'conv-1', '', 'cancelled');
    expect(emitted).toEqual([]);
    expect(outcomes).toEqual(['stopped']);
  });

  it('uses the provider final text when a cold restart changes the transcript tail', () => {
    const { events, emitted } = wire(conversation([{ role: 'user', content: 'hi' }]));
    events.onGenerationFinished?.('m', 'conv-1', 'the freshly completed answer', 'completed');
    expect(emitted).toEqual([
      { text: 'the freshly completed answer', conversationId: 'conv-1', kind: 'turn' },
    ]);
  });

  // A turn ends with tool rows after the answer often enough that indexing the
  // last element would mirror an empty string.
  it('walks back past trailing tool rows to find the answer', () => {
    const { events, emitted } = wire(
      conversation([
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'the answer' },
        { role: 'tool', content: 'ok', tool_call_id: 't1', name: 'read_file' },
      ]),
    );
    events.onGenerationFinished?.('m', 'conv-1', undefined, 'completed');
    expect(emitted[0]?.text).toBe('the answer');
  });

  it('sends nothing when the turn produced no text', () => {
    const { events, emitted } = wire(
      conversation([
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: '   ' },
      ]),
    );
    events.onGenerationFinished?.('m', 'conv-1', undefined, 'completed');
    expect(emitted).toEqual([]);
  });

  // PromptRun's /compact turn calls onGenerationFinished with no conversation.
  it('ignores a turn with no conversation id', () => {
    const { events, emitted } = wire(conversation([{ role: 'assistant', content: 'x' }]));
    events.onGenerationFinished?.('m', undefined, undefined, 'completed');
    expect(emitted).toEqual([]);
  });

  it('truncates an answer too long for a chat message', () => {
    const { events, emitted } = wire(
      conversation([{ role: 'assistant', content: 'x'.repeat(5_000) }]),
    );
    events.onGenerationFinished?.('m', 'conv-1', undefined, 'completed');
    expect(emitted[0]!.text.length).toBeLessThan(5_000);
    expect(emitted[0]!.text).toContain('truncated');
  });
});

/**
 * A turn that dies has to reach whoever was waiting on it.
 *
 * On 2026-09-05 a stale-port fetch failure ended a monitoring turn at 16:33.
 * The sidebar rendered an error into a window nobody was in front of, the
 * phone that had asked for the monitoring heard nothing, and the next model
 * request was 2h12m later — the user's own "Are you monitoring?". Silence and
 * "still working" looked identical.
 */
describe('failed-turn fan-out', () => {
  function wireFailure(): { events: SidebarProviderEvents; emitted: HostActivityEvent[] } {
    const emitted: HostActivityEvent[] = [];
    const events: SidebarProviderEvents = {};
    wireTurnMirror(events, {
      lookup: () => undefined,
      emit: (event) => emitted.push(event),
      endProgress: () => undefined,
      turnSpeeds: createTurnSpeedLedger(),
    });
    return { events, emitted };
  }

  it('emits a failure notice naming the error, not silence', () => {
    const { events, emitted } = wireFailure();
    events.onTurnFailed?.('conv-1', 'fetch failed');
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.kind).toBe('failure');
    expect(emitted[0]!.conversationId).toBe('conv-1');
    expect(emitted[0]!.text).toContain('fetch failed');
    // The turn is over; say so, or the reader keeps waiting.
    expect(emitted[0]!.text).toContain('Nothing further is running');
  });

  it('does not say nothing is running when auto-compaction will resume the turn', () => {
    const emitted: HostActivityEvent[] = [];
    const events: SidebarProviderEvents = {};
    wireTurnMirror(events, {
      lookup: () => undefined,
      emit: (event) => emitted.push(event),
      endProgress: () => undefined,
      willAutoResume: (message) => message === 'out of room',
      turnSpeeds: createTurnSpeedLedger(),
    });
    events.onTurnFailed?.('conv-1', 'out of room');
    expect(emitted[0]!.text).not.toContain('Nothing further is running');
    expect(emitted[0]!.text).toContain('resume the task automatically');
  });

  it('keeps a caller-supplied listener', () => {
    const emitted: HostActivityEvent[] = [];
    const inner = vi.fn();
    const events: SidebarProviderEvents = { onTurnFailed: inner };
    wireTurnMirror(events, {
      lookup: () => undefined,
      emit: (event) => emitted.push(event),
      endProgress: () => undefined,
      turnSpeeds: createTurnSpeedLedger(),
    });
    events.onTurnFailed?.('conv-1', 'boom');
    expect(inner).toHaveBeenCalledWith('conv-1', 'boom');
    expect(emitted).toHaveLength(1);
  });

  it('declines when a remote progress message already reports the turn', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'telegram',
      chatId: 'chat-a',
      workspaceId: 'ws',
      conversationId: 'conv-1',
    });
    const make = (ownsProgress: boolean): RemoteNotificationFanout =>
      new RemoteNotificationFanout({
        store: state,
        channelName: 'telegram',
        workspaceId: 'ws',
        kick: () => undefined,
        ownsProgress: () => ownsProgress,
      });

    // Chat-originated: RemoteQueueDrain already sends "Forge request failed".
    await expect(make(true).failureNotice('conv-1', 'boom')).resolves.toBe(0);
    // Sidebar-originated: nothing else would ever tell the phone.
    await expect(make(false).failureNotice('conv-1', 'boom')).resolves.toBe(1);
  });

  it('is not silenced by /mirror off, which is about repeating answers', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'telegram',
      chatId: 'chat-a',
      workspaceId: 'ws',
      conversationId: 'conv-1',
    });
    const fanout = new RemoteNotificationFanout({
      store: state,
      channelName: 'telegram',
      workspaceId: 'ws',
      kick: () => undefined,
      ownsProgress: () => false,
    });
    fanout.setMirror('chat-a', false);
    await expect(fanout.mirrorTurn('conv-1', 'an answer')).resolves.toBe(0);
    await expect(fanout.failureNotice('conv-1', 'boom')).resolves.toBe(1);

    // /notify off is the switch that does cover it.
    fanout.setNotify('chat-a', false);
    await expect(fanout.failureNotice('conv-1', 'boom')).resolves.toBe(0);
  });
});

// mirrorTurn's whole de-duplication rule rests on this answer: a true means a
// chat is already being told, and echoing would deliver the answer twice.
describe('progress ownership', () => {
  function progress(): RemoteAgentProgress {
    return new RemoteAgentProgress({
      channel: new FakeRemoteChannel(),
      signal: new AbortController().signal,
      canDeliver: () => true,
      maxMessageChars: 3_900,
    });
  }

  it('is false until a remote-originated turn claims the conversation', () => {
    const tracker = progress();
    expect(tracker.owns('conv-1')).toBe(false);
    tracker.begin('conv-1', 'chat-a', 'msg-1');
    expect(tracker.owns('conv-1')).toBe(true);
    // Another conversation in the same window is still unclaimed.
    expect(tracker.owns('conv-2')).toBe(false);
  });

  it('releases the conversation once the turn is reported', async () => {
    const tracker = progress();
    tracker.begin('conv-1', 'chat-a', 'msg-1');
    await tracker.finish('conv-1', 'done');
    // The next turn on this conversation may well come from the sidebar.
    expect(tracker.owns('conv-1')).toBe(false);
  });

  it('opens a mirror for an agent-originated turn without a remote chat-start claim', async () => {
    const channel = new FakeRemoteChannel('telegram');
    const signal = new AbortController().signal;
    const tracker = new RemoteAgentProgress({
      channel,
      signal,
      canDeliver: () => true,
      maxMessageChars: 3_900,
      editIntervalMs: 1_000,
    });
    const opener = new HostProgressOpener({
      channel,
      signal,
      progress: tracker,
      target: () => 'chat-agent',
      canDeliver: async () => true,
    });
    opener.handle({
      conversationId: 'agent-chat',
      kind: 'narration',
      text: 'Claude (review) says: ready',
    });
    await vi.waitFor(() => expect(channel.progress).toHaveLength(1));
    expect(channel.progress[0]).toMatchObject({ chatId: 'chat-agent', text: 'Forge: working…' });
    opener.dispose();
  });
});
