import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TRANSCRIPT_SAVE_DEBOUNCE_MS,
  TRANSCRIPT_SAVE_MAX_WAIT_MS,
  TranscriptSaveCoalescer,
} from '../../src/sidebar/conversation/transcriptSaveCoalescer';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('TranscriptSaveCoalescer', () => {
  it('saves a chat once, after the debounce, for a burst of mutations', () => {
    const save = vi.fn();
    const coalescer = new TranscriptSaveCoalescer(save);
    for (let i = 0; i < 20; i++) {
      coalescer.schedule('chat-a');
      vi.advanceTimersByTime(10);
    }
    expect(save).not.toHaveBeenCalled();
    vi.advanceTimersByTime(TRANSCRIPT_SAVE_DEBOUNCE_MS);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith('chat-a');
  });

  it('a long stream still saves about once per max wait, not only at the end', () => {
    const save = vi.fn();
    const coalescer = new TranscriptSaveCoalescer(save);
    // A mutation every 100 ms, which keeps resetting the quiet-time debounce.
    for (let elapsed = 0; elapsed < 3_000; elapsed += 100) {
      coalescer.schedule('chat-a');
      vi.advanceTimersByTime(100);
    }
    expect(save.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(save.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it('never waits longer than the max wait after the first mutation', () => {
    const save = vi.fn();
    const coalescer = new TranscriptSaveCoalescer(save);
    coalescer.schedule('chat-a');
    for (let elapsed = 0; elapsed < TRANSCRIPT_SAVE_MAX_WAIT_MS; elapsed += 50) {
      vi.advanceTimersByTime(50);
      coalescer.schedule('chat-a');
    }
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('flushAll with nothing pending does not save', () => {
    const save = vi.fn();
    new TranscriptSaveCoalescer(save).flushAll();
    expect(save).not.toHaveBeenCalled();
  });

  it('flushAll cancels the pending timers, so nothing saves twice', () => {
    const save = vi.fn();
    const coalescer = new TranscriptSaveCoalescer(save);
    coalescer.schedule('chat-a');
    coalescer.flushAll();
    expect(save).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(TRANSCRIPT_SAVE_MAX_WAIT_MS * 2);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('keeps each chat on its own window', () => {
    const save = vi.fn();
    const coalescer = new TranscriptSaveCoalescer(save);
    coalescer.schedule('chat-a');
    vi.advanceTimersByTime(100);
    coalescer.schedule('chat-b');
    vi.advanceTimersByTime(TRANSCRIPT_SAVE_DEBOUNCE_MS - 100);
    expect(save.mock.calls).toEqual([['chat-a']]);
    vi.advanceTimersByTime(100);
    expect(save.mock.calls).toEqual([['chat-a'], ['chat-b']]);
  });

  it('flushAll saves every pending chat at once, for dispose', () => {
    const save = vi.fn();
    const coalescer = new TranscriptSaveCoalescer(save);
    coalescer.schedule('chat-a');
    coalescer.schedule('chat-b');
    coalescer.flushAll();
    expect(save.mock.calls.map(([id]) => id).sort()).toEqual(['chat-a', 'chat-b']);
    vi.advanceTimersByTime(TRANSCRIPT_SAVE_MAX_WAIT_MS * 2);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('a save after a flushAll starts a fresh window', () => {
    const save = vi.fn();
    const coalescer = new TranscriptSaveCoalescer(save);
    coalescer.schedule('chat-a');
    coalescer.flushAll();
    coalescer.schedule('chat-a');
    vi.advanceTimersByTime(TRANSCRIPT_SAVE_DEBOUNCE_MS);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('the save reads state at fire time, so the last save carries the latest transcript', () => {
    let transcript = 'a';
    const seen: string[] = [];
    const coalescer = new TranscriptSaveCoalescer(() => seen.push(transcript));
    coalescer.schedule('chat-a');
    transcript = 'ab';
    coalescer.schedule('chat-a');
    transcript = 'abc';
    vi.advanceTimersByTime(TRANSCRIPT_SAVE_DEBOUNCE_MS);
    expect(seen).toEqual(['abc']);
  });
});
