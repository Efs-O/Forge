import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeRemoteChannel } from '../support/FakeRemoteChannel';
import { RemoteAgentProgress } from '../../src/remote/RemoteAgentProgress';
import { logger } from '../../src/util/logger';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Every edit fails while `failing` is set; a landed edit goes to the fake channel. */
function rig() {
  const channel = new FakeRemoteChannel();
  const edit = channel.editMessage!.bind(channel);
  const state: { failing: boolean; gate?: Promise<void> } = { failing: false };
  channel.editMessage = async (chatId, messageId, text, options) => {
    if (state.gate) await state.gate;
    if (state.failing) throw new Error('fetch failed');
    return edit(chatId, messageId, text, options);
  };
  const onError = vi.fn();
  const progress = new RemoteAgentProgress({
    channel,
    signal: new AbortController().signal,
    canDeliver: () => true,
    maxMessageChars: 3_900,
    editIntervalMs: 1_000,
    onError,
    clockIntervalMs: 60_000_000,
  });
  progress.begin('c1', 'chat-a', 'message-1');
  progress.begin('c2', 'chat-b', 'message-2');
  return { channel, progress, onError, state };
}

/** One word for the conversation, then one refresh interval: one edit attempt. */
async function attempt(progress: RemoteAgentProgress, conversationId: string, word: string) {
  progress.handle({ conversationId, kind: 'commentary', text: `${word}. ` });
  await vi.advanceTimersByTimeAsync(1_000);
}

describe('RemoteAgentProgress edit-failure notice', () => {
  it('stays quiet for one or two edit failures in a row', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { progress, onError, state } = rig();

    state.failing = true;
    await attempt(progress, 'c1', 'one');
    await attempt(progress, 'c1', 'two');

    expect(onError).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('notices exactly once when three edits fail in a row', async () => {
    vi.useFakeTimers();
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { progress, onError, state } = rig();

    state.failing = true;
    await attempt(progress, 'c1', 'one');
    await attempt(progress, 'c1', 'two');
    await attempt(progress, 'c1', 'three');

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toContain('3 times in a row');
    expect(onError.mock.calls[0]?.[0]).toContain('fetch failed');
  });

  it('resets the streak when an edit lands', async () => {
    vi.useFakeTimers();
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { progress, onError, state } = rig();

    state.failing = true;
    await attempt(progress, 'c1', 'one');
    await attempt(progress, 'c1', 'two');
    state.failing = false;
    await attempt(progress, 'c1', 'three');
    state.failing = true;
    await attempt(progress, 'c1', 'four');
    await attempt(progress, 'c1', 'five');

    expect(onError).not.toHaveBeenCalled();
  });

  it('does not repeat the notice for a fourth or fifth failure in the same streak', async () => {
    vi.useFakeTimers();
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { progress, onError, state } = rig();

    state.failing = true;
    for (const word of ['one', 'two', 'three', 'four', 'five']) {
      await attempt(progress, 'c1', word);
    }

    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('keeps streaks separate for two conversations streaming at once', async () => {
    vi.useFakeTimers();
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { progress, onError, state } = rig();

    state.failing = true;
    await attempt(progress, 'c1', 'one');
    await attempt(progress, 'c2', 'alpha');
    await attempt(progress, 'c1', 'two');
    await attempt(progress, 'c2', 'beta');

    expect(onError).not.toHaveBeenCalled();

    await attempt(progress, 'c1', 'three');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('notices a single failed final edit at finish immediately, not after three', async () => {
    vi.useFakeTimers();
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { progress, onError, state } = rig();

    state.failing = true;
    await attempt(progress, 'c1', 'one');
    expect(onError).not.toHaveBeenCalled();

    await progress.finish('c1', 'Forge: completed.');

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith('Forge remote progress update failed: fetch failed');
  });

  it('does not notice a live failure that lands after its turn was replaced', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { progress, onError, state } = rig();

    state.failing = true;
    await attempt(progress, 'c1', 'one');
    await attempt(progress, 'c1', 'two');
    // The third edit is in flight when the turn is replaced; it fails afterwards.
    let release: () => void = () => undefined;
    state.gate = new Promise<void>((resolve) => (release = resolve));
    progress.handle({ conversationId: 'c1', kind: 'commentary', text: 'three. ' });
    await vi.advanceTimersByTimeAsync(1_000);
    progress.begin('c1', 'chat-a', 'message-9');
    release();

    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(3));
    expect(onError).not.toHaveBeenCalled();
  });
});
