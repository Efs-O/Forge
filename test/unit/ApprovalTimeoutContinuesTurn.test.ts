import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ToolCall } from '../../src/llm/types';

const { streamModelChatCompletion } = vi.hoisted(() => ({
  streamModelChatCompletion: vi.fn(),
}));
vi.mock('../../src/llm/ChatClient', () => ({ streamModelChatCompletion }));

import { runToolCallingLoop } from '../../src/agent/ToolCallingLoop';
import { ToolApprovalService } from '../../src/sidebar/approval/ToolApprovalService';
import {
  ToolApprovalPolicyDenied,
  toolApprovalResult,
} from '../../src/sidebar/approval/toolApprovalOutcome';
import type { HostToWebview } from '../../src/sidebar/messageBridge';

interface Handlers {
  onToken: (t: string) => void;
  onDone: (finishReason: string | null) => void;
  onToolCalls: (calls: ToolCall[]) => void;
}

describe('an unanswered approval card keeps the turn going', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('caps overlong timeout detail at 200 chars and keeps finish-remaining-steps wording', () => {
    const longDetail = 'x'.repeat(250);
    const result = toolApprovalResult('shell', {
      kind: 'timeout',
      minutes: 5,
      detail: longDetail,
    });
    expect(result).toBe(
      `Not run: nobody answered the approval for shell (${'x'.repeat(197)}...) within 5 min. ` +
        'Do not retry it this turn. Finish the remaining steps, then list this one as not done in your final reply.',
    );

    const carriedLong = toolApprovalResult('write_file', {
      kind: 'timeout',
      minutes: 5,
      carried: true,
      detail: longDetail,
    });
    expect(carriedLong).toBe(
      `Not run: this write_file (${'x'.repeat(197)}...) call needs the approval that went unanswered earlier in this turn (5 min), so no new card was shown. ` +
        'Do not retry it this turn. Finish the remaining steps, then list this one as not done in your final reply.',
    );
  });

  it('leaves unattended policy refusals unchanged', () => {
    const unattended = new ToolApprovalPolicyDenied('shell', {
      job: false,
      allowPath: 'approvals.unattended_job.allow',
      approvalKey: 'tool:shell',
    });
    expect(unattended.message).not.toContain('nobody answered the approval');
    expect(unattended.message).not.toContain('This turn stops here');
    expect(unattended.message).toContain('approvals.unattended_job.allow');
  });

  it('runs the next round after a card times out, carries same-key refusals, cards different keys, and finishes normally', async () => {
    vi.useFakeTimers();
    const posted: HostToWebview[] = [];
    const service = new ToolApprovalService(
      (message) => posted.push(message),
      () => ({}) as never,
      undefined,
      () => 5,
    );
    service.addSink({ requested: vi.fn(), resolved: vi.fn() });
    const convId = 'conv-timeout-continue';
    service.beginTurn(convId);

    const seenToolMessagesPerRound: ChatMessage[][] = [];
    let roundCounter = 0;

    streamModelChatCompletion.mockImplementation(
      async (_url: string, req: { messages: ChatMessage[] }, _model: unknown, h: Handlers) => {
        roundCounter += 1;
        seenToolMessagesPerRound.push(
          req.messages.filter((m) => m.role === 'tool').map((m) => ({ ...m })),
        );

        if (roundCounter === 1) {
          h.onToolCalls([
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'shell', arguments: '{"command":"git status"}' },
            },
          ]);
          h.onDone('tool_calls');
          return;
        }
        if (roundCounter === 2) {
          // Second round: (a) same carry key is refused at once with its own detail,
          // (b) a different approval key still raises its own card.
          h.onToolCalls([
            {
              id: 'call_2',
              type: 'function',
              function: { name: 'shell', arguments: '{"command":"git diff"}' },
            },
            {
              id: 'call_3',
              type: 'function',
              function: { name: 'write_file', arguments: '{"path":"README.md"}' },
            },
          ]);
          h.onDone('tool_calls');
          return;
        }

        h.onToken('Completed the remaining steps; git status and git diff were not run.');
        h.onDone('stop');
      },
    );

    const messages: ChatMessage[] = [{ role: 'user', content: 'check status and update readme' }];
    const onDone = vi.fn();

    const loopPromise = runToolCallingLoop({
      resolveBaseUrl: async () => 'http://localhost:0',
      model: { name: 'test-model' } as never,
      messages,
      getToolDefinitions: () =>
        [
          { type: 'function', function: { name: 'shell' } },
          { type: 'function', function: { name: 'write_file' } },
        ] as never,
      dispatchToolCalls: async (calls: ToolCall[], msgs: ChatMessage[]) => {
        for (const call of calls) {
          const args = JSON.parse(call.function.arguments) as Record<string, string>;
          const detail =
            call.function.name === 'shell' ? (args['command'] ?? '') : (args['path'] ?? '');
          const outcome = await service.request(call.function.name, detail, true, convId);
          if (outcome === 'approved') {
            msgs.push({
              role: 'tool',
              content: `ran ${call.function.name}: ${detail}`,
              tool_call_id: call.id,
              name: call.function.name,
            });
          } else {
            msgs.push({
              role: 'tool',
              content: toolApprovalResult(call.function.name, outcome),
              tool_call_id: call.id,
              name: call.function.name,
            });
          }
        }
      },
      onDone,
      signal: new AbortController().signal,
      maxRounds: 5,
      nativeTools: true,
    } as never);

    // Round 1 raises card 1 (`shell: git status`); let it time out after 5 min.
    await vi.waitFor(() => {
      expect(service.pending()?.detail).toBe('git status');
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    // Round 2: `call_2` (`shell: git diff`) is carried immediately with no card;
    // `call_3` (`write_file: README.md`) needs a different approval and raises card 2.
    await vi.waitFor(() => {
      expect(service.pending()?.toolName).toBe('write_file');
      expect(service.pending()?.detail).toBe('README.md');
    });
    const secondCard = service.pending();
    if (!secondCard) throw new Error('expected second approval card for write_file');
    service.resolve(secondCard.id, 'approve', 'webview');

    const result = await loopPromise;

    expect(result.finishReason).toBe('stop');
    expect(result.rounds).toBe(3);
    expect(result.hitRoundCap).toBe(false);
    expect(result.finalText).toBe(
      'Completed the remaining steps; git status and git diff were not run.',
    );
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith('stop');

    // Exactly two cards were ever shown (one for shell, one for write_file).
    const cardsShown = posted.filter((m) => m.type === 'confirmRequest');
    expect(cardsShown).toHaveLength(2);

    // Round 2 saw the exact direct timeout result for round 1's shell call.
    const round2ToolMsgs = seenToolMessagesPerRound[1] ?? [];
    expect(round2ToolMsgs).toHaveLength(1);
    expect(round2ToolMsgs[0]?.content).toBe(
      'Not run: nobody answered the approval for shell (git status) within 5 min. ' +
        'Do not retry it this turn. Finish the remaining steps, then list this one as not done in your final reply.',
    );

    // Round 3 saw the carried refusal for `git diff` and the approved result for `README.md`.
    const round3ToolMsgs = seenToolMessagesPerRound[2] ?? [];
    expect(round3ToolMsgs).toHaveLength(3);
    expect(round3ToolMsgs[1]?.content).toBe(
      'Not run: this shell (git diff) call needs the approval that went unanswered earlier in this turn (5 min), so no new card was shown. ' +
        'Do not retry it this turn. Finish the remaining steps, then list this one as not done in your final reply.',
    );
    expect(round3ToolMsgs[2]?.content).toBe('ran write_file: README.md');
  });
});
