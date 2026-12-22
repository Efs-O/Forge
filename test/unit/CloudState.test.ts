import { describe, expect, it, vi } from 'vitest';
import { CLOUD_IDLE_MS, createCloudState, type CloudDayBase } from '../../src/monitor/cloudState';
import type { RequestCapture, RequestOutcome } from '../../src/sessions/requestStats';

// Monitor criteria 1 (expiry), 5 (card numbers) and 8 (day base plus running sums).
const T0 = new Date(2026, 9, 5, 12).getTime();

function capture(
  model: string,
  outcome: RequestOutcome,
  client: { first_token_ms?: number; total_ms: number },
  usage?: unknown,
): RequestCapture {
  return {
    body: '',
    url: 'https://example.invalid/v1/chat/completions',
    model,
    sentAtMs: T0,
    stats: { outcome, usage, client: { ...client, chunks: 1 } },
  };
}

function makeState(clock: { now: number }, base: CloudDayBase = { requests: 0, cost_usd: null }) {
  const readDayBase = vi.fn(() => base);
  const state = createCloudState({
    now: () => clock.now,
    dayOf: (epochMs: number) => new Date(epochMs).toDateString(),
    readDayBase,
  });
  return { state, readDayBase };
}

const usage = (prompt: number, completion: number, cached?: number, extra: object = {}) => ({
  prompt_tokens: prompt,
  completion_tokens: completion,
  ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }),
  ...extra,
});

describe('cloud state: card numbers', () => {
  it('computes last and last-10 averages from ok captures only, with nulls where unreported', () => {
    const clock = { now: T0 };
    const { state } = makeState(clock, { requests: 4, cost_usd: 0.5 });
    // 1: tok/s 50 (50 tokens over 1 s after the first token), TTFT 500, reuse 40%, reasoning 10, cost 0.02
    expect(
      state.record(
        capture(
          'or-model',
          'ok',
          { first_token_ms: 500, total_ms: 1500 },
          usage(100, 50, 40, {
            completion_tokens_details: { reasoning_tokens: 10 },
            cost: 0.02,
          }),
        ),
      ),
    ).toBe(true);
    // 2: an error is not counted and leaves no sample
    expect(state.record(capture('or-model', 'error', { total_ms: 900 }, usage(1, 1)))).toBe(false);
    // 3: tok/s 30 (30 tokens over 1 s), TTFT 100, reuse 0%, no reasoning, no cost
    clock.now += 1_000;
    state.record(
      capture('or-model', 'ok', { first_token_ms: 100, total_ms: 1100 }, usage(200, 30, 0)),
    );
    // 4: total equals first token, so no tok/s; TTFT 800; no usage at all, so no reuse
    clock.now += 1_000;
    state.record(capture('or-model', 'ok', { first_token_ms: 800, total_ms: 800 }));

    const block = state.block('or-model', 'openrouter', 2);
    expect(block).toBeDefined();
    if (!block) return;
    expect(block.tokS).toEqual({ last: null, avg10: 40 });
    expect(block.ttftMs.last).toBe(800);
    expect(block.ttftMs.avg10).toBeCloseTo(1400 / 3, 6);
    expect(block.reusePct).toEqual({ last: null, avg10: 20 });
    expect(block.reasoningTokens).toEqual({ last: null });
    expect(block.costUsd).toEqual({ last: null, today: 0.5 + 0.02 });
    expect(block.requestsToday).toBe(4 + 3);
    expect(block.chatsRunning).toBe(2);
    expect(block.provider).toBe('openrouter');
  });

  it('reads the newest reasoning and cost from the last request, not an average', () => {
    const clock = { now: T0 };
    const { state } = makeState(clock);
    state.record(
      capture(
        'm',
        'ok',
        { first_token_ms: 10, total_ms: 1010 },
        usage(5, 20, undefined, { cost: 0.3 }),
      ),
    );
    clock.now += 1;
    state.record(
      capture(
        'm',
        'ok',
        { first_token_ms: 10, total_ms: 2010 },
        usage(5, 20, undefined, { cost: 0.1, completion_tokens_details: { reasoning_tokens: 7 } }),
      ),
    );
    const block = state.block('m', 'openai', 0);
    expect(block?.reasoningTokens.last).toBe(7);
    expect(block?.costUsd.last).toBe(0.1);
    expect(block?.costUsd.today).toBeCloseTo(0.4, 10);
  });
});

describe('cloud state: expiry, clear and the day base', () => {
  it('drops an entry after 15 idle minutes and reports the earliest expiry', () => {
    const clock = { now: T0 };
    const { state } = makeState(clock);
    state.record(capture('m', 'ok', { total_ms: 100 }));
    expect(state.liveModels()).toEqual(['m']);
    expect(state.nextExpiryAt()).toBe(T0 + CLOUD_IDLE_MS);
    clock.now = T0 + CLOUD_IDLE_MS - 1;
    expect(state.liveModels()).toEqual(['m']);
    clock.now = T0 + CLOUD_IDLE_MS;
    expect(state.liveModels()).toEqual([]);
    expect(state.block('m', 'openai', 0)).toBeUndefined();
    expect(state.nextExpiryAt()).toBeUndefined();
  });

  it('restarts the window and the running sums on clear, keeping the log base', () => {
    const clock = { now: T0 };
    const { state } = makeState(clock, { requests: 3, cost_usd: 1 });
    state.record(
      capture('m', 'ok', { first_token_ms: 10, total_ms: 1010 }, usage(1, 10, 0, { cost: 0.5 })),
    );
    state.clear('m');
    const block = state.block('m', 'openai', 0);
    expect(block?.tokS).toEqual({ last: null, avg10: null });
    expect(block?.requestsToday).toBe(3);
    expect(block?.costUsd.today).toBe(1);
  });

  it('re-reads the log base when the day rolls over, and starts the running sums again', () => {
    const clock = { now: T0 };
    const { state, readDayBase } = makeState(clock, { requests: 2, cost_usd: 0.2 });
    state.record(capture('m', 'ok', { total_ms: 100 }, usage(1, 1, undefined, { cost: 0.1 })));
    expect(readDayBase).toHaveBeenCalledTimes(1);
    expect(state.block('m', 'openai', 0)?.requestsToday).toBe(3);
    clock.now = T0 + 24 * 60 * 60_000;
    readDayBase.mockReturnValue({ requests: 0, cost_usd: null });
    // The entry is 24 h old, so it has expired; a new request starts a new entry on the new day.
    state.record(capture('m', 'ok', { total_ms: 100 }));
    expect(state.block('m', 'openai', 0)?.requestsToday).toBe(1);
    expect(state.block('m', 'openai', 0)?.costUsd.today).toBeNull();
  });
});

describe('cloud state: picker order', () => {
  it('lists live models newest successful request first', () => {
    const clock = { now: T0 };
    const { state } = makeState(clock);
    state.record(capture('older', 'ok', { total_ms: 100 }));
    clock.now = T0 + 1_000;
    state.record(capture('newer', 'ok', { total_ms: 100 }));
    clock.now = T0 + 2_000;
    state.record(capture('older', 'ok', { total_ms: 100 }));
    expect(state.liveModels()).toEqual(['older', 'newer']);
  });
});
