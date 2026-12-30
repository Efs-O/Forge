import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createControlStatsBuilder, controlStatsSchema } from '../../src/backend/controlStats';
import { noteSessionLogAppended } from '../../src/backend/sessionFileSnapshot';
import { getLogger } from '../../src/util/logger';

const FIXED_NOW = new Date(2026, 9, 5, 12).getTime();
const today = new Date(FIXED_NOW);
const yesterday = new Date(2026, 9, 4, 12).getTime();

describe('control stats', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function setup(now = FIXED_NOW): {
    dir: string;
    setNow: (value: number) => void;
    now: () => number;
    write: (name: string, rows: unknown[], mtime?: number, torn?: string) => string;
  } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-control-stats-'));
    dirs.push(dir);
    let clock = now;
    return {
      dir,
      setNow: (value) => {
        clock = value;
      },
      now: () => clock,
      write: (name, rows, mtime = FIXED_NOW, torn = '') => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n' + torn);
        fs.utimesSync(file, mtime / 1_000, mtime / 1_000);
        return file;
      },
    };
  }

  function builder(
    dir: string,
    now: () => number = () => FIXED_NOW,
    statSync?: (filePath: string) => fs.Stats,
  ) {
    return createControlStatsBuilder({
      sessionsDir: dir,
      now,
      forgeVersion: 'test-version',
      contextLimitFor: (model) => (model === 'model-a' ? 8192 : null),
      ...(statSync ? { statSync } : {}),
    });
  }

  it('counts each row kind and selects the newest usage request', () => {
    const env = setup();
    env.write('session.jsonl', [
      { type: 'session_start', timestamp_ms: FIXED_NOW },
      { role: 'user', timestamp_ms: FIXED_NOW },
      { role: 'user', timestamp_ms: FIXED_NOW + 1 },
      {
        type: 'usage',
        timestamp_ms: FIXED_NOW + 2,
        model: 'model-a',
        input_tokens: 12,
        output_tokens: 3,
        model_request_count: 1,
      },
      {
        type: 'usage',
        timestamp_ms: FIXED_NOW + 3,
        model: 'unknown',
        input_tokens: 32,
        output_tokens: 10,
        model_request_count: 2,
      },
      { type: 'compaction', timestamp_ms: FIXED_NOW },
      { type: 'compaction_attempt', phase: 'finished', outcome: 'failed', timestamp_ms: FIXED_NOW },
      {
        type: 'compaction_attempt',
        phase: 'finished',
        outcome: 'compacted',
        timestamp_ms: FIXED_NOW,
      },
      { type: 'compaction_attempt', phase: 'suppressed', timestamp_ms: FIXED_NOW },
      { role: 'tool', content: 'ok', timestamp_ms: FIXED_NOW },
      { role: 'tool', content: 'Error: distinctive failure', timestamp_ms: FIXED_NOW },
      { role: 'tool', content: 'User declined: no', timestamp_ms: FIXED_NOW },
      { type: 'turn_error', message: 'private error', timestamp_ms: FIXED_NOW },
    ]);
    const result = builder(env.dir).build();
    expect(result.today).toEqual({
      by_model: {},
      turns: 2,
      requests: 2,
      compactions: 1,
      compaction_attempts_failed: 1,
      compactions_suppressed: 1,
      tool_calls: 3,
      tool_failures: 2,
      input_tokens: 32,
      output_tokens: 10,
      turn_errors: 1,
      turns_without_end: 0,
    });
    expect(result.last_request).toEqual({
      model: 'unknown',
      input_tokens: 20,
      context_limit: null,
      at: Math.floor((FIXED_NOW + 3) / 1_000),
    });
    expect(controlStatsSchema.parse(result)).toEqual(result);
  });

  it('silently skips a session log that disappears before stat', () => {
    const env = setup();
    env.write('gone.jsonl', [{ type: 'session_start', timestamp_ms: FIXED_NOW }]);
    const warning = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    const missing = Object.assign(new Error('gone'), { code: 'ENOENT' });

    expect(
      builder(
        env.dir,
        () => FIXED_NOW,
        () => {
          throw missing;
        },
      ).build().skipped_files,
    ).toBe(0);
    expect(warning).not.toHaveBeenCalled();
  });

  it('warns with the file path when a session log stat fails for another reason', () => {
    const env = setup();
    const file = env.write('denied.jsonl', [{ type: 'session_start', timestamp_ms: FIXED_NOW }]);
    const warning = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });

    expect(
      builder(
        env.dir,
        () => FIXED_NOW,
        () => {
          throw denied;
        },
      ).build().skipped_files,
    ).toBe(0);
    expect(warning).toHaveBeenCalledWith(
      `[controlStats] could not stat session log ${file}: permission denied (EACCES)`,
    );
  });

  it('counts only the owner messages as turns, not Forge notes or mid-turn tells', () => {
    const env = setup();
    env.write('notes.jsonl', [
      { type: 'session_start', timestamp_ms: FIXED_NOW },
      { role: 'user', content: 'the owner typed this', timestamp_ms: FIXED_NOW + 1 },
      // Forge's own words, written as user rows so the model reads them: a
      // background-job notice, a loop-recovery nudge, a stop-while-thinking note.
      {
        role: 'user',
        content: 'Background job finished: RESULT: ok',
        internal: true,
        timestamp_ms: FIXED_NOW + 2,
      },
      { role: 'user', content: 'nudge', internal: true, timestamp_ms: FIXED_NOW + 3 },
      // A steer delivered at a round gap: a real message, but not a new turn.
      { role: 'user', content: 'a tell', delivered: 'mid_turn', timestamp_ms: FIXED_NOW + 4 },
      { role: 'user', content: 'the owner typed this too', timestamp_ms: FIXED_NOW + 5 },
      { type: 'turn_end', outcome: 'completed', timestamp_ms: FIXED_NOW + 6 },
    ]);
    const result = builder(env.dir).build();
    expect(result.today).toMatchObject({ turns: 2, turns_without_end: 1 });
  });

  it('counts a turn that starts with a Forge note while nothing is open', () => {
    const env = setup();
    env.write('checkin.jsonl', [
      { type: 'session_start', timestamp_ms: FIXED_NOW },
      // A scheduled job's prompt row, or a check-in: Forge writes the text, but it
      // opens a real turn, so it counts once the turn ends cleanly.
      {
        role: 'user',
        content: 'Scheduled task for job "Weekly Forge bug hunt"',
        internal: true,
        timestamp_ms: FIXED_NOW + 1,
      },
      { type: 'turn_end', outcome: 'completed', timestamp_ms: FIXED_NOW + 2 },
    ]);
    const result = builder(env.dir).build();
    expect(result.today).toMatchObject({ turns: 1, turns_without_end: 0 });
  });

  it('does not open a second turn from a note written after a reload, and calls nothing missing', () => {
    const env = setup();
    env.write('reload.jsonl', [
      { type: 'session_start', timestamp_ms: FIXED_NOW },
      { role: 'user', content: 'the owner typed this', timestamp_ms: FIXED_NOW + 1 },
      // The window died here: the opener is left pending across the boundary on purpose,
      // because the new process repairs the interrupted turn and closes it seconds later.
      { type: 'session_start', timestamp_ms: FIXED_NOW + 2 },
      {
        role: 'user',
        content: 'Resumed after the reload',
        internal: true,
        timestamp_ms: FIXED_NOW + 3,
      },
      { type: 'turn_end', outcome: 'completed', timestamp_ms: FIXED_NOW + 4 },
    ]);
    const result = builder(env.dir).build();
    expect(result.today).toMatchObject({ turns: 1, turns_without_end: 0 });
  });

  it('counts usage as deltas of session-to-date totals', () => {
    const env = setup();
    const yesterday = FIXED_NOW - 24 * 60 * 60 * 1_000;
    const usage = (at: number, requests: number, input: number, output: number) => ({
      type: 'usage',
      timestamp_ms: at,
      model: 'model-a',
      model_request_count: requests,
      input_tokens: input,
      output_tokens: output,
    });
    env.write('session.jsonl', [
      { type: 'session_start', timestamp_ms: yesterday },
      usage(yesterday, 10, 1_000_000, 5_000),
      usage(FIXED_NOW, 11, 1_100_000, 5_200),
      // One flush covering three requests: counted, but not a prompt size.
      usage(FIXED_NOW + 1, 14, 1_400_000, 6_000),
    ]);
    env.write('restarted.jsonl', [
      { type: 'session_start', timestamp_ms: FIXED_NOW },
      usage(FIXED_NOW, 50, 900_000, 900),
      // A total that went backwards restarted from zero.
      usage(FIXED_NOW + 2, 1, 7_000, 70),
    ]);
    const result = builder(env.dir).build();
    expect(result.today).toMatchObject({
      requests: 4 + 50 + 1,
      input_tokens: 400_000 + 900_000 + 7_000,
      output_tokens: 1_000 + 900 + 70,
    });
    expect(result.last_request).toEqual({
      model: 'model-a',
      input_tokens: 7_000,
      context_limit: 8192,
      at: Math.floor((FIXED_NOW + 2) / 1_000),
    });
  });

  it('counts today turns without an end and ignores mid-turn delivery, blocked ends, and a live tail', () => {
    const env = setup();
    env.write('gaps.jsonl', [
      { type: 'session_start', timestamp_ms: FIXED_NOW },
      { role: 'user', content: 'first', timestamp_ms: FIXED_NOW + 1 },
      { role: 'user', content: 'nudge', internal: true, timestamp_ms: FIXED_NOW + 1 },
      { type: 'turn_end', outcome: 'completed', timestamp_ms: FIXED_NOW + 2 },
      { role: 'user', content: 'tell', delivered: 'mid_turn', timestamp_ms: FIXED_NOW + 3 },
      { role: 'user', content: 'missing before next', timestamp_ms: FIXED_NOW + 4 },
      { role: 'user', content: 'next request', timestamp_ms: FIXED_NOW + 5 },
      { type: 'turn_end', outcome: 'completed', timestamp_ms: FIXED_NOW + 6 },
      { role: 'user', content: 'crashed before restart', timestamp_ms: FIXED_NOW + 7 },
      { type: 'turn_end', outcome: 'blocked', timestamp_ms: FIXED_NOW + 8 },
      { type: 'session_start', timestamp_ms: FIXED_NOW + 9 },
      { role: 'user', content: 'still running', timestamp_ms: FIXED_NOW + 10 },
    ]);
    env.write('legacy.jsonl', [
      { type: 'session_start', timestamp_ms: FIXED_NOW },
      { role: 'user', timestamp_ms: FIXED_NOW + 1 },
      { role: 'user', timestamp_ms: FIXED_NOW + 2 },
    ]);

    expect(builder(env.dir).build().today.turns_without_end).toBe(2);
  });

  it('does not count a turn the next process repaired, and does count one a restart left behind', () => {
    const env = setup();
    // Every file here carries one completed turn first: a log with no end marker
    // at all is a pre-counter legacy log and is skipped entirely.
    const completedTurn = [
      { type: 'session_start', timestamp_ms: FIXED_NOW },
      { role: 'user', content: 'first', timestamp_ms: FIXED_NOW + 1 },
      { type: 'turn_end', outcome: 'completed', timestamp_ms: FIXED_NOW + 2 },
    ];
    // The real resume sequence: the new process writes `session_start`, repairs
    // the interrupted tool calls, then closes the open turn with `turn_error`
    // and `turn_end` seconds later. That turn ended, so it is not missing.
    env.write('repaired.jsonl', [
      ...completedTurn,
      { role: 'user', content: 'open when the window died', timestamp_ms: FIXED_NOW + 3 },
      { type: 'session_start', timestamp_ms: FIXED_NOW + 4 },
      { type: 'turn_error', reason: 'interrupted', timestamp_ms: FIXED_NOW + 5 },
      { type: 'turn_end', outcome: 'failed', timestamp_ms: FIXED_NOW + 6 },
    ]);
    expect(builder(env.dir).build().today.turns_without_end).toBe(0);

    // Same boundary, but nothing ever closed the opener: no live process can be
    // holding it, so this is the crash case the counter exists for.
    env.write('left-behind.jsonl', [
      ...completedTurn,
      { role: 'user', content: 'open when the window died', timestamp_ms: FIXED_NOW + 3 },
      { type: 'session_start', timestamp_ms: FIXED_NOW + 4 },
    ]);
    expect(builder(env.dir).build().today.turns_without_end).toBe(1);

    // A plain tail with no restart after it may still be running: adds nothing.
    env.write('live-tail.jsonl', [
      ...completedTurn,
      { role: 'user', content: 'still running', timestamp_ms: FIXED_NOW + 3 },
    ]);
    expect(builder(env.dir).build().today.turns_without_end).toBe(1);
  });

  it('counts replayed session rows once', () => {
    const env = setup();
    const u1 = { role: 'user', content: 'same', timestamp_ms: FIXED_NOW };
    const a1 = { role: 'assistant', content: 'answer', timestamp_ms: FIXED_NOW };
    const u2 = { role: 'user', content: 'second', timestamp_ms: FIXED_NOW + 1 };
    const a2 = { role: 'assistant', content: 'answer two', timestamp_ms: FIXED_NOW + 1 };
    env.write('replayed.jsonl', [
      { type: 'session_start', timestamp_ms: FIXED_NOW },
      u1,
      a1,
      u2,
      a2,
      u1,
      a1,
      u2,
      a2,
    ]);
    expect(builder(env.dir).build().today.turns).toBe(2);
  });

  it('skips a torn final row', () => {
    const env = setup();
    env.write(
      'torn.jsonl',
      [
        { type: 'session_start', timestamp_ms: FIXED_NOW },
        { role: 'user', timestamp_ms: FIXED_NOW },
      ],
      FIXED_NOW,
      '{"type":"usage"',
    );
    expect(builder(env.dir).build().today).toMatchObject({ turns: 1, requests: 0 });
  });

  it("ignores yesterday's rows even in a file modified today", () => {
    const env = setup();
    env.write('mixed.jsonl', [
      { type: 'session_start', timestamp_ms: FIXED_NOW },
      { role: 'user', timestamp_ms: yesterday },
      { role: 'user', timestamp_ms: FIXED_NOW },
    ]);
    expect(builder(env.dir).build().today.turns).toBe(1);
  });

  it('returns zero counts for a missing sessions directory', () => {
    const result = builder(path.join(os.tmpdir(), `missing-${Date.now()}`)).build();
    expect(result.today).toEqual({
      by_model: {},
      turns: 0,
      requests: 0,
      compactions: 0,
      compaction_attempts_failed: 0,
      compactions_suppressed: 0,
      tool_calls: 0,
      tool_failures: 0,
      input_tokens: 0,
      output_tokens: 0,
      turn_errors: 0,
      turns_without_end: 0,
    });
    expect(result.skipped_files).toBe(0);
  });

  it('build reports an append the session-log writer announced, on the very next call', () => {
    const env = setup();
    const file = env.write('session.jsonl', [
      { type: 'session_start', timestamp_ms: FIXED_NOW },
      { role: 'user', timestamp_ms: FIXED_NOW },
    ]);
    const stats = builder(env.dir, env.now);
    expect(stats.build().today.turns).toBe(1);
    fs.appendFileSync(file, JSON.stringify({ role: 'user', timestamp_ms: FIXED_NOW + 1 }) + '\n');
    fs.utimesSync(file, FIXED_NOW / 1_000, FIXED_NOW / 1_000);
    noteSessionLogAppended(file);
    expect(stats.build().today.turns).toBe(2);
  });

  it('drops old-day file cache entries when the injected local day rolls over', () => {
    const env = setup();
    const file = env.write('session.jsonl', [
      { type: 'session_start', timestamp_ms: FIXED_NOW },
      { role: 'user', timestamp_ms: FIXED_NOW },
    ]);
    const stats = builder(env.dir, env.now);
    expect(stats.build().today.turns).toBe(1);
    const unchanged = fs.statSync(file);
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session_start', timestamp_ms: FIXED_NOW }),
        JSON.stringify({ role: 'user', timestamp_ms: FIXED_NOW }),
        JSON.stringify({ role: 'user', timestamp_ms: FIXED_NOW + 1 }),
        '',
      ].join('\n'),
    );
    fs.utimesSync(file, unchanged.atime, unchanged.mtime);
    env.write(
      'next-day.jsonl',
      [
        { type: 'session_start', timestamp_ms: FIXED_NOW + 86_400_000 },
        { role: 'user', timestamp_ms: FIXED_NOW + 86_400_000 },
      ],
      FIXED_NOW + 86_400_000,
    );
    env.setNow(FIXED_NOW + 86_400_000);
    // buildFresh: this test is about the file cache's day rollover. The listing's 3 s age is
    // covered by SessionFileSnapshot.test.ts and by the announced-append test below.
    expect(stats.buildFresh().today.turns).toBe(1);
    env.setNow(today.getTime());
    expect(stats.buildFresh().today.turns).toBe(2);
  });

  it('keeps only today files in the file cache across day rollover', () => {
    const env = setup();
    env.write('old.jsonl', [
      { type: 'session_start', timestamp_ms: FIXED_NOW },
      { role: 'user', timestamp_ms: FIXED_NOW },
    ]);
    const stats = builder(env.dir, env.now);
    expect(stats.build().today.turns).toBe(1);

    const todayFile = env.write(
      'today.jsonl',
      [
        { type: 'session_start', timestamp_ms: FIXED_NOW + 86_400_000 },
        { role: 'user', timestamp_ms: FIXED_NOW + 86_400_000 },
      ],
      FIXED_NOW + 86_400_000,
    );
    env.setNow(FIXED_NOW + 86_400_000);
    expect(stats.buildFresh().today.turns).toBe(1);
    const fileCache = (stats as unknown as { fileCache: Map<string, unknown> }).fileCache;
    expect([...fileCache.keys()]).toEqual([todayFile]);
  });

  it("counts the session with today's newest request across every day in its log", () => {
    const env = setup();
    env.write('run-id.jsonl', [
      { type: 'session_start', timestamp_ms: yesterday },
      { role: 'user', timestamp_ms: yesterday },
      {
        type: 'usage',
        timestamp_ms: yesterday,
        model: 'model-a',
        model_request_count: 2,
        input_tokens: 100,
        output_tokens: 10,
      },
      { role: 'user', timestamp_ms: FIXED_NOW },
      {
        type: 'usage',
        timestamp_ms: FIXED_NOW,
        model: 'model-a',
        model_request_count: 3,
        input_tokens: 150,
        output_tokens: 20,
      },
      { type: 'compaction', timestamp_ms: yesterday },
      { type: 'compaction_attempt', phase: 'finished', outcome: 'failed', timestamp_ms: yesterday },
      { type: 'compaction_attempt', phase: 'suppressed', timestamp_ms: FIXED_NOW },
      { role: 'tool', content: 'Error: failed', timestamp_ms: yesterday },
      { type: 'turn_error', timestamp_ms: yesterday },
    ]);
    const result = builder(env.dir, env.now).build();
    expect(result.today.turns).toBe(1);
    expect(result.session).toMatchObject({
      conversation_id: 'run-id',
      turns: 2,
      requests: 3,
      compactions: 1,
      compaction_attempts_failed: 1,
      compactions_suppressed: 1,
      tool_calls: 1,
      tool_failures: 1,
      input_tokens: 150,
      output_tokens: 20,
      turn_errors: 1,
      started_at: Math.floor(yesterday / 1_000),
    });
  });

  it('picks the session that made the newest request, not the busiest or newest-written log', () => {
    const env = setup();
    env.write(
      'busy.jsonl',
      [
        { type: 'session_start', timestamp_ms: FIXED_NOW },
        { role: 'user', timestamp_ms: FIXED_NOW },
        { role: 'user', timestamp_ms: FIXED_NOW + 1 },
        { role: 'user', timestamp_ms: FIXED_NOW + 2 },
        {
          type: 'usage',
          timestamp_ms: FIXED_NOW + 1,
          model: 'model-a',
          model_request_count: 1,
          input_tokens: 20,
          output_tokens: 1,
        },
        // A later non-request row (e.g. a turn opened in another chat).
        { role: 'user', timestamp_ms: FIXED_NOW + 50 },
      ],
      FIXED_NOW + 50,
    );
    env.write('newest-request.jsonl', [
      { type: 'session_start', timestamp_ms: FIXED_NOW },
      { role: 'user', timestamp_ms: FIXED_NOW },
      {
        type: 'usage',
        timestamp_ms: FIXED_NOW + 20,
        model: 'model-b',
        model_request_count: 1,
        input_tokens: 99,
        output_tokens: 2,
      },
    ]);
    const result = builder(env.dir, env.now).build();
    expect(result.last_request?.model).toBe('model-b');
    expect(result.session).toMatchObject({
      conversation_id: 'newest-request',
      turns: 1,
      last_request: { model: 'model-b', input_tokens: 99 },
    });
  });

  it('returns a null session when no log made a request today', () => {
    const env = setup();
    expect(builder(env.dir).build().session).toBeNull();
    env.write('chat-only.jsonl', [
      { type: 'session_start', timestamp_ms: FIXED_NOW },
      { role: 'user', timestamp_ms: FIXED_NOW },
    ]);
    env.write(
      'yesterday.jsonl',
      [
        { type: 'session_start', timestamp_ms: yesterday },
        {
          type: 'usage',
          timestamp_ms: yesterday,
          model: 'model-a',
          model_request_count: 1,
          input_tokens: 5,
          output_tokens: 1,
        },
      ],
      FIXED_NOW,
    );
    expect(builder(env.dir).build().session).toBeNull();
  });

  it('never copies prompt, summary, reasoning, message, or tool arguments into the reply', () => {
    const env = setup();
    env.write('private.jsonl', [
      { type: 'session_start', timestamp_ms: FIXED_NOW, title: 'LEAK_TITLE_91' },
      { role: 'user', content: 'LEAK_CONTENT_92', timestamp_ms: FIXED_NOW },
      {
        role: 'assistant',
        summary: 'LEAK_SUMMARY_93',
        reasoning: 'LEAK_REASONING_94',
        timestamp_ms: FIXED_NOW,
      },
      {
        role: 'assistant',
        tool_calls: [{ name: 'x', input: { secret: 'LEAK_ARGUMENT_95' } }],
        timestamp_ms: FIXED_NOW,
      },
      { type: 'turn_error', message: 'LEAK_MESSAGE_96', timestamp_ms: FIXED_NOW },
      { type: 'compaction', summary: 'LEAK_COMPACTION_97', timestamp_ms: FIXED_NOW },
    ]);
    const serialized = JSON.stringify(builder(env.dir, env.now).build());
    for (const secret of [
      'LEAK_TITLE_91',
      'LEAK_CONTENT_92',
      'LEAK_SUMMARY_93',
      'LEAK_REASONING_94',
      'LEAK_ARGUMENT_95',
      'LEAK_MESSAGE_96',
      'LEAK_COMPACTION_97',
    ])
      expect(serialized).not.toContain(secret);
  });

  it('excludes unrelated JSONL files that lack a session_start row', () => {
    const env = setup();
    env.write('voice.jsonl', [{ role: 'user', timestamp_ms: FIXED_NOW }]);
    expect(builder(env.dir).build().today.turns).toBe(0);
  });

  // The row counters and the turn counters now come out of one walk of the log
  // (the old separate walk was a second pass over every row). This fixture
  // carries every branch the walk decides between, and the numbers it must
  // still produce are pinned here.
  it('walks the log once and still counts every branch with the same numbers', () => {
    const env = setup();
    env.write('merged.jsonl', [
      { type: 'session_start', timestamp_ms: FIXED_NOW },
      { role: 'user', timestamp_ms: FIXED_NOW + 1 },
      { role: 'user', delivered: 'mid_turn', timestamp_ms: FIXED_NOW + 2 },
      {
        type: 'usage',
        timestamp_ms: FIXED_NOW + 3,
        model: 'model-a',
        input_tokens: 100,
        output_tokens: 50,
        model_request_count: 1,
      },
      { type: 'turn_end', outcome: 'ok', timestamp_ms: FIXED_NOW + 4 },
      { role: 'user', timestamp_ms: FIXED_NOW + 5 },
      // A new process with the second turn still open: the tail counts it missing.
      { type: 'session_start', timestamp_ms: FIXED_NOW + 6 },
      {
        type: 'usage',
        timestamp_ms: FIXED_NOW + 7,
        model: 'model-b',
        input_tokens: 200,
        output_tokens: 80,
        model_request_count: 2,
      },
      {
        type: 'request_stats',
        outcome: 'ok',
        model: 'model-a',
        cost_usd: 0.02,
        timestamp_ms: FIXED_NOW + 8,
      },
      {
        type: 'request_stats',
        outcome: 'ok',
        model: 'model-b',
        cost_usd: 0.03,
        timestamp_ms: FIXED_NOW + 9,
      },
      { type: 'request_stats', outcome: 'error', model: 'model-c', timestamp_ms: FIXED_NOW + 10 },
      { role: 'tool', content: 'Error: boom', timestamp_ms: FIXED_NOW + 11 },
      { type: 'compaction', timestamp_ms: FIXED_NOW + 12 },
      { type: 'turn_error', timestamp_ms: FIXED_NOW + 13 },
    ]);
    const result = builder(env.dir).build();
    expect(result.today).toEqual({
      turns: 2,
      requests: 2,
      compactions: 1,
      compaction_attempts_failed: 0,
      compactions_suppressed: 0,
      tool_calls: 1,
      tool_failures: 1,
      input_tokens: 200,
      output_tokens: 80,
      turn_errors: 1,
      turns_without_end: 1,
      by_model: {
        'model-a': { requests: 1, cost_usd: 0.02 },
        'model-b': { requests: 1, cost_usd: 0.03 },
      },
    });
    expect(result.last_request).toEqual({
      model: 'model-b',
      input_tokens: 100,
      context_limit: null,
      at: Math.floor((FIXED_NOW + 7) / 1_000),
    });
    // The session block re-walks the same rows across every day: same counts.
    expect(result.session).toEqual({
      conversation_id: 'merged',
      turns: 2,
      requests: 2,
      compactions: 1,
      compaction_attempts_failed: 0,
      compactions_suppressed: 0,
      tool_calls: 1,
      tool_failures: 1,
      input_tokens: 200,
      output_tokens: 80,
      turn_errors: 1,
      started_at: Math.floor(FIXED_NOW / 1_000),
      last_request: {
        model: 'model-b',
        input_tokens: 100,
        context_limit: null,
        at: Math.floor((FIXED_NOW + 7) / 1_000),
      },
    });
  });

  it('resolves each distinct model once per build, not once per row', () => {
    const env = setup();
    const rows: Array<Record<string, unknown>> = [
      { type: 'session_start', timestamp_ms: FIXED_NOW },
    ];
    // Ten single-request usage rows and ten request_stats rows across two
    // models: a per-row resolver walks the config twenty times per build.
    for (let i = 0; i < 10; i++) {
      const model = i % 2 === 0 ? 'model-a' : 'model-b';
      rows.push({
        type: 'usage',
        timestamp_ms: FIXED_NOW + 100 + i,
        model,
        input_tokens: 10 * (i + 1),
        output_tokens: 5 * (i + 1),
        model_request_count: i + 1,
      });
      rows.push({
        type: 'request_stats',
        outcome: 'ok',
        model,
        cost_usd: 0.01,
        timestamp_ms: FIXED_NOW + 100 + i,
      });
    }
    env.write('memo.jsonl', rows);
    const limitCalls: string[] = [];
    const normaliseCalls: string[] = [];
    const stats = createControlStatsBuilder({
      sessionsDir: env.dir,
      now: env.now,
      forgeVersion: 'test-version',
      contextLimitFor: (model) => {
        limitCalls.push(model);
        return model === 'model-a' ? 8192 : null;
      },
      normaliseModel: (model) => {
        normaliseCalls.push(model);
        return model;
      },
    });
    stats.build();
    // One resolution per distinct model, however many rows carry it - and the
    // session block's second walk over the newest file resolves nothing twice.
    expect(limitCalls).toEqual(['model-a', 'model-b']);
    expect(normaliseCalls).toEqual(['model-a', 'model-b']);

    // The Map is per build, not module state: the next build resolves again.
    stats.buildFresh();
    expect(limitCalls).toEqual(['model-a', 'model-b', 'model-a', 'model-b']);
    expect(normaliseCalls).toEqual(['model-a', 'model-b', 'model-a', 'model-b']);
  });
});
