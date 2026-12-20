import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ToolCall } from '../../src/llm/types';
import {
  chatMessagesFromSlim,
  slimPersistMessages,
} from '../../src/sidebar/conversation/sessionTypes';
import { displayPersistMessages } from '../../src/sidebar/conversation/sessionProjections';
import { applyCompactionWindow } from '../../src/sidebar/compaction/compactionWindow';
import type { CompactionState } from '../../src/sidebar/compaction/compactionTypes';
import { mergeSyncedMessages } from '../../webview-ui/src/messageOps';

const { streamModelChatCompletion } = vi.hoisted(() => ({
  streamModelChatCompletion: vi.fn(),
}));
vi.mock('../../src/llm/ChatClient', () => ({ streamModelChatCompletion }));

import { runToolCallingLoop } from '../../src/agent/ToolCallingLoop';
import {
  OUTPUT_BUDGET_EXHAUSTED_NOTICE,
  REASONING_ONLY_STOP_NOTICE,
  REASONING_STOP_RETRY_NUDGE,
} from '../../src/agent/truncationRecovery';

interface Handlers {
  onToken: (t: string) => void;
  onReasoning: (t: string) => void;
  onDone: (finishReason: string | null) => void;
  onToolCalls: (calls: ToolCall[]) => void;
  onUsage?: (usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  }) => void;
}

const CALL: ToolCall = {
  id: 'call_1',
  type: 'function',
  function: { name: 'read_file', arguments: '{}' },
};

/** Round 1 reasons then calls a tool; round 2 reasons then answers. */
function scriptTwoRounds(): void {
  let round = 0;
  streamModelChatCompletion.mockImplementation(
    async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
      round += 1;
      if (round === 1) {
        h.onReasoning('round one thinking');
        h.onToolCalls([CALL]);
        h.onDone('tool_calls');
      } else {
        h.onReasoning('round two thinking');
        h.onToken('final answer');
        h.onDone('stop');
      }
    },
  );
}

function runOptions(messages: ChatMessage[]) {
  return {
    resolveBaseUrl: async () => 'http://localhost:0',
    model: { name: 'test-model' } as never,
    messages,
    getToolDefinitions: () => [{ type: 'function', function: { name: 'read_file' } }] as never,
    dispatchToolCalls: async (calls: ToolCall[], msgs: ChatMessage[]) => {
      for (const c of calls) {
        msgs.push({
          role: 'tool',
          content: 'file contents',
          tool_call_id: c.id,
          name: 'read_file',
        });
      }
    },
    signal: new AbortController().signal,
    maxRounds: 5,
    nativeTools: true,
  };
}

describe('ToolCallingLoop reasoning retention', () => {
  beforeEach(() => {
    streamModelChatCompletion.mockReset();
  });

  // rawReasoning resets each round, so a round that ended in a tool call used to
  // discard its thinking entirely — only the final round's reasoning survived.
  it('attaches the round reasoning to the tool-call assistant turn', async () => {
    scriptTwoRounds();
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    await runToolCallingLoop(runOptions(messages) as never);

    const assistants = messages.filter((m) => m.role === 'assistant');
    expect(assistants).toHaveLength(2);

    const toolTurn = assistants[0]!;
    expect(toolTurn.content).toBeNull();
    expect(toolTurn.tool_calls).toHaveLength(1);
    expect(toolTurn.reasoning).toBe('round one thinking');

    const finalTurn = assistants[1]!;
    expect(finalTurn.content).toBe('final answer');
    expect(finalTurn.reasoning).toBe('round two thinking');
  });

  it('retains visible commentary from a round that ends with a tool call', async () => {
    let round = 0;
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        round += 1;
        if (round === 1) {
          h.onReasoning('Checking what remains.');
          h.onToken('Now the docs — index.html control grids and README.');
          h.onToolCalls([CALL]);
          h.onDone('tool_calls');
        } else {
          h.onToken('Done.');
          h.onDone('stop');
        }
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];

    await runToolCallingLoop(runOptions(messages) as never);

    expect(messages.filter((m) => m.role === 'assistant')).toEqual([
      expect.objectContaining({
        role: 'assistant',
        content: 'Now the docs — index.html control grids and README.',
        reasoning: 'Checking what remains.',
        tool_calls: [CALL],
        createdAt: expect.any(Number),
      }),
      expect.objectContaining({
        role: 'assistant',
        content: 'Done.',
        createdAt: expect.any(Number),
      }),
    ]);
  });

  it('keeps streamed text from an incomplete round when auto-compaction syncs the transcript', async () => {
    let requestCount = 0;
    const requests: ChatMessage[][] = [];
    streamModelChatCompletion.mockImplementation(
      async (_url: string, request: { messages: ChatMessage[] }, _model: unknown, h: Handlers) => {
        requestCount++;
        requests.push(request.messages);
        if (requestCount === 1) {
          h.onReasoning('I was checking the current state.');
          h.onToken('Partial progress before the context refusal.');
          throw new Error('exceeds the available context size');
        }
        h.onToken('Continued after compaction.');
        h.onDone('stop');
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    let compactions = 0;
    let compaction: CompactionState | undefined;

    await runToolCallingLoop({
      ...runOptions(messages),
      prepareMessages: (current: ChatMessage[]) => applyCompactionWindow(current, compaction),
      compactMidTurn: async ({ exhausted }: { exhausted: boolean }) => {
        if (!exhausted) return false;
        compactions++;
        expect(
          messages.some(
            (message) =>
              message.role === 'assistant' &&
              typeof message.content === 'string' &&
              message.content.includes('Partial progress before the context refusal.'),
          ),
        ).toBe(true);
        const partial = messages.find(
          (message) =>
            message.role === 'assistant' &&
            typeof message.content === 'string' &&
            message.content.includes('Partial progress before the context refusal.'),
        )!;
        compaction = {
          summary: `Summary captured: ${partial.content}`,
          fromIndex: messages.length,
          generation: 1,
        };
        messages.push({ role: 'user', content: 'Continue from the summary.', internal: true });
        return true;
      },
    } as never);

    expect(compactions).toBe(1);
    expect(requests[1]).toContainEqual(
      expect.objectContaining({
        role: 'assistant',
        content: expect.stringContaining(
          'Summary captured: Partial progress before the context refusal.',
        ),
      }),
    );
    const restored = chatMessagesFromSlim(slimPersistMessages(messages));
    const displayed = displayPersistMessages(restored);
    expect(displayed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          content: 'Partial progress before the context refusal.',
        }),
        expect.objectContaining({
          role: 'assistant',
          content: '',
          reasoning: 'I was checking the current state.',
        }),
      ]),
    );
    expect(mergeSyncedMessages([], displayed)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          content: 'Partial progress before the context refusal.',
        }),
        expect.objectContaining({
          role: 'assistant',
          content: '',
          reasoning: 'I was checking the current state.',
        }),
      ]),
    );
  });

  it('drains tells after tool results and before the next request', async () => {
    let round = 0;
    const requests: ChatMessage[][] = [];
    const drain = vi.fn().mockResolvedValueOnce({
      messages: [{ role: 'user', content: 'also update the changelog', midTurn: true }],
    });
    streamModelChatCompletion.mockImplementation(
      async (_url: string, request: { messages: ChatMessage[] }, _model: unknown, h: Handlers) => {
        requests.push(request.messages.map((message) => ({ ...message })));
        round += 1;
        if (round === 1) {
          h.onToolCalls([CALL]);
          h.onDone('tool_calls');
        } else {
          h.onToken('Done.');
          h.onDone('stop');
        }
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];

    await runToolCallingLoop({ ...runOptions(messages), drainTells: drain } as never);

    expect(drain).toHaveBeenCalledOnce();
    expect(messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'user',
      'assistant',
    ]);
    expect(requests[1]?.[3]).toMatchObject({
      role: 'user',
      content: 'also update the changelog',
      midTurn: true,
    });
  });

  it('does not drain tells on a no-tool turn', async () => {
    const drain = vi.fn();
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _request: unknown, _model: unknown, h: Handlers) => {
        h.onToken('Done.');
        h.onDone('stop');
      },
    );

    await runToolCallingLoop({
      ...runOptions([{ role: 'user', content: 'go' }]),
      drainTells: drain,
    } as never);

    expect(drain).not.toHaveBeenCalled();
  });

  it('settles a claim only after the injected message is persisted', async () => {
    // The real invariant: by the time settle runs, the injected mid-turn message
    // is already on the transcript. A crash in between leaves the record
    // `running` for restart recovery. We assert that directly rather than the
    // exact persist sequence (the loop persists the assistant tool-call turn and
    // tool result before draining tells, so the count is an implementation detail).
    let injectedOnTranscriptAtSettle = false;
    const settle = vi.fn(async () => {
      injectedOnTranscriptAtSettle = messages.some(
        (m) => m.role === 'user' && m.content === 'seen' && m.midTurn === true,
      );
    });
    const drain = vi.fn().mockResolvedValueOnce({
      messages: [{ role: 'user', content: 'seen', midTurn: true }],
      settle,
    });
    let round = 0;
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _request: unknown, _model: unknown, h: Handlers) => {
        round += 1;
        if (round === 1) {
          h.onToolCalls([CALL]);
          h.onDone('tool_calls');
        } else {
          h.onToken('Done.');
          h.onDone('stop');
        }
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];

    await runToolCallingLoop({
      ...runOptions(messages),
      drainTells: drain,
      onMessagesChanged: () => undefined,
    } as never);

    expect(settle).toHaveBeenCalledOnce();
    expect(injectedOnTranscriptAtSettle).toBe(true);
  });

  it('surfaces a failing tell source even when no messages are drained', async () => {
    // A failing source yields no messages, but its error must still surface:
    // the loop runs settle unconditionally, and settle rethrows the source error.
    const boom = new Error('remote tell source failed');
    const drain = vi.fn().mockResolvedValue({
      messages: [],
      settle: async () => {
        throw boom;
      },
    });
    let round = 0;
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _request: unknown, _model: unknown, h: Handlers) => {
        round += 1;
        if (round === 1) {
          h.onToolCalls([CALL]);
          h.onDone('tool_calls');
        } else {
          h.onToken('Done.');
          h.onDone('stop');
        }
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];

    await expect(
      runToolCallingLoop({
        ...runOptions(messages),
        drainTells: drain,
      } as never),
    ).rejects.toThrow('remote tell source failed');
    expect(drain).toHaveBeenCalledOnce();
  });

  it('does not narrate before an ask_user question to remote surfaces', async () => {
    const askUser: ToolCall = {
      id: 'question_1',
      type: 'function',
      function: {
        name: 'ask_user',
        arguments:
          '{"questions":[{"question":"Pick one","options":[{"label":"1"},{"label":"2"}]}]}',
      },
    };
    const narrate = vi.fn();
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        h.onToken('I need your choice.');
        h.onToolCalls([askUser]);
        h.onDone('tool_calls');
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];

    await runToolCallingLoop({
      ...runOptions(messages),
      onRoundNarration: narrate,
      maxRounds: 1,
    } as never);

    expect(narrate).not.toHaveBeenCalled();
    expect(messages[1]).toMatchObject({ content: 'I need your choice.' });
  });

  it('still narrates a mixed round that does real work alongside ask_user', async () => {
    const askUser: ToolCall = {
      id: 'question_1',
      type: 'function',
      function: {
        name: 'ask_user',
        arguments:
          '{"questions":[{"question":"Pick one","options":[{"label":"1"},{"label":"2"}]}]}',
      },
    };
    const narrate = vi.fn();
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        h.onToken('Wrote the file; now I need your choice.');
        h.onToolCalls([CALL, askUser]);
        h.onDone('tool_calls');
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];

    await runToolCallingLoop({
      ...runOptions(messages),
      onRoundNarration: narrate,
      maxRounds: 1,
    } as never);

    // The round did real work (read_file), so its commentary reaches remote
    // surfaces even though it also ends in a question.
    expect(narrate).toHaveBeenCalledTimes(1);
    expect(narrate).toHaveBeenCalledWith('Wrote the file; now I need your choice.');
  });

  it('writes reasoning into the real transcript while it is still streaming', async () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    let streamedSnapshot: ChatMessage[] = [];
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        h.onReasoning('Now the docs — index.html control grids and README.');
        streamedSnapshot = messages.map((message) => ({ ...message }));
        h.onToken('Done.');
        h.onDone('stop');
      },
    );

    await runToolCallingLoop(runOptions(messages) as never);

    expect(streamedSnapshot).toEqual([
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: '',
        reasoning: 'Now the docs — index.html control grids and README.',
        createdAt: expect.any(Number),
      },
    ]);
    expect(messages).toEqual([
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: 'Done.',
        reasoning: 'Now the docs — index.html control grids and README.',
        createdAt: expect.any(Number),
      },
    ]);
  });

  it('omits reasoning on a tool-call turn when the round produced none', async () => {
    let round = 0;
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        round += 1;
        if (round === 1) {
          h.onToolCalls([CALL]);
          h.onDone('tool_calls');
        } else {
          h.onToken('done');
          h.onDone('stop');
        }
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    await runToolCallingLoop(runOptions(messages) as never);

    const toolTurn = messages.filter((m) => m.role === 'assistant')[0]!;
    expect(toolTurn.tool_calls).toHaveLength(1);
    expect('reasoning' in toolTurn).toBe(false);
  });

  it('reports transcript mutations before and after a tool dispatch', async () => {
    scriptTwoRounds();
    const changed = vi.fn();

    await runToolCallingLoop({
      ...runOptions([{ role: 'user', content: 'go' }]),
      onMessagesChanged: changed,
    } as never);

    // Tool-call assistant turn, tool result, then final assistant reply.
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it('requests and forwards the provider usage for each model call', async () => {
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        // Reasoning appends an assistant row before usage arrives. The request
        // snapshot must still contain only the messages that were sent.
        h.onReasoning('thinking before usage');
        h.onUsage?.({ prompt_tokens: 123, completion_tokens: 4, total_tokens: 127 });
        h.onToken('done');
        h.onDone('stop');
      },
    );
    const onUsage = vi.fn();

    await runToolCallingLoop({
      ...runOptions([{ role: 'user', content: 'go' }]),
      includeUsage: true,
      onUsage,
    } as never);

    const request = streamModelChatCompletion.mock.calls[0]![1] as {
      messages: ChatMessage[];
      tools: unknown[];
      stream_options?: { include_usage?: boolean };
    };
    expect(request.messages).toEqual([{ role: 'user', content: 'go' }]);
    expect(request.tools).toEqual(expect.any(Array));
    expect(request.stream_options).toEqual({ include_usage: true });
    expect(onUsage).toHaveBeenCalledWith(
      { prompt_tokens: 123, completion_tokens: 4, total_tokens: 127 },
      expect.objectContaining({
        messageCount: 1,
        prefix: JSON.stringify([{ role: 'user', content: 'go' }]),
        tools: JSON.stringify(request.tools),
        model: 'test-model',
      }),
    );
  });

  it('does not marker-match the answer when the engine already split reasoning', async () => {
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        h.onReasoning('the thinking');
        h.onToken('the tag <think> is quoted in the answer');
        h.onDone('stop');
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    await runToolCallingLoop({ ...runOptions(messages), stripThinkingChannels: true } as never);

    const assistant = messages.filter((m) => m.role === 'assistant')[0]!;
    // The engine sent reasoning_content, so the answer passes through whole:
    // marker matching would flip on the quoted open tag and eat the rest.
    expect(assistant.content).toBe('the tag <think> is quoted in the answer');
  });
});

describe('engineSplit lifecycle (validator probes)', () => {
  beforeEach(() => {
    streamModelChatCompletion.mockReset();
  });

  it('B1 documents the live-display gap: pre-reasoning tokens are marker-matched', async () => {
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        h.onToken('Hello ');
        h.onToken('<think>quoted ');
        h.onReasoning('r');
        h.onToken('world');
        h.onDone('stop');
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const live: string[] = [];
    await runToolCallingLoop({
      ...runOptions(messages),
      stripThinkingChannels: true,
      onToken: (t: string) => void live.push(t),
    } as never);
    const assistant = messages.filter((m) => m.role === 'assistant')[0]!;
    // The persisted message keeps the whole raw text (strip=false once the engine
    // split). The live view can gap: tokens before the first reasoning token were
    // marker-matched, and the open tag there flipped the channel. Left as is:
    // closing it needs gap tracking through the router/structured/html/suggestion
    // chain, or a re-emit that duplicates already-live text.
    expect(assistant.content).toBe('Hello <think>quoted world');
    expect(live.join('')).toBe('Hello world');
  });

  it('B3: an engine without reasoning_content keeps marker splitting', async () => {
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        h.onToken('Visible<think>hidden</think> tail');
        h.onDone('stop');
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const live: string[] = [];
    await runToolCallingLoop({
      ...runOptions(messages),
      stripThinkingChannels: true,
      onToken: (t: string) => void live.push(t),
    } as never);
    const assistant = messages.filter((m) => m.role === 'assistant')[0]!;
    expect(live.join('')).toBe('Visible tail');
    expect(assistant.content).toBe('Visible tail');
  });

  it('B4: resetForFallback clears engineSplit and the stripper for the fallback round', async () => {
    let attempt = 0;
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        attempt += 1;
        if (attempt === 1) {
          h.onReasoning('thinking');
          h.onToken('pre-fallback ');
          throw new Error('HTTP 500: Failed to parse tool call arguments as JSON');
        }
        h.onToken('<think>quoted `</think>` tag\n</think>answer');
        h.onDone('stop');
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    await runToolCallingLoop({ ...runOptions(messages), stripThinkingChannels: true } as never);
    const assistant = messages.filter((m) => m.role === 'assistant')[0]!;
    // If engineSplit were not reset, strip would stay false and the final content
    // would be the whole raw fallback text instead of 'answer'.
    expect(attempt).toBe(2);
    expect(assistant.content).toBe('answer');
  });

  it('B4b: resetForFallback clears active quote-split guard state and partial close carry', async () => {
    let attempt = 0;
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        attempt += 1;
        if (attempt === 1) {
          h.onReasoning('thinking `');
          h.onToken('` leaked </th');
          throw new Error('HTTP 500: Failed to parse tool call arguments as JSON');
        }
        // Emit reasoning on attempt 2 so engineSplit becomes true; a stale
        // active quoteSplit from attempt 1 would intercept attempt 2's content.
        h.onReasoning('ok');
        h.onToken('`code` answer');
        h.onDone('stop');
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const live: string[] = [];
    await runToolCallingLoop({
      ...runOptions(messages),
      onToken: (t: string) => void live.push(t),
    } as never);
    const assistant = messages.filter((m) => m.role === 'assistant')[0]!;
    expect(attempt).toBe(2);
    expect(live.join('')).toBe('`code` answer');
    expect(assistant.content).toBe('`code` answer');
    expect(assistant.reasoning).not.toContain('</th');
    expect(assistant.reasoning).not.toContain('thinking `');
  });

  it('B5: engine split keeps a genuine inline think block literal', async () => {
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        h.onReasoning('r');
        h.onToken('before <think>inner</think> after');
        h.onDone('stop');
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    await runToolCallingLoop({ ...runOptions(messages), stripThinkingChannels: true } as never);
    const assistant = messages.filter((m) => m.role === 'assistant')[0]!;
    expect(assistant.content).toBe('before <think>inner</think> after');
  });

  it('B6: a new round gets a fresh router: a stray backtick does not poison the next round', async () => {
    let round = 0;
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        round += 1;
        if (round === 1) {
          h.onToken('use a ` stray backtick here');
          h.onToolCalls([CALL]);
          h.onDone('tool_calls');
        } else {
          h.onToken('<think>clean thinking</think>answer');
          h.onDone('stop');
        }
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    await runToolCallingLoop({ ...runOptions(messages), stripThinkingChannels: true } as never);
    const assistants = messages.filter((m) => m.role === 'assistant');
    const last = assistants[assistants.length - 1]!;
    expect(last.content).toBe('answer');
  });
});

describe('quote-split reasoning guard (A1–A5)', () => {
  beforeEach(() => {
    streamModelChatCompletion.mockReset();
  });

  it('quote split: leaked continuation stays out of the answer', async () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const live: string[] = [];
    const reasoningLive: string[] = [];
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        h.onReasoning('the template writes `');
        h.onToken('` which closes the tag and leaks more thinking');
        h.onToken('</think>');
        h.onToken('Real answer.');
        h.onDone('stop');
      },
    );

    await runToolCallingLoop({
      ...runOptions(messages),
      onToken: (t: string) => void live.push(t),
      onReasoning: (t: string) => void reasoningLive.push(t),
    } as never);

    const assistant = messages.filter((m) => m.role === 'assistant')[0]!;
    expect(live.join('')).toBe('Real answer.');
    expect(assistant.content).toBe('Real answer.');
    expect(reasoningLive.join('')).toBe(
      'the template writes `` which closes the tag and leaks more thinking',
    );
    expect(assistant.reasoning).toBe(
      'the template writes `` which closes the tag and leaks more thinking',
    );
  });

  it.each([
    [
      'open inline code closing later in first line (row 565)',
      'explaining `',
      'answer`? still thinking',
    ],
    ['open double quote closing on first line', 'say "', 'tag" still thinking'],
    ['open single quote closing at first char (row 606)', "quote '", "' still thinking"],
    ['open single quote followed by backtick (row 107)', "quote '", '` still thinking'],
  ])('A1 triggers on %s', async (_label, reasoning, leaked) => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const live: string[] = [];
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        h.onReasoning(reasoning);
        h.onToken(leaked);
        h.onToken('</think>OK');
        h.onDone('stop');
      },
    );

    await runToolCallingLoop({
      ...runOptions(messages),
      onToken: (t: string) => void live.push(t),
    } as never);

    const assistant = messages.filter((m) => m.role === 'assistant')[0]!;
    expect(live.join('')).toBe('OK');
    expect(assistant.content).toBe('OK');
    expect(assistant.reasoning).toBe(reasoning + leaked);
  });

  it('A2: quoted markers inside leaked text stay thinking; split real marker ends it; trailing visible char flushes', async () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const live: string[] = [];
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        h.onReasoning('see `');
        h.onToken('` and `</think>` still thinking </th');
        h.onToken('ink>Answer<');
        h.onDone('stop');
      },
    );

    await runToolCallingLoop({
      ...runOptions(messages),
      onToken: (t: string) => void live.push(t),
    } as never);

    const assistant = messages.filter((m) => m.role === 'assistant')[0]!;
    expect(live.join('')).toBe('Answer<');
    expect(assistant.content).toBe('Answer<');
    expect(assistant.reasoning).toBe('see `` and `</think>` still thinking ');
  });

  it('A3: mis-split round with no real marker and a tool call dispatches the tool with empty content', async () => {
    let round = 0;
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        round += 1;
        if (round === 1) {
          h.onReasoning('check `');
          h.onToken('` leaked reasoning before tool call');
          h.onToolCalls([CALL]);
          h.onDone('tool_calls');
        } else {
          h.onToken('Done.');
          h.onDone('stop');
        }
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const live: string[] = [];

    await runToolCallingLoop({
      ...runOptions(messages),
      onToken: (t: string) => void live.push(t),
    } as never);

    const assistants = messages.filter((m) => m.role === 'assistant');
    expect(assistants).toHaveLength(2);
    expect(assistants[0]!.content).toBeNull();
    expect(assistants[0]!.tool_calls).toHaveLength(1);
    expect(assistants[0]!.reasoning).toBe('check `` leaked reasoning before tool call');
    expect(live.join('')).toBe('Done.');
  });

  it.each([
    ['no open enclosure', 'plain reasoning', '`code` answer'],
    ['reasoning ending at a newline', 'stray `\n', '`code` answer'],
    ['closed code span', 'used `foo`', '`code` answer'],
    ['open enclosure never closes on first line', 'stray `', 'honest answer\nsecond line'],
  ])('A4: no false trigger for %s', async (_label, reasoning, content) => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const live: string[] = [];
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        h.onReasoning(reasoning);
        h.onToken(content);
        h.onDone('stop');
      },
    );

    await runToolCallingLoop({
      ...runOptions(messages),
      onToken: (t: string) => void live.push(t),
    } as never);

    const assistant = messages.filter((m) => m.role === 'assistant')[0]!;
    expect(live.join('')).toBe(content);
    expect(assistant.content).toBe(content);
  });

  it('A4: undecided head buffer is released visible when the stream ends', async () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const live: string[] = [];
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        h.onReasoning('stray `');
        h.onToken('short reply');
        h.onDone('stop');
      },
    );

    await runToolCallingLoop({
      ...runOptions(messages),
      onToken: (t: string) => void live.push(t),
    } as never);

    const assistant = messages.filter((m) => m.role === 'assistant')[0]!;
    expect(live.join('')).toBe('short reply');
    expect(assistant.content).toBe('short reply');
  });

  it('A4/A5: with stripThinkingChannels true, a quote-split round hides leaked text and runs no retry nudge', async () => {
    let calls = 0;
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        calls += 1;
        h.onReasoning('template `');
        h.onToken('` leaked text with no real end');
        h.onDone('stop');
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const live: string[] = [];

    const result = await runToolCallingLoop({
      ...runOptions(messages),
      stripThinkingChannels: true,
      onToken: (t: string) => void live.push(t),
    } as never);

    expect(calls).toBe(1);
    expect(live.join('')).toBe('');
    expect(result.finalText).toBe('');
    expect(result.stoppedWhileReasoning).toBeUndefined();
    expect(messages.some((m) => m.internal === true)).toBe(false);
    expect(messages.some((m) => m.content === REASONING_ONLY_STOP_NOTICE)).toBe(false);
    expect(messages.filter((m) => m.role === 'assistant')).toHaveLength(0);
  });

  it('A5: quote-split stop with no real close retries once with nudge, then records REASONING_ONLY_STOP_NOTICE', async () => {
    let calls = 0;
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        calls += 1;
        h.onReasoning('loop `');
        h.onToken('` leaked thinking without close');
        h.onDone('stop');
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const live: string[] = [];

    const result = await runToolCallingLoop({
      ...runOptions(messages),
      onToken: (t: string) => void live.push(t),
    } as never);

    expect(calls).toBe(2);
    expect(live.join('')).toBe('');
    expect(result.finalText).toBe('');
    expect(result.stoppedWhileReasoning).toBe(true);
    const nudges = messages.filter(
      (m) =>
        m.role === 'user' &&
        m.internal === true &&
        typeof m.content === 'string' &&
        m.content.startsWith(REASONING_STOP_RETRY_NUDGE),
    );
    expect(nudges).toHaveLength(1);
    const notices = messages.filter(
      (m) => m.role === 'assistant' && m.content === REASONING_ONLY_STOP_NOTICE,
    );
    expect(notices).toHaveLength(1);
  });

  it('A5: quote-split finish_reason length follows the output budget exhausted notice path', async () => {
    let calls = 0;
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _req: unknown, _model: unknown, h: Handlers) => {
        calls += 1;
        h.onReasoning('cut `');
        h.onToken('` leaked until length');
        h.onDone('length');
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const live: string[] = [];

    const result = await runToolCallingLoop({
      ...runOptions(messages),
      onToken: (t: string) => void live.push(t),
    } as never);

    expect(calls).toBe(1);
    expect(live.join('')).toBe('');
    expect(result.stoppedWhileReasoning).toBe(false);
    expect(messages.some((m) => m.content === OUTPUT_BUDGET_EXHAUSTED_NOTICE)).toBe(true);
  });
});
