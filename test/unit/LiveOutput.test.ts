import { describe, expect, it } from 'vitest';
import { createLiveOutput } from '../../src/monitor/liveOutput';
import type { RequestOutputEvent } from '../../src/sessions/requestStats';
import { CHARS_PER_TOKEN } from '../../src/util/contextBudget';

/** A clock the test moves by hand: no real time passes. */
function clock(start = 0) {
  let at = start;
  return {
    now: () => at,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

function output(request: symbol, model: string, chars: number): RequestOutputEvent {
  return { request, model, chars, done: false };
}

function end(request: symbol, model: string): RequestOutputEvent {
  return { request, model, chars: 0, done: true };
}

describe('live output speed', () => {
  it('reads a running request as its streamed characters over the window, in estimated tokens', () => {
    const t = clock();
    const live = createLiveOutput(t.now);
    const request = Symbol('r1');
    live.record(output(request, 'or-model', 310));
    t.advance(1000);
    live.record(output(request, 'or-model', 310));
    // Two seconds into the request, so the span is 2 s; both chunks are in the window.
    t.advance(1000);
    const speed = live.speed('or-model');
    expect(speed?.running).toBe(1);
    expect(speed?.tokPerSec).toBeCloseTo(620 / CHARS_PER_TOKEN / 2, 6);
    expect(speed?.generated).toBe(Math.round(620 / CHARS_PER_TOKEN));
  });

  it('divides by at least one second, so the first burst does not read huge', () => {
    const t = clock();
    const live = createLiveOutput(t.now);
    live.record(output(Symbol('r1'), 'or-model', 310));
    expect(live.speed('or-model')?.tokPerSec).toBeCloseTo(310 / CHARS_PER_TOKEN, 6);
  });

  it('adds the speeds of parallel requests on one model', () => {
    const t = clock();
    const live = createLiveOutput(t.now);
    const a = Symbol('a');
    const b = Symbol('b');
    live.record(output(a, 'or-model', 310));
    live.record(output(b, 'or-model', 620));
    const speed = live.speed('or-model');
    expect(speed?.running).toBe(2);
    expect(speed?.tokPerSec).toBeCloseTo((310 + 620) / CHARS_PER_TOKEN, 6);
  });

  it('keeps the other models apart', () => {
    const t = clock();
    const live = createLiveOutput(t.now);
    live.record(output(Symbol('a'), 'or-model', 310));
    expect(live.speed('other-model')).toBeUndefined();
  });

  it('drops a request the moment it ends', () => {
    const t = clock();
    const live = createLiveOutput(t.now);
    const request = Symbol('r1');
    live.record(output(request, 'or-model', 310));
    expect(live.speed('or-model')).toBeDefined();
    live.record(end(request, 'or-model'));
    expect(live.speed('or-model')).toBeUndefined();
  });

  it('is undefined once the output has been silent beyond the 3 s window', () => {
    const t = clock();
    const live = createLiveOutput(t.now);
    live.record(output(Symbol('r1'), 'or-model', 310));
    t.advance(2999);
    expect(live.speed('or-model')).toBeDefined();
    t.advance(2);
    expect(live.speed('or-model')).toBeUndefined();
  });

  it('drops a request that never reports its end after 60 s of silence', () => {
    const t = clock();
    const live = createLiveOutput(t.now);
    const request = Symbol('r1');
    live.record(output(request, 'or-model', 310));
    t.advance(60_001);
    live.record(output(Symbol('other'), 'other-model', 1));
    expect(live.speed('or-model')).toBeUndefined();
  });

  it('keeps the last output time of a model after its request ends', () => {
    const t = clock();
    const live = createLiveOutput(t.now);
    const request = Symbol('r1');
    expect(live.lastOutputAt('or-model')).toBeUndefined();
    t.advance(500);
    live.record(output(request, 'or-model', 310));
    live.record(end(request, 'or-model'));
    t.advance(5000);
    expect(live.speed('or-model')).toBeUndefined();
    expect(live.lastOutputAt('or-model')).toBe(500);
  });

  it('reset forgets every request and every output time', () => {
    const t = clock();
    const live = createLiveOutput(t.now);
    live.record(output(Symbol('r1'), 'or-model', 310));
    live.reset();
    expect(live.speed('or-model')).toBeUndefined();
    expect(live.lastOutputAt('or-model')).toBeUndefined();
  });
});
