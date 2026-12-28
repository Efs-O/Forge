/**
 * The request ring's per-model Clear (F4): one model's Clear hides that model's rows and
 * restarts its totals, and leaves every other model's rows as they were.
 */
import { describe, expect, it } from 'vitest';
import { createRequestRing } from '../../src/monitor/monitorRequestRing';
import type { RequestCapture } from '../../src/sessions/requestStats';

const BASE_MS = 1_795_519_000_000;

function capture(model: string, sentAtMs: number): RequestCapture {
  return {
    body: '{}',
    url: '/v1/chat/completions',
    model,
    sentAtMs,
    stats: {
      outcome: 'ok',
      finishReason: 'stop',
      usage: { prompt_tokens: 100, completion_tokens: 20 },
      timings: { prompt_n: 100, prompt_ms: 50, predicted_n: 20, predicted_ms: 200 },
      client: { ttfb_ms: 10, first_token_ms: 60, total_ms: 300, chunks: 20 },
    },
  };
}

describe('monitorRequestRing: per-model Clear', () => {
  it('clearing model A keeps model B rows and marks only A', () => {
    let clock = BASE_MS;
    const ring = createRequestRing(10, () => clock);
    ring.record(capture('A', BASE_MS + 1000));
    ring.record(capture('B', BASE_MS + 2000));

    clock = BASE_MS + 5000;
    ring.reset('A');

    expect(ring.rows('A')).toEqual([]);
    expect(ring.kept('A')).toBe(0);
    expect(ring.rows('B')).toHaveLength(1);
    expect(ring.kept('B')).toBe(1);
    // Without a model name every kept row is still there: a Clear hides, it does not delete.
    expect(ring.rows()).toHaveLength(2);

    expect(ring.wasReset('A')).toBe(true);
    expect(ring.wasReset('B')).toBe(false);
    expect(ring.wasReset()).toBe(false);
  });

  it("A's totals start at the reset time; B's keep the ring's open time", () => {
    let clock = BASE_MS;
    const ring = createRequestRing(10, () => clock);
    ring.record(capture('A', BASE_MS + 1000));
    ring.record(capture('B', BASE_MS + 2000));

    clock = BASE_MS + 5000;
    ring.reset('A');

    expect(ring.totals('A')).toMatchObject({ since: (BASE_MS + 5000) / 1000, requests: 0 });
    expect(ring.totals('B')).toMatchObject({ since: BASE_MS / 1000, requests: 1 });
  });

  it('a row added to A after its reset shows in A rows and totals', () => {
    let clock = BASE_MS;
    const ring = createRequestRing(10, () => clock);
    ring.record(capture('A', BASE_MS + 1000));

    clock = BASE_MS + 5000;
    ring.reset('A');
    ring.record(capture('A', BASE_MS + 6000));

    expect(ring.rows('A')).toHaveLength(1);
    expect(ring.rows('A')[0]?.time).toBe((BASE_MS + 6000) / 1000);
    expect(ring.totals('A')).toMatchObject({ since: (BASE_MS + 5000) / 1000, requests: 1 });
  });
});

describe('monitorRequestRing: finish words and paired prefill (F6, F15)', () => {
  it('a tool_calls finish stays tool_calls and counts as a completed request', () => {
    const ring = createRequestRing();
    const call: RequestCapture = {
      ...capture('A', BASE_MS + 1000),
      stats: { ...capture('A', BASE_MS).stats, finishReason: 'tool_calls' },
    };
    ring.record(call);
    expect(ring.rows('A')[0]?.finish).toBe('tool_calls');
    expect(ring.totals('A')).toMatchObject({ requests: 1, output_tokens: 20 });
  });

  it('prefill totals pair prompt tokens and prompt_ms only over rows that have prompt_ms', () => {
    const ring = createRequestRing();
    // Row A: 100 prompt tokens, 40 reused, 50 ms prompt time: counted.
    ring.record({
      ...capture('A', BASE_MS + 1000),
      stats: {
        ...capture('A', BASE_MS).stats,
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          prompt_tokens_details: { cached_tokens: 40 },
        },
        timings: { prompt_n: 60, prompt_ms: 50, cache_n: 40, predicted_n: 20, predicted_ms: 200 },
      },
    });
    // Row B: prompt tokens but no prompt_ms: its tokens must not enter the prefill average.
    ring.record({
      ...capture('A', BASE_MS + 2000),
      stats: {
        ...capture('A', BASE_MS).stats,
        usage: { prompt_tokens: 5000, completion_tokens: 20 },
        timings: { predicted_n: 20, predicted_ms: 200 },
      },
    });
    expect(ring.totals('A')).toMatchObject({
      prompt_tokens: 5100,
      prefill_tokens: 60,
      prefill_ms: 50,
    });
  });
});
