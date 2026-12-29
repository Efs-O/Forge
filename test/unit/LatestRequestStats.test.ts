import { describe, expect, it } from 'vitest';
import { createLatestRequestMemory } from '../../src/sessions/latestRequestStats';
import type { RequestCapture, RequestStatsInput } from '../../src/sessions/requestStats';

const MODEL = 'strata-qwen4-ista-iq3xxs-multi';
const SENT = 1_800_000_000_000;

/** A finished request as the capture bus delivers it; `predictedN` sets the generated count. */
function capture(
  sentAtMs: number,
  options: {
    predictedN?: number;
    outcome?: RequestStatsInput['outcome'];
    model?: string;
    timings?: unknown;
  } = {},
): RequestCapture {
  const predictedN = options.predictedN ?? 370;
  return {
    body: '{}',
    url: 'http://127.0.0.1:8091/v1/chat/completions',
    model: options.model ?? MODEL,
    sentAtMs,
    stats: {
      outcome: options.outcome ?? 'ok',
      finishReason: 'stop',
      client: { total_ms: 1_000, chunks: 1 },
      timings:
        'timings' in options
          ? options.timings
          : { predicted_n: predictedN, predicted_ms: 8_989.4, prompt_n: 517, prompt_ms: 3_668.7 },
    },
  };
}

describe('createLatestRequestMemory', () => {
  it('returns the newest ok request for the model with its server numbers', () => {
    const memory = createLatestRequestMemory();
    memory.record(capture(SENT - 5_000, { predictedN: 10 }));
    memory.record(capture(SENT, { predictedN: 370 }));
    memory.record(capture(SENT - 1_000, { predictedN: 20 }));
    expect(memory.latest(MODEL)).toEqual({
      kind: 'found',
      request: {
        sentAtMs: SENT,
        predictedN: 370,
        predictedMs: 8_989.4,
        promptN: 517,
        promptMs: 3_668.7,
      },
    });
  });

  it('skips requests that did not finish ok, and other models', () => {
    const memory = createLatestRequestMemory();
    memory.record(capture(SENT, { outcome: 'error' }));
    memory.record(capture(SENT + 1, { model: 'some-other-model' }));
    expect(memory.latest(MODEL)).toEqual({ kind: 'none', reason: 'no-finished-request' });
  });

  it('matches the base model name when the request carries an @profile', () => {
    const memory = createLatestRequestMemory();
    memory.record(capture(SENT, { model: `${MODEL}@fast` }));
    expect(memory.latest(MODEL).kind).toBe('found');
    expect(memory.latest(`${MODEL}@other`).kind).toBe('found');
  });

  it('defaults a missing prompt side to zero, and rejects a request with no decode time', () => {
    const memory = createLatestRequestMemory();
    memory.record(capture(SENT, { timings: { predicted_n: 40, predicted_ms: 1_000 } }));
    expect(memory.latest(MODEL)).toMatchObject({
      kind: 'found',
      request: { predictedN: 40, predictedMs: 1_000, promptN: 0, promptMs: 0 },
    });
    memory.record(capture(SENT + 1, { timings: { predicted_n: 40, predicted_ms: 0 } }));
    expect(memory.latest(MODEL)).toEqual({ kind: 'none', reason: 'no-engine-timings' });
  });

  it('says no engine timings when the newest finished request carries none', () => {
    const memory = createLatestRequestMemory();
    memory.record(capture(SENT - 1_000));
    memory.record(capture(SENT, { timings: undefined }));
    expect(memory.latest(MODEL)).toEqual({ kind: 'none', reason: 'no-engine-timings' });
  });

  it('answers no finished request for a model it has never seen', () => {
    expect(createLatestRequestMemory().latest(MODEL)).toEqual({
      kind: 'none',
      reason: 'no-finished-request',
    });
  });
});
