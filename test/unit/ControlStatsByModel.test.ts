import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { createControlStatsBuilder, normaliseDayModel } from '../../src/backend/controlStats';
import { testConfig } from '../support/configFixture';

// Monitor criterion 8: today's per-model tally comes from the session log's request_stats
// rows, folds alias and @profile names into the base name, and starts again at midnight.
const FIXED_NOW = new Date(2026, 9, 5, 12).getTime();
const YESTERDAY = new Date(2026, 9, 4, 23, 30).getTime();

function requestRow(model: string, at: number, extra: Record<string, unknown> = {}) {
  return {
    type: 'request_stats',
    outcome: 'ok',
    model,
    timestamp_ms: at,
    client: { total_ms: 1000, chunks: 1 },
    ...extra,
  };
}

describe('control stats: per-model day totals', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** One session log per call; the file's mtime places it on a day, as the builder reads it. */
  function sessionsDir(files: Array<{ name: string; mtime: number; rows: unknown[] }>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-stats-by-model-'));
    dirs.push(dir);
    for (const { name, mtime, rows } of files) {
      const file = path.join(dir, name);
      // The builder reads only logs that carry the logger's session_start marker.
      const marked = [{ type: 'session_start', timestamp_ms: mtime - 60_000 }, ...rows];
      fs.writeFileSync(file, marked.map((row) => JSON.stringify(row)).join('\n') + '\n');
      fs.utimesSync(file, mtime / 1_000, mtime / 1_000);
    }
    return dir;
  }

  function build(dir: string, now: number) {
    return createControlStatsBuilder({
      sessionsDir: dir,
      now: () => now,
      forgeVersion: 'test-version',
      contextLimitFor: () => null,
    }).build();
  }

  it('folds alias and @profile names into the base name and sums reported cost', () => {
    const dir = sessionsDir([
      {
        name: 'a.jsonl',
        mtime: FIXED_NOW,
        rows: [
          requestRow('openrouter-x', FIXED_NOW - 3_000, { cost_usd: 0.25 }),
          requestRow('openrouter-x@fast', FIXED_NOW - 2_000, { cost_usd: 0.5 }),
          requestRow('openrouter-x', FIXED_NOW - 1_000),
        ],
      },
    ]);
    const result = build(dir, FIXED_NOW);
    expect(result.today.by_model).toEqual({
      'openrouter-x': { requests: 3, cost_usd: 0.75 },
    });
  });

  it('counts only ok requests and leaves cost null when no row reported one', () => {
    const dir = sessionsDir([
      {
        name: 'a.jsonl',
        mtime: FIXED_NOW,
        rows: [
          requestRow('gpt-x', FIXED_NOW - 3_000),
          requestRow('gpt-x', FIXED_NOW - 2_000, { outcome: 'error' }),
          requestRow('gpt-x', FIXED_NOW - 1_000, { cost_usd: Number.NaN }),
        ],
      },
    ]);
    const result = build(dir, FIXED_NOW);
    expect(result.today.by_model).toEqual({ 'gpt-x': { requests: 2, cost_usd: null } });
  });

  it('starts the tally again at midnight: yesterday rows are not today', () => {
    const dir = sessionsDir([
      {
        name: 'yesterday.jsonl',
        mtime: YESTERDAY,
        rows: [requestRow('gpt-x', YESTERDAY, { cost_usd: 1 })],
      },
      {
        name: 'today.jsonl',
        mtime: FIXED_NOW,
        rows: [requestRow('gpt-x', FIXED_NOW - 1_000, { cost_usd: 0.1 })],
      },
    ]);
    const today = build(dir, FIXED_NOW);
    expect(today.today.by_model).toEqual({ 'gpt-x': { requests: 1, cost_usd: 0.1 } });
    const nextDay = build(dir, YESTERDAY);
    expect(nextDay.today.by_model).toEqual({ 'gpt-x': { requests: 1, cost_usd: 1 } });
  });

  it('reads past the reply cache when asked: a row written after a cached build is counted', () => {
    const dir = sessionsDir([
      {
        name: 'a.jsonl',
        mtime: FIXED_NOW,
        rows: [requestRow('gpt-x', FIXED_NOW - 2_000)],
      },
    ]);
    const builder = createControlStatsBuilder({
      sessionsDir: dir,
      now: () => FIXED_NOW,
      forgeVersion: 'test-version',
      contextLimitFor: () => null,
    });
    expect(builder.build().today.by_model).toEqual({ 'gpt-x': { requests: 1, cost_usd: null } });

    // The same log gains a row a moment later (the file's size and mtime move with it).
    const file = path.join(dir, 'a.jsonl');
    fs.appendFileSync(file, JSON.stringify(requestRow('gpt-x', FIXED_NOW - 1_000)) + '\n');
    fs.utimesSync(file, FIXED_NOW / 1_000, FIXED_NOW / 1_000);

    // The page's reply inside the 3-second window still holds the old count...
    expect(builder.build().today.by_model).toEqual({ 'gpt-x': { requests: 1, cost_usd: null } });
    // ...and the uncached read has the row.
    expect(builder.buildFresh().today.by_model).toEqual({
      'gpt-x': { requests: 2, cost_usd: null },
    });
  });

  it('files a name under the config name: case, short name and @profile fold; an unknown name stays', () => {
    const config = testConfig({
      models: [{ name: 'qwen-3.8-27b', short_name: 'qwen', gguf_path: '/q.gguf' }],
    });
    const dir = sessionsDir([
      {
        name: 'a.jsonl',
        mtime: FIXED_NOW,
        rows: [
          requestRow('Qwen', FIXED_NOW - 3_000),
          requestRow('qwen-3.8-27b@fast', FIXED_NOW - 2_000),
          requestRow('Removed-Model', FIXED_NOW - 1_000),
        ],
      },
    ]);
    const builder = createControlStatsBuilder({
      sessionsDir: dir,
      now: () => FIXED_NOW,
      forgeVersion: 'test-version',
      contextLimitFor: () => null,
      normaliseModel: (model) => normaliseDayModel(config, model),
    });
    expect(builder.build().today.by_model).toEqual({
      'qwen-3.8-27b': { requests: 2, cost_usd: null },
      'Removed-Model': { requests: 1, cost_usd: null },
    });
  });
});
