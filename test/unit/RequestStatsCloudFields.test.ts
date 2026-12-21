import { describe, expect, it } from 'vitest';
import { requestStatsRow } from '../../src/sessions/requestStats';
import { addRequestStatsRow, type ModelDayTotals } from '../../src/sessions/requestStatsDayTotals';

// Monitor criteria 7 (the row keeps finite reasoning_tokens and cost_usd only) and 8
// (the day tally folds model names and counts ok requests).
const client = { total_ms: 1200, chunks: 3 };

describe('requestStatsRow: reasoning tokens and cost', () => {
  it('keeps a finite reasoning_tokens and cost_usd from the provider usage', () => {
    const row = requestStatsRow(
      {
        outcome: 'ok',
        client,
        usage: {
          prompt_tokens: 10,
          completion_tokens: 20,
          completion_tokens_details: { reasoning_tokens: 7 },
          cost: 0.0123,
        },
      },
      'or-model',
      1,
    );
    expect(row.reasoning_tokens).toBe(7);
    expect(row.cost_usd).toBe(0.0123);
  });

  it('omits both fields when the provider did not report them or sent non-finite numbers', () => {
    const absent = requestStatsRow(
      { outcome: 'ok', client, usage: { prompt_tokens: 1, completion_tokens: 1 } },
      'm',
      1,
    );
    expect(absent).not.toHaveProperty('reasoning_tokens');
    expect(absent).not.toHaveProperty('cost_usd');
    const junk = requestStatsRow(
      {
        outcome: 'ok',
        client,
        usage: { completion_tokens_details: { reasoning_tokens: 'lots' }, cost: 'free' },
      },
      'm',
      1,
    );
    expect(junk).not.toHaveProperty('reasoning_tokens');
    expect(junk).not.toHaveProperty('cost_usd');
  });
});

describe('addRequestStatsRow: the day tally', () => {
  const fold = (model: string) => model.split('@')[0] ?? model;

  it('counts ok rows per base model and sums only finite costs', () => {
    const totals: ModelDayTotals = {};
    addRequestStatsRow(
      totals,
      { type: 'request_stats', outcome: 'ok', model: 'a@p', cost_usd: 0.5 },
      fold,
    );
    addRequestStatsRow(totals, { type: 'request_stats', outcome: 'ok', model: 'a' }, fold);
    addRequestStatsRow(
      totals,
      { type: 'request_stats', outcome: 'error', model: 'a', cost_usd: 9 },
      fold,
    );
    addRequestStatsRow(totals, { type: 'usage', outcome: 'ok', model: 'a', cost_usd: 9 }, fold);
    addRequestStatsRow(
      totals,
      { type: 'request_stats', outcome: 'ok', model: 'b', cost_usd: 'x' },
      fold,
    );
    expect(totals).toEqual({
      a: { requests: 2, cost_usd: 0.5 },
      b: { requests: 1, cost_usd: null },
    });
  });
});
