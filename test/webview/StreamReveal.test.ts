import { describe, expect, it } from 'vitest';
import {
  applyStreamRevealForAction,
  applyStreamReveals,
  dispatchWithReveal,
  StreamRevealStore,
  type RevealClock,
} from '../../webview-ui/src/streamReveal';
import { initialState, reducer } from '../../webview-ui/src/reducer';

/**
 * A clock the test drives by hand: `frame()` advances time and runs one round
 * of queued frame callbacks, so every assertion is deterministic - no sleeps,
 * no real timers.
 */
class FakeClock implements RevealClock {
  private nextId = 1;
  private readonly pending = new Map<number, (now: number) => void>();
  nowValue = 0;

  now(): number {
    return this.nowValue;
  }

  requestFrame(callback: (now: number) => void): number {
    const id = this.nextId++;
    this.pending.set(id, callback);
    return id;
  }

  cancelFrame(handle: number): void {
    this.pending.delete(handle);
  }

  pendingCount(): number {
    return this.pending.size;
  }

  /** Advances time and runs one round of the queued frames. */
  frame(stepMs = 16): void {
    this.nowValue += stepMs;
    const callbacks = [...this.pending.values()];
    this.pending.clear();
    for (const callback of callbacks) callback(this.nowValue);
  }
}

describe('stream reveal buffer', () => {
  it('reveals a burst over several frames, four characters in the first', () => {
    const clock = new FakeClock();
    const store = new StreamRevealStore(clock);
    const full = 'x'.repeat(32);
    store.enqueue('c1', 'content', full, '');

    // One arrival: the base rate is the fallback constant, and the backlog term
    // (32/8) lands on the same number - the formula's floor, exactly.
    clock.frame();
    expect(store.revealedText('c1', 'content', full)).toHaveLength(4);

    let frames = 1;
    while (store.revealedText('c1', 'content', full).length < full.length && frames < 30) {
      clock.frame();
      frames++;
    }
    // Spread over more than one frame, and bounded: the backlog term never lets
    // a 32-character burst sit longer than a handful of frames.
    expect(frames).toBeGreaterThan(1);
    expect(frames).toBeLessThanOrEqual(10);
    expect(store.revealedText('c1', 'content', full)).toBe(full);
    expect(clock.pendingCount()).toBe(0);
  });

  it('keeps a sustained stream bounded - never more than about two bursts behind', () => {
    const clock = new FakeClock();
    const store = new StreamRevealStore(clock);
    let full = '';
    let maxLagAfterWarmup = 0;
    // 40 characters every 8 frames (~5 chars/frame at 60 fps) for 200 frames.
    for (let step = 0; step < 200; step++) {
      if (step % 8 === 0) {
        const chunk = 'x'.repeat(40);
        store.enqueue('c1', 'content', chunk, '');
        full += chunk;
      }
      clock.frame();
      const lag = full.length - store.revealedText('c1', 'content', full).length;
      if (step >= 100) maxLagAfterWarmup = Math.max(maxLagAfterWarmup, lag);
    }
    // The measured arrival rate takes over once the window is full, so the
    // backlog stays near eight frames of reveal - two 40-char bursts at most.
    expect(maxLagAfterWarmup).toBeLessThanOrEqual(150);
    const shown = store.revealedText('c1', 'content', full);
    expect(shown.length).toBeGreaterThan(full.length * 0.8);
  });

  it('keeps the stored text complete while the display is behind', () => {
    const clock = new FakeClock();
    const store = new StreamRevealStore(clock);
    let state = initialState;
    const texts = ['Hello ', 'there ', 'world!'];
    for (const text of texts) {
      applyStreamRevealForAction({ type: 'TOKEN', text, convId: 'c1' }, state, store);
      state = reducer(state, { type: 'TOKEN', text, convId: 'c1' });
    }
    const messages = state.messagesById['c1'] ?? [];
    const last = messages[messages.length - 1];
    expect(last?.role).toBe('assistant');
    // The transcript the host, copy, search and export read is never delayed.
    expect(last?.content).toBe('Hello there world!');
    expect(store.revealedText('c1', 'content', last?.content ?? '')).toBe('');

    clock.frame();
    const revealed = store.revealedText('c1', 'content', last?.content ?? '');
    expect(revealed.length).toBeGreaterThan(0);
    expect(revealed.length).toBeLessThan(texts.join('').length);

    // The display clone carries the prefix; its stored `content` stays full.
    const rows = applyStreamReveals(messages, 'c1', store);
    const clone = rows[rows.length - 1];
    expect(clone.content).toBe('Hello there world!');
    expect(clone.revealedContent).toBe(revealed);

    // Once everything is revealed the transform returns the same array.
    for (let frames = 0; frames < 10; frames++) clock.frame();
    expect(store.revealedText('c1', 'content', last?.content ?? '')).toBe('Hello there world!');
    expect(applyStreamReveals(messages, 'c1', store)).toBe(messages);
  });

  it('flushes at once when the turn ends, and only for that conversation', () => {
    const clock = new FakeClock();
    const store = new StreamRevealStore(clock);
    store.enqueue('c1', 'content', 'first words', '');
    store.enqueue('c2', 'content', 'other chat', '');
    clock.frame();

    applyStreamRevealForAction({ type: 'DONE', convId: 'c1' }, initialState, store);
    expect(store.revealedText('c1', 'content', 'first words')).toBe('first words');
    // The other conversation keeps its queue.
    expect(store.revealedText('c2', 'content', 'other chat').length).toBeLessThan(11);
  });

  it('flushes when a tool call starts and drops when its row lands', () => {
    const clock = new FakeClock();
    const store = new StreamRevealStore(clock);
    store.enqueue('c1', 'content', 'checking the file', '');
    clock.frame();

    applyStreamRevealForAction(
      { type: 'TOOL_CALL_PROGRESS', convId: 'c1', index: 0, toolName: 'read', tokens: 4 },
      initialState,
      store,
    );
    expect(store.revealedText('c1', 'content', 'checking the file')).toBe('checking the file');

    // The activity row lands after the bubble: the next token opens a new one,
    // so the entries drop and the fresh bubble seeds from nothing. The reveal
    // effect reads the pre-action state, exactly as App's dispatch wrapper runs
    // it: apply first, reduce second.
    const landed = reducer(initialState, {
      type: 'TOOL_ACTIVITY',
      convId: 'c1',
      toolName: 'read',
      toolCallId: 'call-1',
    });
    applyStreamRevealForAction(
      { type: 'TOOL_ACTIVITY', convId: 'c1', toolName: 'read', toolCallId: 'call-1' },
      landed,
      store,
    );
    expect(store.revealedText('c1', 'content', 'checking the file')).toBe('checking the file');

    const tokenState = reducer(landed, { type: 'TOKEN', convId: 'c1', text: 'Now reading.' });
    applyStreamRevealForAction(
      { type: 'TOKEN', convId: 'c1', text: 'Now reading.' },
      landed,
      store,
    );
    expect(store.revealedText('c1', 'content', 'Now reading.')).toBe('');
    expect(tokenState.messagesById['c1']?.at(-1)?.content).toBe('Now reading.');
  });

  it('shows text at once while the document is hidden or reduced motion is set', () => {
    const clock = new FakeClock();
    const hidden = new StreamRevealStore(clock);
    hidden.setDocumentHidden(true);
    hidden.enqueue('c1', 'content', 'burst while hidden', '');
    expect(hidden.revealedText('c1', 'content', 'burst while hidden')).toBe('burst while hidden');
    // No queue, no frames: a throttled tab would never run them.
    expect(clock.pendingCount()).toBe(0);

    const calm = new FakeClock();
    const reduced = new StreamRevealStore(calm);
    reduced.setReducedMotion(true);
    reduced.enqueue('c1', 'content', 'burst under reduced motion', '');
    expect(reduced.revealedText('c1', 'content', 'burst under reduced motion')).toBe(
      'burst under reduced motion',
    );
    expect(calm.pendingCount()).toBe(0);

    // Flushing on the way in: a queue built before the flag shows at once.
    const toggling = new FakeClock();
    const store = new StreamRevealStore(toggling);
    store.enqueue('c1', 'content', 'queued first', '');
    toggling.frame();
    expect(store.revealedText('c1', 'content', 'queued first').length).toBeLessThan(13);
    store.setDocumentHidden(true);
    expect(store.revealedText('c1', 'content', 'queued first')).toBe('queued first');
  });

  it('streams reasoning through the same buffer and seals it when the answer starts', () => {
    const clock = new FakeClock();
    const store = new StreamRevealStore(clock);
    let state = initialState;
    for (const text of ['weighing options ', 'and rules']) {
      applyStreamRevealForAction({ type: 'REASONING_TOKEN', text, convId: 'c1' }, state, store);
      state = reducer(state, { type: 'REASONING_TOKEN', text, convId: 'c1' });
      clock.nowValue += 200;
    }
    const reasoningFull = 'weighing options and rules';
    clock.frame();
    const shownReasoning = store.revealedText('c1', 'reasoning', reasoningFull);
    expect(shownReasoning.length).toBeGreaterThan(0);
    expect(shownReasoning.length).toBeLessThan(reasoningFull.length);

    // The answer token ends the reasoning row: its text shows in full at once,
    // and the content reveal starts clean on the new bubble.
    applyStreamRevealForAction({ type: 'TOKEN', text: 'The answer.', convId: 'c1' }, state, store);
    expect(store.revealedText('c1', 'reasoning', reasoningFull)).toBe(reasoningFull);
    expect(store.revealedText('c1', 'content', 'The answer.')).toBe('');
  });

  it('drops the queues when a sync replaces the messages', () => {
    const clock = new FakeClock();
    const store = new StreamRevealStore(clock);
    store.enqueue('c1', 'content', 'streamed words', '');
    clock.frame();
    applyStreamRevealForAction(
      {
        type: 'SESSION_SYNC',
        activeId: 'c1',
        tabs: [],
        history: [],
        archived: [],
        messagesById: { c1: [] },
        rowWindowById: {},
      },
      initialState,
      store,
    );
    expect(store.revealedText('c1', 'content', 'streamed words')).toBe('streamed words');
  });

  it('keeps the queue of a streaming chat that a sync leaves out of messagesById', () => {
    const clock = new FakeClock();
    const store = new StreamRevealStore(clock);
    store.enqueue('c1', 'content', 'streamed words', '');
    clock.frame();
    const before = store.revealedText('c1', 'content', 'streamed words');
    applyStreamRevealForAction(
      {
        type: 'SESSION_SYNC',
        activeId: 'c1',
        tabs: [],
        history: [],
        archived: [],
        messagesById: {},
        rowWindowById: {},
      },
      initialState,
      store,
    );
    expect(store.revealedText('c1', 'content', 'streamed words')).toBe(before);
    expect(before).not.toBe('streamed words');
  });

  it('advances the running state ref across two batched dispatches in one tick', () => {
    const clock = new FakeClock();
    const store = new StreamRevealStore(clock);
    const stateRef = { current: initialState };
    let dispatchedCount = 0;
    const rawDispatch = () => {
      dispatchedCount++;
    };

    // Two dispatches in the same tick (no React re-render between them):
    // 1) SESSION_SYNC populates an existing assistant prefix 'Hello '
    // 2) TOKEN appends 'world!' - it must seed from 'Hello ', not ''.
    dispatchWithReveal(
      stateRef,
      rawDispatch,
      {
        type: 'SESSION_SYNC',
        activeId: 'c1',
        tabs: [],
        history: [],
        archived: [],
        messagesById: { c1: [{ role: 'assistant', content: 'Hello ' }] },
        rowWindowById: {},
      },
      store,
    );
    dispatchWithReveal(
      stateRef,
      rawDispatch,
      { type: 'TOKEN', text: 'world!', convId: 'c1' },
      store,
    );

    expect(dispatchedCount).toBe(2);
    expect(store.revealedText('c1', 'content', 'Hello world!')).toBe('Hello ');
    clock.frame();
    const mid = store.revealedText('c1', 'content', 'Hello world!');
    expect(mid.startsWith('Hello ')).toBe(true);
    expect(mid.length).toBeGreaterThan('Hello '.length);
    expect(mid.length).toBeLessThan('Hello world!'.length);
    for (let i = 0; i < 10; i++) clock.frame();
    expect(store.revealedText('c1', 'content', 'Hello world!')).toBe('Hello world!');
  });
});
