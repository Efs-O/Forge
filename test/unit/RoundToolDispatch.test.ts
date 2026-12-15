import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ToolCall } from '../../src/llm/types';
import type { ModelConfig } from '../../src/config/types';
import type { ToolCallingLoopOptions } from '../../src/agent/toolCallingLoopTypes';
import { RoundToolDispatch } from '../../src/agent/RoundToolDispatch';
import { StreamedAssistantTurn } from '../../src/agent/StreamedAssistantTurn';
import { thinkingNudge } from '../../src/agent/ThinkingLoopGuard';

/** Heavy reasoning: 16000 characters -> ceil(16000/4) = 4000 estimated tokens. */
const HEAVY_REASONING = 'x'.repeat(16000);

function call(id: string, name: string, args: string): ToolCall {
  return { id, type: 'function', function: { name, arguments: args } };
}

interface HarnessConfig {
  /** Whether each dispatched round reports a successful mutating tool. */
  mutatingSucceeded: boolean;
  /** Switch mid-run: every round then dispatches the same call and result,
   * so ToolLoopGuard's identical-round check can fire at six rounds. */
  identicalRounds: boolean;
}

function harness(initial: Partial<HarnessConfig> = {}) {
  const cfg: HarnessConfig = {
    mutatingSucceeded: initial.mutatingSucceeded ?? false,
    identicalRounds: initial.identicalRounds ?? false,
  };
  const messages: ChatMessage[] = [{ role: 'user', content: 'do it' }];
  const repeated = vi.fn();
  let dispatchCount = 0;
  const options: ToolCallingLoopOptions = {
    resolveBaseUrl: async () => 'http://127.0.0.1:0',
    model: { name: 'test' } as ModelConfig,
    messages,
    getToolDefinitions: () => [],
    dispatchToolCalls: async (calls, target) => {
      dispatchCount += 1;
      const content = cfg.identicalRounds ? 'same result' : `result-${dispatchCount}`;
      target.push({ role: 'tool', content, tool_call_id: calls[0]?.id ?? 'c1' });
      return { mutatingSucceeded: cfg.mutatingSucceeded };
    },
    signal: new AbortController().signal,
    maxRounds: 40,
    nativeTools: true,
    onRepeatedCall: repeated,
  };
  const dispatcher = new RoundToolDispatch(options);
  const turn = new StreamedAssistantTurn(messages);
  const runRound = (reasoning: string, roundIndex: number): Promise<boolean> => {
    const calls = cfg.identicalRounds
      ? [call('c1', 'read_file', '{}')]
      : [call(`c${roundIndex}`, 'read_file', JSON.stringify({ query: `q${roundIndex}` }))];
    return dispatcher.run(turn, calls, '', reasoning);
  };
  const nudges = () => messages.filter((m) => m.role === 'user' && m.internal === true);
  return { cfg, messages, repeated, runRound, nudges };
}

describe('RoundToolDispatch thinking-loop guard (criteria 6, 7)', () => {
  it('12 heavy rounds without edits nudge at 3, 6, 9, 12 and never stop the turn', async () => {
    const h = harness();
    for (let round = 1; round <= 12; round++) {
      expect(await h.runRound(HEAVY_REASONING, round)).toBe(true);
    }
    const nudges = h.nudges();
    expect(nudges).toHaveLength(4);
    expect(nudges.every((m) => m.content === thinkingNudge())).toBe(true);
    expect(h.repeated).not.toHaveBeenCalled();
  });

  it('a loop-guard recovery does not reset the thinking counts', async () => {
    // Six identical read-only rounds trip ToolLoopGuard at round 6; every
    // round thinks heavily. The thinking nudge fires at round 3, and round 6
    // is the third heavy round of the next streak — it must still nudge even
    // though the loop guard recovered (and replaced itself) in that round.
    const h = harness({ identicalRounds: true });
    const results: boolean[] = [];
    for (let round = 1; round <= 8; round++) {
      results.push(await h.runRound(HEAVY_REASONING, round));
    }
    expect(results.every((kept) => kept === true)).toBe(true);
    const nudges = h.nudges().filter((m) => m.content === thinkingNudge());
    expect(nudges).toHaveLength(2);
    const recoveries = h.nudges().filter((m) => String(m.content).includes('The turn continues'));
    expect(recoveries).toHaveLength(1);
    expect(h.repeated).not.toHaveBeenCalled();
  });

  it('a thinking nudge does not reset the loop guard', async () => {
    // Rounds 1-3 (unique heavy) nudge the thinking guard at round 3. Rounds
    // 4-9 are identical: ToolLoopGuard must still throw at round 9, six
    // identical rounds after the thinking nudge, proving the nudge did not
    // reset its records. The thinking guard also nudges at rounds 6 and 9.
    const h = harness();
    for (let round = 1; round <= 3; round++) {
      expect(await h.runRound(HEAVY_REASONING, round)).toBe(true);
    }
    h.cfg.identicalRounds = true;
    const results: boolean[] = [];
    for (let round = 4; round <= 9; round++) {
      results.push(await h.runRound(HEAVY_REASONING, round));
    }
    expect(results.every((kept) => kept === true)).toBe(true);
    expect(h.nudges().filter((m) => m.content === thinkingNudge())).toHaveLength(3);
    expect(h.nudges().filter((m) => String(m.content).includes('The turn continues'))).toHaveLength(
      1,
    );
    expect(h.repeated).not.toHaveBeenCalled();
  });

  it('a fresh dispatcher starts at 0: no module-level state', async () => {
    const first = harness();
    const second = harness();
    for (let round = 1; round <= 2; round++) {
      await first.runRound(HEAVY_REASONING, round);
      await second.runRound(HEAVY_REASONING, round + 100);
    }
    // Second dispatcher has only seen two heavy rounds: nothing yet.
    expect(second.nudges()).toHaveLength(0);
    // First dispatcher's third heavy round nudges — its count survived the
    // other dispatcher running beside it.
    expect(await first.runRound(HEAVY_REASONING, 3)).toBe(true);
    expect(first.nudges()).toHaveLength(1);
    expect(second.nudges()).toHaveLength(0);
  });

  it('a successful mutation keeps the guard silent', async () => {
    const h = harness({ mutatingSucceeded: true });
    for (let round = 1; round <= 12; round++) {
      await h.runRound(HEAVY_REASONING, round);
    }
    expect(h.nudges()).toHaveLength(0);
    expect(h.repeated).not.toHaveBeenCalled();
  });
});
