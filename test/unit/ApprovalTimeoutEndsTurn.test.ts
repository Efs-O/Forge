import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ToolCall } from '../../src/llm/types';

const { streamModelChatCompletion } = vi.hoisted(() => ({
  streamModelChatCompletion: vi.fn(),
}));
vi.mock('../../src/llm/ChatClient', () => ({ streamModelChatCompletion }));

import { APPROVAL_TIMEOUT_STOP_NOTICE, runToolCallingLoop } from '../../src/agent/ToolCallingLoop';

interface Handlers {
  onToken: (t: string) => void;
  onDone: (finishReason: string | null) => void;
  onToolCalls: (calls: ToolCall[]) => void;
}

/**
 * A model that would go on calling tools forever. `rounds` is the test's own
 * counter, not `mock.calls`: the counts below are the point of most of these
 * tests, and a module-level mock carries them across files.
 */
function scriptEndlessToolCalls(rounds: { model: number }): void {
  streamModelChatCompletion.mockImplementation(
    async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
      rounds.model += 1;
      h.onToken(`round ${rounds.model}`);
      h.onToolCalls([
        {
          id: `call_${rounds.model}`,
          type: 'function',
          // Distinct arguments each round: an identical repeat would trip
          // ToolLoopGuard instead, which is a different stop with its own test.
          function: { name: 'edit_file', arguments: `{"n":${rounds.model}}` },
        },
      ]);
      h.onDone('tool_calls');
    },
  );
}

function runOptions(
  messages: ChatMessage[],
  maxRounds: number,
  hooks: { shouldEndTurn?: () => boolean; onDispatch?: () => void } = {},
) {
  return {
    resolveBaseUrl: async () => 'http://localhost:0',
    model: { name: 'test-model' } as never,
    messages,
    getToolDefinitions: () => [{ type: 'function', function: { name: 'edit_file' } }] as never,
    dispatchToolCalls: async (calls: ToolCall[], msgs: ChatMessage[]) => {
      for (const c of calls) {
        // The calls already in flight finish and their results land, even on the
        // round that ends the turn: a stopped turn must not throw away finished work.
        msgs.push({
          role: 'tool',
          content: `edited ${c.id}`,
          tool_call_id: c.id,
          name: 'edit_file',
        });
      }
      hooks.onDispatch?.();
    },
    ...(hooks.shouldEndTurn ? { shouldEndTurn: hooks.shouldEndTurn } : {}),
    signal: new AbortController().signal,
    maxRounds,
    nativeTools: true,
  };
}

describe('a turn an unanswered approval card stops', () => {
  it('ends the turn after that round instead of asking the model for another', async () => {
    const rounds = { model: 0 };
    scriptEndlessToolCalls(rounds);
    let timedOut = false;
    const messages: ChatMessage[] = [{ role: 'user', content: 'refactor everything' }];

    const result = await runToolCallingLoop(
      runOptions(messages, 5, {
        // The card's timeout lands during the round's dispatch, which is where
        // `ToolApprovalService.timeout()` records it.
        onDispatch: () => {
          timedOut = true;
        },
        shouldEndTurn: () => timedOut,
      }) as never,
    );

    expect(result.finishReason).toBe('approval_timeout');
    expect(result.rounds).toBe(1);
    expect(result.hitRoundCap).toBe(false);
    expect(result.finalText).toBe(APPROVAL_TIMEOUT_STOP_NOTICE);
    // One model round, not five: the whole point of the fix.
    expect(rounds.model).toBe(1);
  });

  it('keeps the calls that finished and names the stop in the transcript', async () => {
    const rounds = { model: 0 };
    scriptEndlessToolCalls(rounds);
    const messages: ChatMessage[] = [{ role: 'user', content: 'refactor everything' }];

    await runToolCallingLoop(
      runOptions(messages, 5, {
        shouldEndTurn: () => true,
      }) as never,
    );

    // The round that stopped the turn still ran its call, and its result is there.
    expect(messages.filter((m) => m.role === 'tool')).toHaveLength(1);
    const last = messages[messages.length - 1];
    expect(last?.role).toBe('assistant');
    expect(String(last?.content)).toBe(APPROVAL_TIMEOUT_STOP_NOTICE);
  });

  it('still runs every round when no approval went unanswered', async () => {
    const rounds = { model: 0 };
    scriptEndlessToolCalls(rounds);
    const messages: ChatMessage[] = [{ role: 'user', content: 'refactor everything' }];

    const result = await runToolCallingLoop(
      runOptions(messages, 3, { shouldEndTurn: () => false }) as never,
    );

    expect(result.finishReason).toBe('max_rounds');
    expect(result.rounds).toBe(3);
    expect(rounds.model).toBe(3);
  });

  it('behaves as before when the turn carries no approval verdict', async () => {
    const rounds = { model: 0 };
    scriptEndlessToolCalls(rounds);
    const messages: ChatMessage[] = [{ role: 'user', content: 'refactor everything' }];

    const result = await runToolCallingLoop(runOptions(messages, 2) as never);

    expect(result.finishReason).toBe('max_rounds');
    expect(rounds.model).toBe(2);
  });
});
