import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

const flush = vi.fn();
const updateTitle = vi.fn();
const logTurnError = vi.fn();
const logTurnStopped = vi.fn();
const logTurnEnd = vi.fn();
// The real logger writes a transcript under ~/.forge on every finished turn.
vi.mock('../../src/sidebar/conversation/SessionLogger', () => ({
  SessionLogger: vi.fn().mockImplementation(function SessionLoggerMock() {
    return { flush, updateTitle, logTurnError, logTurnStopped, logTurnEnd };
  }),
}));

import { SendPipeline, type SendPipelineDeps } from '../../src/sidebar/SendPipeline';
import type { ForgeConfig } from '../../src/config/types';
import type {
  ConversationRuntime,
  SidebarRuntime,
} from '../../src/sidebar/conversation/sessionTypes';
import type { HostToWebview } from '../../src/sidebar/messageBridge';
import type { ForgeTurnOutcome } from '../../src/sidebar/turn/turnOutcome';
import { RequestChainLifecycle } from '../../src/sidebar/RequestChainLifecycle';
import { CONTEXT_EXHAUSTED_MESSAGE } from '../../src/agent/truncationRecovery';
import { MidTurnInbox } from '../../src/agent/MidTurnInbox';
import {
  awaitConversationSettled,
  createWorkerChatWake,
  subscribeConversationSettled,
  type ConversationSettledListener,
} from '../../src/chat/workerChatWake';
import { getLogger } from '../../src/util/logger';

function conversation(overrides: Partial<ConversationRuntime> = {}): ConversationRuntime {
  return {
    id: 'conv-1',
    title: 'Tab',
    messages: [],
    createdAt: 0,
    updatedAt: 0,
    archived: false,
    active_model: null,
    ...overrides,
  } as ConversationRuntime;
}

interface Harness {
  pipeline: SendPipeline;
  posted: HostToWebview[];
  runTurn: ReturnType<typeof vi.fn>;
  coverTranscriptSave: ReturnType<typeof vi.fn>;
  persistSession: ReturnType<typeof vi.fn>;
  deps: SendPipelineDeps;
  conv: ConversationRuntime;
  requestChains: RequestChainLifecycle;
  midTurnInbox: MidTurnInbox;
}

function harness(
  options: {
    config?: Partial<ForgeConfig>;
    conv?: Partial<ConversationRuntime>;
    streaming?: boolean;
    cancellationPending?: boolean;
    streamingAfterWait?: boolean;
  } = {},
): Harness {
  const conv = conversation(options.conv);
  const posted: HostToWebview[] = [];
  const runTurn = vi.fn().mockResolvedValue({
    kind: 'completed',
    finalText: 'finished',
    finishReason: 'stop',
  });
  let waited = false;
  const coverTranscriptSave = vi.fn();
  const persistSession = vi.fn();

  const config = {
    active_model: 'qwen',
    models: [{ name: 'qwen' }],
    ...options.config,
  } as ForgeConfig;

  const sidebar = { activeConversationId: conv.id, conversations: [conv] } as SidebarRuntime;
  const requestChains = new RequestChainLifecycle();
  const midTurnInbox = new MidTurnInbox();

  const deps: SendPipelineDeps = {
    getConfig: () => config,
    getSidebar: () => sidebar,
    getActive: () => conv,
    agentLoop: {
      coverTranscriptSave,
      isStreamingConv: () =>
        waited ? (options.streamingAfterWait ?? false) : (options.streaming ?? false),
      isCancellationPending: () => options.cancellationPending ?? false,
      waitForCancelledTurns: async () => {
        waited = true;
      },
      runTurn,
    } as unknown as SendPipelineDeps['agentLoop'],
    requestChains,
    events: { onBackendError: vi.fn() },
    post: (msg) => posted.push(msg),
    persistSession,
    postSessionSync: vi.fn(),
    evaluateAfterTurn: vi.fn(async () => undefined),
    resetContextWarning: vi.fn(),
    midTurnInbox,
  };

  return {
    pipeline: new SendPipeline(deps),
    posted,
    runTurn,
    coverTranscriptSave,
    persistSession,
    deps,
    conv,
    requestChains,
    midTurnInbox,
  };
}

function errors(posted: HostToWebview[]): string[] {
  return posted.filter((m) => m.type === 'error').map((m) => (m as { message: string }).message);
}

describe('SendPipeline.send', () => {
  it('keeps explicit owner provenance and makes remote request metadata a negative condition', async () => {
    const h = harness();
    await h.pipeline.send(
      'owner',
      undefined,
      h.conv.id,
      { ownerAuthored: true },
      { remoteRequestId: 'remote-1' },
    );
    expect(h.runTurn.mock.calls[0]?.[4]).toMatchObject({ ownerAuthored: true, remoteOrigin: true });
  });
  it('preserves an explicitly owner-authored tell when it becomes a follow-up turn', async () => {
    const h = harness();
    h.midTurnInbox.add(h.conv.id, { id: 'tell', text: 'follow up', ownerAuthored: true });
    await h.pipeline.send('initial', undefined, h.conv.id, { ownerAuthored: true });
    expect(h.runTurn).toHaveBeenCalledTimes(2);
    expect(h.runTurn.mock.calls[1]?.[2]).toBe('follow up');
    expect(h.runTurn.mock.calls[1]?.[4]).toMatchObject({ ownerAuthored: true });
  });
  const settledSubscriptions: { dispose(): void }[] = [];

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    for (const subscription of settledSubscriptions.splice(0)) subscription.dispose();
  });

  const listenForSettled = (listener: Mock<ConversationSettledListener>) => {
    settledSubscriptions.push(subscribeConversationSettled(listener));
    return listener;
  };

  it('echoes a prompt the webview did not type, before the turn starts', async () => {
    const h = harness();
    await h.pipeline.send('from telegram', undefined, 'conv-1', undefined, {
      echoPrompt: true,
    });

    // Without this the tab goes busy with no user bubble above it: the webview
    // draws its own from USER_SEND, and sessionSync deliberately keeps the
    // local transcript for a conversation that is already streaming.
    const echo = h.posted.findIndex(
      (msg) => msg.type === 'userPrompt' && msg.text === 'from telegram',
    );
    const started = h.posted.findIndex((msg) => msg.type === 'generationStarted');
    expect(echo).toBeGreaterThanOrEqual(0);
    expect(echo).toBeLessThan(started);
  });

  it('keeps the webview prompt timestamp on both the live echo and host turn options', async () => {
    const h = harness();
    const createdAt = 1_802_000_000_000;
    await h.pipeline.send('typed here', undefined, 'conv-1', undefined, {
      createdAt,
      echoPrompt: true,
    });

    expect(h.posted.find((msg) => msg.type === 'userPrompt')).toMatchObject({ createdAt });
    expect(h.runTurn.mock.calls[0]?.[4]).toMatchObject({ createdAt });
  });

  it('echoes the files sent with a remote prompt, so the bubble shows them', async () => {
    const h = harness();
    const file = { name: 'notes.txt', mediaType: 'text/plain', data: 'hi' };
    await h.pipeline.send('look at this', [file], 'conv-1', undefined, { echoPrompt: true });
    // The webview keeps its local bubble while the turn streams, so an echo
    // without the files left a captioned photo looking like text alone.
    expect(h.posted.find((msg) => msg.type === 'userPrompt')).toMatchObject({
      text: 'look at this',
      attachments: [file],
    });
  });

  it('warns about unsaved attachment thumbnails and continues with the original files', async () => {
    const h = harness();
    const files = [
      { name: 'one.txt', mediaType: 'text/plain', data: 'one' },
      { name: 'two.txt', mediaType: 'text/plain', data: 'two' },
    ];
    h.deps.attachmentStore = {
      save: vi.fn().mockResolvedValue({
        refs: [
          { name: 'one.txt', mediaType: 'text/plain', bytes: 3, relativePath: 'conv-1/one.txt' },
        ],
        failures: [{ name: 'two.txt', error: 'disk full' }],
      }),
    } as unknown as SendPipelineDeps['attachmentStore'];

    await h.pipeline.send('inspect these', files, 'conv-1');

    expect(h.posted).toContainEqual(
      expect.objectContaining({
        type: 'notice',
        severity: 'warning',
        conversationId: 'conv-1',
        message: expect.stringContaining('two.txt'),
      }),
    );
    expect(h.runTurn).toHaveBeenCalledOnce();
    expect(h.runTurn.mock.calls[0]?.[3]).toEqual(files);
    expect(h.runTurn.mock.calls[0]?.[4]).toMatchObject({
      attachmentRefs: [{ relativePath: 'conv-1/one.txt' }],
    });
  });

  it('does not echo a prompt the webview typed itself', async () => {
    const h = harness();
    await h.pipeline.send('typed here');
    expect(h.posted.some((msg) => msg.type === 'userPrompt')).toBe(false);
  });

  it('does not echo a prompt that failed admission', async () => {
    const h = harness({ streaming: true });
    await h.pipeline.send('from telegram', undefined, 'conv-1', undefined, {
      echoPrompt: true,
    });
    // A refused prompt never ran, so a bubble for it would be a lie.
    expect(h.posted.some((msg) => msg.type === 'userPrompt')).toBe(false);
  });

  it('runs the turn on the active conversation', async () => {
    const h = harness();
    const outcome = await h.pipeline.send('hello');

    expect(h.runTurn).toHaveBeenCalledOnce();
    const [conv, model, text] = h.runTurn.mock.calls[0]!;
    expect(conv.id).toBe('conv-1');
    expect(model.name).toBe('qwen');
    expect(text).toBe('hello');
    expect(errors(h.posted)).toEqual([]);
    expect(outcome).toEqual({ kind: 'completed', finalText: 'finished' });
  });

  it('notifies the final outcome once when a chain completes without tells', async () => {
    const h = harness();
    const onFinalOutcome = listenForSettled(vi.fn<ConversationSettledListener>());

    const outcome = await h.pipeline.send('hello');

    expect(outcome.kind).toBe('completed');
    expect(onFinalOutcome).toHaveBeenCalledExactlyOnceWith('conv-1', outcome);
  });

  it('notifies the stopped outcome once when tells are held for the next send', async () => {
    const h = harness();
    const onFinalOutcome = listenForSettled(vi.fn<ConversationSettledListener>());
    h.runTurn.mockResolvedValueOnce({ kind: 'cancelled', finalText: '' });
    h.midTurnInbox.add('conv-1', { id: 'held', text: 'run after stop' });

    const outcome = await h.pipeline.send('start');

    expect(outcome.kind).toBe('cancelled');
    expect(onFinalOutcome).toHaveBeenCalledExactlyOnceWith('conv-1', outcome);
  });

  it('notifies a failed outcome once when the request chain throws and rethrows', async () => {
    const h = harness();
    const onFinalOutcome = listenForSettled(vi.fn<ConversationSettledListener>());
    h.runTurn.mockRejectedValueOnce(new Error('turn exploded'));

    await expect(h.pipeline.send('start')).rejects.toThrow('turn exploded');

    expect(onFinalOutcome).toHaveBeenCalledExactlyOnceWith('conv-1', {
      kind: 'failed',
      error: 'turn exploded',
    });
  });

  it('logs and ignores a throwing final outcome listener', async () => {
    const h = harness();
    const onFinalOutcome = listenForSettled(
      vi.fn<ConversationSettledListener>(() => {
        throw new Error('observer failed');
      }),
    );
    const loggerError = vi.spyOn(getLogger(), 'error').mockImplementation(() => undefined);

    const outcome = await h.pipeline.send('start');

    expect(outcome.kind).toBe('completed');
    expect(onFinalOutcome).toHaveBeenCalledOnce();
    expect(loggerError).toHaveBeenCalledWith(
      '[SendPipeline] final outcome listener failed: observer failed',
    );
  });

  it('does not notify for nested tell sends', async () => {
    const h = harness();
    const onFinalOutcome = listenForSettled(vi.fn<ConversationSettledListener>());
    vi.mocked(h.deps.evaluateAfterTurn).mockImplementationOnce(async () => {
      h.midTurnInbox.add('conv-1', { id: 'tell-after-release', text: 'continue' });
      return undefined;
    });

    await h.pipeline.send('start');

    expect(h.runTurn).toHaveBeenCalledTimes(2);
    expect(onFinalOutcome).toHaveBeenCalledOnce();
    expect(onFinalOutcome).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({ kind: 'completed' }),
    );
  });

  it('announces an accepted host-initiated turn so Stop is available', async () => {
    const h = harness();
    await h.pipeline.send('continue after compaction', undefined, 'conv-1');

    expect(h.posted).toContainEqual({
      type: 'generationStarted',
      conversationId: 'conv-1',
    });
  });

  it('refuses a conversation that no longer exists', async () => {
    const h = harness();
    await h.pipeline.send('hello', undefined, 'conv-gone');

    expect(h.runTurn).not.toHaveBeenCalled();
    expect(errors(h.posted)).toEqual(['Forge: the queued conversation is no longer open.']);
  });

  it('refuses to overlap a turn that is still streaming', async () => {
    const h = harness({ streaming: true });
    await h.pipeline.send('hello');

    expect(h.runTurn).not.toHaveBeenCalled();
    expect(errors(h.posted)[0]).toContain('still generating');
  });

  it('waits for a cancelling turn, then proceeds', async () => {
    // Cancellation pending: the first guard lets it through, and by the time
    // waitForCancelledTurns resolves the conversation is no longer streaming.
    const h = harness({ streaming: true, cancellationPending: true, streamingAfterWait: false });
    await h.pipeline.send('hello');

    expect(h.runTurn).toHaveBeenCalledOnce();
    expect(errors(h.posted)).toEqual([]);
  });

  it('refuses if the turn is still streaming after the wait', async () => {
    const h = harness({ streaming: true, cancellationPending: true, streamingAfterWait: true });
    await h.pipeline.send('hello');

    expect(h.runTurn).not.toHaveBeenCalled();
    expect(errors(h.posted)[0]).toContain('Cancel it before sending again');
  });

  it('surfaces "no model selected" to the status bar as well as the transcript', async () => {
    const h = harness({ config: { active_model: undefined } as Partial<ForgeConfig> });
    await h.pipeline.send('hello');

    expect(h.runTurn).not.toHaveBeenCalled();
    expect(errors(h.posted)[0]).toContain('no active model selected');
    expect(h.deps.events.onBackendError).toHaveBeenCalledOnce();
  });

  it('reports an unresolvable model instead of throwing', async () => {
    const h = harness({ config: { active_model: 'ghost', models: [] } as Partial<ForgeConfig> });
    await h.pipeline.send('hello');

    expect(h.runTurn).not.toHaveBeenCalled();
    expect(errors(h.posted)).toHaveLength(1);
  });

  it('does not advance the accepted-intent epoch for rejected preflight', async () => {
    const missing = harness({ config: { active_model: undefined } as Partial<ForgeConfig> });
    await missing.pipeline.send('hello');
    expect(missing.requestChains.currentEpoch('conv-1')).toBe(0);

    const invalid = harness({
      config: { active_model: 'ghost', models: [] } as Partial<ForgeConfig>,
    });
    await invalid.pipeline.send('hello');
    expect(invalid.requestChains.currentEpoch('conv-1')).toBe(0);
  });

  it('rejects incompatible image input before admission', async () => {
    const h = harness();
    await h.pipeline.send('look', [
      { name: 'image.png', mediaType: 'image/png', data: 'aGVsbG8=' },
    ]);
    expect(h.runTurn).not.toHaveBeenCalled();
    expect(h.requestChains.currentEpoch('conv-1')).toBe(0);
    expect(errors(h.posted)[0]).toContain('not configured for image input');
  });

  it('holds one admission until the accepted turn settles', async () => {
    let finish!: () => void;
    const pending = new Promise<{
      kind: 'completed';
      finalText: string;
      finishReason: string;
    }>((resolve) => {
      finish = () => resolve({ kind: 'completed', finalText: 'first done', finishReason: 'stop' });
    });
    const h = harness();
    h.runTurn.mockReturnValueOnce(pending);
    const first = h.pipeline.send('first');
    await vi.waitFor(() => expect(h.runTurn).toHaveBeenCalledOnce());
    await h.pipeline.send('second');
    expect(h.runTurn).toHaveBeenCalledOnce();
    expect(h.requestChains.currentEpoch('conv-1')).toBe(1);
    finish();
    await first;
    expect(h.requestChains.isReserved('conv-1')).toBe(false);
  });

  it('runs an internal continuation under the same reservation and intent epoch', async () => {
    const h = harness();
    vi.mocked(h.deps.evaluateAfterTurn)
      .mockResolvedValueOnce({ kind: 'continue', text: 'resume', options: { internal: true } })
      .mockResolvedValueOnce(undefined);
    h.runTurn
      .mockResolvedValueOnce({ kind: 'completed', finalText: 'partial', finishReason: 'length' })
      .mockResolvedValueOnce({ kind: 'completed', finalText: 'final', finishReason: 'stop' });

    const outcome = await h.pipeline.send('start');

    expect(h.runTurn).toHaveBeenCalledTimes(2);
    expect(h.runTurn.mock.calls[1]?.[2]).toBe('resume');
    expect(h.runTurn.mock.calls[1]?.[4]).toMatchObject({ internal: true });
    expect(h.requestChains.currentEpoch('conv-1')).toBe(1);
    expect(outcome).toEqual({ kind: 'completed', finalText: 'final' });
  });

  it('auto-compacts and resumes a recoverable context-exhaustion failure', async () => {
    const h = harness();
    vi.mocked(h.deps.evaluateAfterTurn)
      .mockResolvedValueOnce({ kind: 'continue', text: 'resume', options: { internal: true } })
      .mockResolvedValueOnce(undefined);
    h.runTurn
      .mockResolvedValueOnce({ kind: 'failed', error: CONTEXT_EXHAUSTED_MESSAGE, finalText: '' })
      .mockResolvedValueOnce({ kind: 'completed', finalText: 'recovered', finishReason: 'stop' });

    const outcome = await h.pipeline.send('start remotely');

    expect(h.deps.evaluateAfterTurn).toHaveBeenCalledTimes(2);
    expect(h.runTurn.mock.calls[1]?.[2]).toBe('resume');
    expect(outcome).toEqual({ kind: 'completed', finalText: 'recovered' });
    // The failed attempt is on record even though the retry succeeded: a turn
    // that fails writes no messages of its own, so without this row the log
    // ends on the last good tool call and reads as a healthy turn.
    expect(logTurnError).toHaveBeenCalledWith(CONTEXT_EXHAUSTED_MESSAGE, expect.any(String));
  });

  it('records a cancelled turn, so its log does not end on the bare prompt', async () => {
    const h = harness();
    h.runTurn.mockResolvedValueOnce({ kind: 'cancelled', finalText: '' });

    const outcome = await h.pipeline.send('ping');

    expect(outcome).toEqual({ kind: 'cancelled' });
    expect(logTurnStopped).toHaveBeenCalledWith('cancelled', expect.any(String), undefined);
  });

  it('retains a config reload cause in both the request outcome and durable log', async () => {
    const h = harness();
    h.runTurn.mockResolvedValueOnce({
      kind: 'cancelled',
      finalText: '',
      stopReason: 'config reload',
    });

    expect(await h.pipeline.send('ping')).toEqual({
      kind: 'cancelled',
      stopReason: 'config reload',
    });
    expect(logTurnStopped).toHaveBeenCalledWith('cancelled', expect.any(String), 'config reload');
  });

  it.each([
    { kind: 'completed', finalText: 'done', finishReason: 'stop' },
    { kind: 'failed', error: 'provider failed', finalText: '' },
    { kind: 'cancelled', finalText: '' },
    { kind: 'interrupted', finalText: '' },
  ] satisfies ForgeTurnOutcome[])('writes one turn_end for the $kind outcome', async (turn) => {
    const h = harness();
    h.conv.model_request_count = 4;
    h.runTurn.mockImplementationOnce(async () => {
      h.conv.model_request_count = 7;
      return turn;
    });

    await h.pipeline.send('turn');

    expect(logTurnEnd).toHaveBeenCalledOnce();
    expect(logTurnEnd).toHaveBeenCalledWith(
      turn.kind,
      3,
      turn.kind === 'completed' ? turn.finishReason : undefined,
      expect.any(String),
    );
  });

  it('writes a blocked admission turn_end without running a provider turn', async () => {
    const h = harness();
    h.deps.evaluateAtAdmission = async () => ({ kind: 'blocked', reason: 'context is full' });

    expect(await h.pipeline.send('too large')).toMatchObject({ kind: 'failed' });

    expect(h.runTurn).not.toHaveBeenCalled();
    expect(logTurnEnd).toHaveBeenCalledOnce();
    expect(logTurnEnd).toHaveBeenCalledWith('blocked', 0, undefined, expect.any(String));
  });

  it('writes no error row for a turn that succeeded', async () => {
    const h = harness();
    h.runTurn.mockResolvedValueOnce({
      kind: 'completed',
      finalText: 'done',
      finishReason: 'stop',
    });

    await h.pipeline.send('start');

    expect(logTurnError).not.toHaveBeenCalled();
  });

  it('runs tells left at a normal turn end as the next turn', async () => {
    const h = harness();
    h.midTurnInbox.add('conv-1', { id: 'tell-1', text: 'follow-up one' });
    h.midTurnInbox.add('conv-1', { id: 'tell-2', text: 'follow-up two' });

    await h.pipeline.send('start');

    expect(h.runTurn).toHaveBeenCalledTimes(2);
    expect(h.runTurn.mock.calls[1]?.[2]).toBe('follow-up one\n\nfollow-up two');
    const echoes = h.posted.filter(
      (msg) => msg.type === 'userPrompt' && msg.text === 'follow-up one\n\nfollow-up two',
    );
    expect(echoes).toHaveLength(1);
    const echoIndex = h.posted.indexOf(echoes[0]!);
    const started = h.posted
      .map((msg, index) => (msg.type === 'generationStarted' ? index : -1))
      .filter((index) => index >= 0);
    expect(echoIndex).toBeLessThan(started[1]!);
  });

  it('wakes a worker opener once after a tell-driven turn finishes in the chain', async () => {
    const h = harness({ conv: { opened_by: 'opener' } });
    const routeInternal = vi.fn();
    const reservedAtWake: boolean[] = [];
    settledSubscriptions.push(
      subscribeConversationSettled(
        createWorkerChatWake({
          openConversations: () => [conversation({ id: 'opener' }), h.conv],
          routeInternal: (...args) => {
            reservedAtWake.push(h.requestChains.isReserved('conv-1'));
            routeInternal(...args);
          },
          logDrop: vi.fn(),
        }),
      ),
    );
    h.midTurnInbox.add('conv-1', { id: 'follow-up', text: 'finish the second part' });

    // L2-a: the opener's `message_chat` send carries an origin, which is what
    // marks this chain as one the wake may restate in the opener.
    const outcome = await h.pipeline.send('start', undefined, undefined, {
      origin: { kind: 'chat' },
    });

    expect(outcome).toMatchObject({ kind: 'completed' });
    expect(h.runTurn).toHaveBeenCalledTimes(2);
    expect(routeInternal).toHaveBeenCalledOnce();
    expect(routeInternal).toHaveBeenCalledWith(expect.stringContaining('completed'), 'opener', {
      kind: 'worker-wake',
      workerId: 'conv-1',
    });
    expect(reservedAtWake).toEqual([false]);
  });

  it('does not wake the opener for an owner-typed chain, even with an origin-carrying tell mid-chain (L2-a)', async () => {
    const h = harness({ conv: { opened_by: 'opener' } });
    const routeInternal = vi.fn();
    settledSubscriptions.push(
      subscribeConversationSettled(
        createWorkerChatWake({
          openConversations: () => [conversation({ id: 'opener' }), h.conv],
          routeInternal,
          logDrop: vi.fn(),
        }),
      ),
    );
    const otherListener = listenForSettled(vi.fn());
    const waiting = awaitConversationSettled(h.conv.id);
    settledSubscriptions.push({ dispose: () => waiting.dispose() });
    h.runTurn.mockImplementationOnce(async () => {
      // An origin-carrying tell lands mid-chain: it is consumed inside this
      // chain and must not turn an owner-started chain into a woken one.
      h.midTurnInbox.add(h.conv.id, {
        id: 'mid-chain',
        text: 'a tell from another chat',
        origin: { kind: 'chat' },
      });
      return { kind: 'completed', finalText: 'done', finishReason: 'stop' };
    });

    // No origin in promptOptions: the owner typed this message into the worker.
    const outcome = await h.pipeline.send('start');

    expect(outcome).toMatchObject({ kind: 'completed' });
    expect(h.runTurn).toHaveBeenCalledTimes(2);
    expect(routeInternal).not.toHaveBeenCalled();
    // The other settled listeners and the blocked `message_chat` wait still fire.
    expect(otherListener).toHaveBeenCalledOnce();
    await expect(waiting.promise).resolves.toMatchObject({ kind: 'completed' });
  });

  it('keeps an internal tell out of the visible prompt when drained after a turn', async () => {
    const h = harness();
    h.midTurnInbox.add('conv-1', {
      id: 'background-exit',
      text: '[Forge notice] background job finished',
      internal: true,
    });

    await h.pipeline.send('start');

    expect(h.runTurn).toHaveBeenCalledTimes(2);
    expect(h.runTurn.mock.calls[1]?.[2]).toBe('[Forge notice] background job finished');
    expect(h.runTurn.mock.calls[1]?.[4]).toMatchObject({ internal: true });
    expect(h.posted.some((message) => message.type === 'userPrompt')).toBe(false);
  });

  it('keeps internal notices separate from user tells added during evaluation', async () => {
    const h = harness();
    vi.mocked(h.deps.evaluateAfterTurn).mockImplementationOnce(async () => {
      h.midTurnInbox.add('conv-1', { id: 'user-tell', text: 'also check the logs' });
      h.midTurnInbox.add('conv-1', {
        id: 'background-exit',
        text: '[Forge notice] background job finished',
        internal: true,
      });
      return undefined;
    });

    await h.pipeline.send('start');

    expect(h.runTurn).toHaveBeenCalledTimes(3);
    expect(h.runTurn.mock.calls[1]?.[2]).toBe('also check the logs');
    expect(h.runTurn.mock.calls[2]?.[2]).toBe('[Forge notice] background job finished');
    expect(h.runTurn.mock.calls[2]?.[4]).toMatchObject({ internal: true });
    expect(h.posted).toContainEqual(
      expect.objectContaining({
        type: 'userPrompt',
        text: 'also check the logs',
        conversationId: 'conv-1',
      }),
    );
    expect(
      h.posted.some(
        (message) => message.type === 'userPrompt' && message.text.includes('[Forge notice]'),
      ),
    ).toBe(false);
  });

  it('runs a tell added during evaluation when there is no continuation', async () => {
    const h = harness();
    vi.mocked(h.deps.evaluateAfterTurn).mockImplementationOnce(async () => {
      h.midTurnInbox.add('conv-1', { id: 'tell-during-evaluation', text: 'finish this too' });
      return undefined;
    });

    await h.pipeline.send('start');

    expect(h.runTurn).toHaveBeenCalledTimes(2);
    expect(h.runTurn.mock.calls[1]?.[2]).toBe('finish this too');
    expect(h.posted).toContainEqual(
      expect.objectContaining({
        type: 'userPrompt',
        text: 'finish this too',
        conversationId: 'conv-1',
      }),
    );
    expect(h.midTurnInbox.takeUndelivered('conv-1')).toEqual([]);
  });

  it('returns undelivered tells to the composer when the turn is stopped', async () => {
    const h = harness();
    h.runTurn.mockResolvedValueOnce({ kind: 'cancelled', finalText: '' });
    h.midTurnInbox.add('conv-1', { id: 'tell-1', text: 'do this after all' });

    await h.pipeline.send('start');

    expect(h.runTurn).toHaveBeenCalledOnce();
    expect(h.posted).toContainEqual({
      type: 'setInput',
      text: 'do this after all',
      conversationId: 'conv-1',
    });
    expect(h.midTurnInbox.takeUndelivered('conv-1')).toEqual([]);
  });

  it('keeps an internal tell after Stop and delivers it on the next send without tool rounds', async () => {
    const h = harness();
    h.runTurn.mockResolvedValueOnce({ kind: 'cancelled', finalText: '' });
    h.midTurnInbox.add('conv-1', {
      id: 'notice',
      text: 'background job finished',
      internal: true,
    });

    await h.pipeline.send('start');

    expect(h.posted.some((message) => message.type === 'setInput')).toBe(false);
    await h.pipeline.send('continue');

    expect(h.runTurn).toHaveBeenCalledTimes(3);
    expect(h.runTurn.mock.calls[2]?.[2]).toBe('background job finished');
    expect(h.runTurn.mock.calls[2]?.[4]).toMatchObject({ internal: true });
  });

  it('keeps a chat-delivered tell after Stop and never puts it in the composer', async () => {
    const h = harness();
    h.runTurn.mockResolvedValueOnce({ kind: 'interrupted', finalText: '' });
    h.midTurnInbox.add('conv-1', {
      id: 'chat-tell',
      text: 'worker update',
      origin: { kind: 'chat' },
    });

    await h.pipeline.send('start');

    expect(h.posted.some((message) => message.type === 'setInput')).toBe(false);
    await h.pipeline.send('continue');

    expect(h.runTurn).toHaveBeenCalledTimes(3);
    expect(h.runTurn.mock.calls[2]?.[2]).toBe('worker update');
  });

  it('runs a "Send now" tell as the next turn after the interrupt it caused', async () => {
    const h = harness();
    h.runTurn.mockResolvedValueOnce({ kind: 'interrupted', finalText: '' });
    h.midTurnInbox.add('conv-1', { id: 'tell-0', text: 'and the docs' });
    h.midTurnInbox.add('conv-1', { id: 'tell-1', text: 'fix the test first' });
    expect(h.midTurnInbox.markSendNow('conv-1', 'tell-1')).toBe(true);

    await h.pipeline.send('start');

    expect(h.runTurn).toHaveBeenCalledTimes(2);
    // Queued with it, so it travels with it, in the order they were typed.
    expect(h.runTurn.mock.calls[1]?.[2]).toBe('and the docs\n\nfix the test first');
    expect(h.posted.some((msg) => msg.type === 'setInput')).toBe(false);
    expect(h.posted).toContainEqual(
      expect.objectContaining({
        type: 'userPrompt',
        text: 'and the docs\n\nfix the test first',
        conversationId: 'conv-1',
      }),
    );
  });

  it('runs a "Send now" tell ahead of an agent reply queued behind it', async () => {
    const h = harness();
    h.runTurn.mockResolvedValueOnce({ kind: 'interrupted', finalText: '' });
    h.midTurnInbox.add('conv-1', {
      id: 'reply',
      text: 'Claude replied',
      origin: { kind: 'chat' },
    });
    h.midTurnInbox.add('conv-1', { id: 'tell-1', text: 'stop, do not fix' });
    h.midTurnInbox.markSendNow('conv-1', 'tell-1');

    await h.pipeline.send('start');

    expect(h.runTurn.mock.calls[1]?.[2]).toBe('stop, do not fix');
    expect(h.runTurn.mock.calls[2]?.[2]).toBe('Claude replied');
  });

  it('lets Stop win over "Send now": a cancelled turn hands the tell back', async () => {
    const h = harness();
    h.runTurn.mockResolvedValueOnce({ kind: 'cancelled', finalText: '' });
    h.midTurnInbox.add('conv-1', { id: 'tell-1', text: 'fix the test first' });
    h.midTurnInbox.markSendNow('conv-1', 'tell-1');

    await h.pipeline.send('start');

    expect(h.runTurn).toHaveBeenCalledOnce();
    expect(h.posted).toContainEqual({
      type: 'setInput',
      text: 'fix the test first',
      conversationId: 'conv-1',
    });
  });

  it('pins the full selection including @profile on the conversation', async () => {
    const h = harness({
      config: {
        active_model: 'qwen@fast',
        models: [{ name: 'qwen' }],
        profiles: { fast: { sampling: { temperature: 0.1 } } },
      } as Partial<ForgeConfig>,
    });
    await h.pipeline.send('hello');

    // Not the base name: a tab switch has to restore the profile too (F6).
    expect(h.conv.active_model).toBe('qwen@fast');
  });

  it('cancels the chat coalesced transcript save before the turn-end full save', async () => {
    const h = harness();
    await h.pipeline.send('hello');
    expect(h.coverTranscriptSave).toHaveBeenCalledExactlyOnceWith('conv-1');
    expect(h.persistSession).toHaveBeenCalledOnce();
    expect(h.coverTranscriptSave.mock.invocationCallOrder[0]).toBeLessThan(
      h.persistSession.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it('still refreshes and persists when the turn throws', async () => {
    const h = harness();
    h.runTurn.mockRejectedValue(new Error('backend died'));
    h.midTurnInbox.add('conv-1', { id: 'typed', text: 'typed words' });
    h.midTurnInbox.add('conv-1', {
      id: 'notice',
      text: 'background exit',
      internal: true,
    });
    h.midTurnInbox.add('conv-1', {
      id: 'chat',
      text: 'another chat message',
      origin: { kind: 'chat' },
    });

    await expect(h.pipeline.send('hello')).rejects.toThrow('backend died');
    expect(h.deps.persistSession).toHaveBeenCalledOnce();
    expect(h.deps.postSessionSync).toHaveBeenCalledOnce();
    expect(h.deps.evaluateAfterTurn).not.toHaveBeenCalled();
    expect(h.posted).toContainEqual({
      type: 'setInput',
      text: 'typed words',
      conversationId: 'conv-1',
    });
    expect(h.midTurnInbox.takeUndelivered('conv-1')).toMatchObject([
      { id: 'notice', text: 'background exit', internal: true },
      { id: 'chat', text: 'another chat message', origin: { kind: 'chat' } },
    ]);
  });

  it('does not run a send whose chat closed while its attachments were saving', async () => {
    const h = harness();
    let saved = (): void => {};
    h.deps.attachmentStore = {
      save: () => new Promise((resolve) => (saved = () => resolve({ refs: [], failures: [] }))),
    } as unknown as SendPipelineDeps['attachmentStore'];
    const file = { name: 'notes.txt', mediaType: 'text/plain', data: 'hi' };
    const sent = h.pipeline.send('look', [file], 'conv-1');
    await vi.waitFor(() => expect(h.requestChains.isReserved('conv-1')).toBe(true));
    // What ConversationTabs.close does before it stops the (not yet running) turn.
    h.requestChains.invalidateConversation('conv-1');
    saved();
    expect((await sent).kind).toBe('cancelled');
    expect(h.runTurn).not.toHaveBeenCalled();
  });

  it('does not run a send whose chat closed during the admission check', async () => {
    const h = harness();
    h.deps.evaluateAtAdmission = async () => {
      h.requestChains.invalidateConversation('conv-1');
      return { kind: 'proceed' };
    };
    expect((await h.pipeline.send('hello', undefined, 'conv-1')).kind).toBe('cancelled');
    expect(h.runTurn).not.toHaveBeenCalled();
  });

  it('Stop during the admission check ends the send before the turn (U12-01)', async () => {
    const h = harness();
    h.deps.evaluateAtAdmission = async () => {
      h.requestChains.markCancelling('conv-1');
      return { kind: 'proceed' };
    };
    expect((await h.pipeline.send('hello', undefined, 'conv-1')).kind).toBe('cancelled');
    expect(h.runTurn).not.toHaveBeenCalled();
    // The prompt never reached the transcript, so it goes back to the input.
    expect(h.posted).toContainEqual({ type: 'setInput', text: 'hello', conversationId: 'conv-1' });
    expect(h.posted).toContainEqual({
      type: 'done',
      finishReason: 'cancelled',
      conversationId: 'conv-1',
    });
  });

  it('only writes a session log for a conversation that has messages', async () => {
    const h = harness();
    await h.pipeline.send('hello');
    expect(flush).not.toHaveBeenCalled();

    h.conv.messages.push({ role: 'user', content: 'hello' });
    await h.pipeline.send('again');
    expect(flush).toHaveBeenCalledOnce();
  });
});

describe('SendPipeline.submitExternal', () => {
  beforeEach(() => vi.clearAllMocks());

  it('throws rather than posting, because the caller is code', async () => {
    const h = harness({ streaming: true });

    await expect(h.pipeline.submitExternal('hello')).rejects.toThrow('still generating');
    expect(errors(h.posted)).toEqual([]);
    expect(h.runTurn).not.toHaveBeenCalled();
  });

  it('throws if still streaming after the wait', async () => {
    const h = harness({ streaming: true, cancellationPending: true, streamingAfterWait: true });

    await expect(h.pipeline.submitExternal('hello')).rejects.toThrow(
      'Cancel it before sending again',
    );
  });

  it('reveals the sidebar and sends', async () => {
    const h = harness();
    await h.pipeline.submitExternal('hello');

    expect(h.runTurn).toHaveBeenCalledOnce();
  });
});

describe('SendPipeline guard errors address their own conversation', () => {
  // The webview resolves an unaddressed message against the ACTIVE tab, and its
  // ERROR action clears that tab's streaming state. An unaddressed refusal for a
  // background conversation therefore hid the Stop button on the tab the user
  // was looking at, while the real conversation kept streaming uncancellable.
  it('names the conversation when refusing a send that is still generating', async () => {
    const { pipeline, posted } = harness({ streaming: true });
    await pipeline.send('hello', undefined, 'conv-1');
    const errors = posted.filter((m) => m.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ conversationId: 'conv-1' });
  });

  it('names the conversation when no model is selected', async () => {
    const { pipeline, posted } = harness({ config: { active_model: undefined } });
    await pipeline.send('hello', undefined, 'conv-1');
    const errors = posted.filter((m) => m.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ conversationId: 'conv-1' });
  });
});
