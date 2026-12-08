import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ProgressLocation,
  fireWindowFocus,
  progressNotices,
  rejectNextProgressNotice,
  window,
  windowStateListenerCount,
  type FakeProgressNotice,
} from '../support/vscode';
import {
  TRANSIENT_NOTICE_MS,
  showTransientNotice,
  type TransientNotice,
} from '../../src/vscode/transientNotice';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  // The fake window is the one every test in this file shares: a test that
  // unfocused it has to hand it back focused, or the next one starts unfocused
  // without meaning to.
  window.state.focused = true;
});

/** The notice the fake recorded at `index`, or a thrown failure: a test that
 *  cannot see the notice it raised has nothing to assert. */
function noticeAt(index: number): FakeProgressNotice {
  const notice = progressNotices[index];
  if (!notice) throw new Error(`withProgress was never called for notice ${index}`);
  return notice;
}

/** The notice `showTransientNotice` just opened. */
function lastNotice(): FakeProgressNotice {
  return noticeAt(progressNotices.length - 1);
}

/** Notices still on screen among those opened since `mark`. The fake keeps
 *  every notice this file has opened and has no reset hook, so a count is
 *  always taken against a mark, never against the whole list. */
function pendingSince(mark: number): FakeProgressNotice[] {
  return progressNotices.slice(mark).filter((notice) => notice.pending);
}

/** What every ending has to leave behind: the task settled, `closed` settled,
 *  and no window-state listener still registered. */
async function expectGone(
  notice: TransientNotice,
  widget: FakeProgressNotice,
  listenersBefore: number,
): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  expect(widget.pending).toBe(false);
  await expect(notice.closed).resolves.toBeUndefined();
  expect(windowStateListenerCount()).toBe(listenersBefore);
}

describe('showTransientNotice', () => {
  it('opens through withProgress as a cancellable notification carrying the text', async () => {
    const listenersBefore = windowStateListenerCount();
    const mark = progressNotices.length;
    const notice = showTransientNotice('Forge chat finished');
    expect(progressNotices.slice(mark)).toHaveLength(1);
    expect(lastNotice().options).toEqual({
      location: ProgressLocation.Notification,
      title: 'Forge chat finished',
      cancellable: true,
    });
    notice.dispose();
    await expectGone(notice, lastNotice(), listenersBefore);
  });

  it('raised focused, it is still there at 9 999 ms and gone at 10 000', async () => {
    const listenersBefore = windowStateListenerCount();
    const mark = progressNotices.length;
    const notice = showTransientNotice('focused at raise');
    await vi.advanceTimersByTimeAsync(TRANSIENT_NOTICE_MS - 1);
    expect(pendingSince(mark)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pendingSince(mark)).toHaveLength(0);
    await expectGone(notice, lastNotice(), listenersBefore);
  });

  it('raised unfocused, it waits out 60 s and then counts 10 s from the moment focus arrives', async () => {
    const listenersBefore = windowStateListenerCount();
    fireWindowFocus(false);
    const mark = progressNotices.length;
    const notice = showTransientNotice('unfocused at raise');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pendingSince(mark)).toHaveLength(1);
    fireWindowFocus(true);
    await vi.advanceTimersByTimeAsync(TRANSIENT_NOTICE_MS - 1);
    expect(pendingSince(mark)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pendingSince(mark)).toHaveLength(0);
    await expectGone(notice, lastNotice(), listenersBefore);
  });

  it('focus lost at 5 000 ms and regained: still there at 14 999, gone at 15 000', async () => {
    const listenersBefore = windowStateListenerCount();
    const mark = progressNotices.length;
    const notice = showTransientNotice('focus lost mid-flight');
    await vi.advanceTimersByTimeAsync(5_000);
    fireWindowFocus(false);
    fireWindowFocus(true);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(pendingSince(mark)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pendingSince(mark)).toHaveLength(0);
    await expectGone(notice, lastNotice(), listenersBefore);
  });

  it('dispose() takes it away at once', async () => {
    const listenersBefore = windowStateListenerCount();
    const mark = progressNotices.length;
    const notice = showTransientNotice('disposed');
    notice.dispose();
    await expectGone(notice, lastNotice(), listenersBefore);
    expect(pendingSince(mark)).toHaveLength(0);
  });

  it("the owner's X takes it away at once", async () => {
    const listenersBefore = windowStateListenerCount();
    const notice = showTransientNotice('cancelled');
    lastNotice().cancel();
    await expectGone(notice, lastNotice(), listenersBefore);
  });

  it('a withProgress that rejects still settles closed, timer and listener gone', async () => {
    const listenersBefore = windowStateListenerCount();
    const timersBefore = vi.getTimerCount();
    const mark = progressNotices.length;
    rejectNextProgressNotice(new Error('the notification could not be shown'));
    const notice = showTransientNotice('rejected progress');
    // Raised as usual first: the listener is registered and the 10 s timer is
    // already running when the promise comes back rejected.
    expect(windowStateListenerCount()).toBe(listenersBefore + 1);
    expect(vi.getTimerCount()).toBe(timersBefore + 1);
    await expect(notice.closed).resolves.toBeUndefined();
    expect(windowStateListenerCount()).toBe(listenersBefore);
    expect(vi.getTimerCount()).toBe(timersBefore);
    expect(pendingSince(mark)).toHaveLength(0);
    // Nothing is left to fire: a long advance changes nothing further, and a
    // late dispose() is still safe.
    await vi.advanceTimersByTimeAsync(TRANSIENT_NOTICE_MS);
    expect(pendingSince(mark)).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(timersBefore);
    expect(() => notice.dispose()).not.toThrow();
  });

  it('dispose() twice does not throw', () => {
    const notice = showTransientNotice('disposed twice');
    notice.dispose();
    expect(() => notice.dispose()).not.toThrow();
  });

  it('two notices at once are independent', async () => {
    const listenersBefore = windowStateListenerCount();
    const mark = progressNotices.length;
    const first = showTransientNotice('first');
    const second = showTransientNotice('second');
    expect(pendingSince(mark)).toHaveLength(2);
    expect(windowStateListenerCount()).toBe(listenersBefore + 2);
    first.dispose();
    await expectGone(first, noticeAt(mark), listenersBefore + 1);
    expect(pendingSince(mark)).toHaveLength(1);
    second.dispose();
    await expectGone(second, noticeAt(mark + 1), listenersBefore);
  });
});
