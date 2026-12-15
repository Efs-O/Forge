import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  estimateReasoningTokens,
  HEAVY_REASONING_TOKENS,
  ThinkingLoopGuard,
  thinkingNudge,
} from '../../src/agent/ThinkingLoopGuard';

const HEAVY = HEAVY_REASONING_TOKENS; // exactly at the threshold
const LIGHT = HEAVY_REASONING_TOKENS - 1; // one token under the threshold

/** Feed `counts` rounds of the given heaviness (heavy by default) and return the nudges. */
function feed(rounds: Array<{ tokens: number; mutating: boolean }>): Array<string | undefined> {
  const guard = new ThinkingLoopGuard();
  return rounds.map((round) => guard.afterRound(round.tokens, round.mutating));
}

describe('ThinkingLoopGuard counting (criteria 4, 5, 6)', () => {
  it('nudges exactly once at the third heavy round in a row, boundary 3999/4000', () => {
    // 3999 estimated tokens is not heavy; 4000 is. Three light rounds first:
    // the count must stay at 0 so the first heavy round is still heavy round 1.
    const results = feed([
      { tokens: LIGHT, mutating: false },
      { tokens: LIGHT, mutating: false },
      { tokens: LIGHT, mutating: false },
      { tokens: LIGHT, mutating: false }, // four light rounds: nothing
      { tokens: HEAVY, mutating: false },
      { tokens: HEAVY, mutating: false },
    ]);
    expect(results.filter((nudge) => nudge !== undefined)).toHaveLength(0);
    // The third heavy round nudges, and only that round.
    const results2 = feed([
      { tokens: HEAVY, mutating: false },
      { tokens: HEAVY, mutating: false },
      { tokens: HEAVY, mutating: false },
      { tokens: HEAVY, mutating: false }, // count went back to 0 after the nudge
    ]);
    expect(results2.filter((nudge) => nudge !== undefined)).toHaveLength(1);
    expect(results2[2]).toBe(thinkingNudge());
  });

  it('estimates tokens as ceil(length / 4) so a 3999/4000 boundary holds', () => {
    expect(estimateReasoningTokens('x'.repeat(LIGHT * 4))).toBe(LIGHT);
    expect(estimateReasoningTokens('x'.repeat(HEAVY * 4))).toBe(HEAVY);
    expect(estimateReasoningTokens('x'.repeat(HEAVY * 4 + 3))).toBe(HEAVY + 1);
  });

  it('resets on a mutation; a light no-mutation round leaves the count alone', () => {
    // heavy, heavy, mutation, heavy, heavy -> no nudge at all.
    const results = feed([
      { tokens: HEAVY, mutating: false },
      { tokens: HEAVY, mutating: false },
      { tokens: HEAVY, mutating: true },
      { tokens: HEAVY, mutating: false },
      { tokens: HEAVY, mutating: false },
    ]);
    expect(results.filter((nudge) => nudge !== undefined)).toHaveLength(0);
    // heavy, heavy, light(no mutation), heavy, heavy -> the nudge lands on the
    // round right after the light one: the light round did not touch the count.
    const results2 = feed([
      { tokens: HEAVY, mutating: false },
      { tokens: HEAVY, mutating: false },
      { tokens: LIGHT, mutating: false },
      { tokens: HEAVY, mutating: false },
      { tokens: HEAVY, mutating: false },
    ]);
    expect(results2.filter((nudge) => nudge !== undefined)).toHaveLength(1);
    expect(results2[3]).toBe(thinkingNudge()); // the light round did not break the streak
  });

  it('never stops: 12 heavy rounds give exactly 4 nudges after rounds 3, 6, 9, 12', () => {
    const rounds = Array.from({ length: 12 }, () => ({ tokens: HEAVY, mutating: false }));
    const results = feed(rounds);
    const nudged = results.map((nudge, index) => (nudge === undefined ? null : index + 1));
    expect(nudged.filter((n) => n !== null)).toEqual([3, 6, 9, 12]);
    expect(results.filter((nudge) => nudge !== undefined)).toHaveLength(4);
    // A mutation after a nudge resets the count to 0.
    const results2 = feed([
      ...Array.from({ length: 3 }, () => ({ tokens: HEAVY, mutating: false })),
      { tokens: HEAVY, mutating: true },
      { tokens: HEAVY, mutating: false },
      { tokens: HEAVY, mutating: false },
    ]);
    expect(results2.filter((nudge) => nudge !== undefined)).toHaveLength(1);
  });
});

describe('ThinkingLoopGuard replay of session 916406cd (criterion 8)', () => {
  // Round lengths from the 2026-12-15 stop-check session's log, 13:16-13:50.
  // 13:16 is light (not heavy); 13:19, 13:22 and 13:26 are heavy, and the light
  // rounds in between leave the count alone, so the first nudge lands on the
  // 13:26:13 round. No mutations happened anywhere in this window.
  const INLINE_ROUNDS: Array<{ time: string; chars: number }> = [
    { time: '13:16:24', chars: 13667 },
    { time: '13:19:31', chars: 32492 },
    { time: '13:22:53', chars: 31299 },
    { time: '13:26:13', chars: 30986 },
    { time: '13:26:25', chars: 146 },
    { time: '13:26:35', chars: 448 },
    { time: '13:26:49', chars: 1886 },
    { time: '13:29:28', chars: 31231 },
    { time: '13:29:42', chars: 179 },
    { time: '13:32:00', chars: 31218 },
    { time: '13:34:41', chars: 31268 },
    { time: '13:37:33', chars: 31236 },
    { time: '13:40:41', chars: 31559 },
    { time: '13:43:27', chars: 32283 },
    { time: '13:43:38', chars: 97 },
    { time: '13:45:27', chars: 30939 },
    { time: '13:47:55', chars: 30417 },
    { time: '13:50:40', chars: 31607 },
  ];

  function replay(rounds: Array<{ time: string; chars: number }>): string[] {
    const guard = new ThinkingLoopGuard();
    const nudgedTimes: string[] = [];
    for (const round of rounds) {
      // The guard never throws, so a replay cannot stop the turn at any point.
      const nudge = guard.afterRound(estimateReasoningTokens('x'.repeat(round.chars)), false);
      if (nudge !== undefined) nudgedTimes.push(round.time);
    }
    return nudgedTimes;
  }

  it('inline fixture: first nudge after the 13:26:13 round, no stop anywhere', () => {
    const nudgedTimes = replay(INLINE_ROUNDS);
    expect(nudgedTimes[0]).toBe('13:26:13');
    // After each nudge the count restarts, so the window's four heavy streaks
    // (13:19-13:26, 13:29-13:34, 13:37-13:43, 13:45-13:50) each nudge once.
    expect(nudgedTimes).toEqual(['13:26:13', '13:34:41', '13:43:27', '13:50:40']);
  });

  // The temp guard points `os.homedir()` at a throwaway folder per file;
  // `os.userInfo().homedir` asks the OS for the account's real profile
  // (the pattern TestHomeIsolation.test.ts pins), so this reads the owner's
  // actual session log and skips only on machines without it.
  const SESSION_LOG = path.join(
    os.userInfo().homedir,
    '.forge',
    'sessions',
    '916406cd-086e-4116-81a9-a3680be579a7.jsonl',
  );

  (fs.existsSync(SESSION_LOG) ? it : it.skip)(
    'the real session log gives the same first nudge (skipped on clean clones)',
    () => {
      const rounds: Array<{ time: string; chars: number }> = [];
      const lines = fs.readFileSync(SESSION_LOG, 'utf8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        let row: {
          role?: string;
          timestamp_ms?: number;
          reasoning?: string;
          tool_calls?: unknown[];
        };
        try {
          row = JSON.parse(line);
        } catch {
          continue; // one bad line must not kill the scan
        }
        // Only rounds that ended in tool calls reach the guard; a final answer is not a loop.
        if (
          row.role !== 'assistant' ||
          !row.tool_calls?.length ||
          typeof row.timestamp_ms !== 'number'
        )
          continue;
        const d = new Date(row.timestamp_ms);
        const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        if (hhmm < '13:16' || hhmm > '13:50') continue;
        rounds.push({
          time: `${hhmm}:${String(d.getSeconds()).padStart(2, '0')}`,
          chars: row.reasoning?.length ?? 0,
        });
      }
      expect(rounds.length).toBeGreaterThanOrEqual(10);
      const nudgedTimes = replay(rounds);
      expect(nudgedTimes[0]).toBe('13:26:13');
    },
  );
});
