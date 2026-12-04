import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildRoundRequest } from '../../src/agent/buildRoundRequest';
import {
  attachReasoning,
  dropOldestReasoning,
  preservesThinking,
  templatePreserveThinking,
} from '../../src/agent/preserveThinking';
import { prepareToolResultContext } from '../../src/agent/toolResultContext';
import { streamChatCompletion } from '../../src/llm/OpenAIClient';
import type { ChatCompletionRequest, ChatMessage } from '../../src/llm/types';
import { estimateTokens } from '../../src/util/contextBudget';

vi.mock('vscode', () => ({
  window: {
    createOutputChannel: () => ({ appendLine: () => {}, show: () => {}, dispose: () => {} }),
  },
}));

afterEach(() => vi.unstubAllGlobals());

const call = (id: string) => [
  { id, type: 'function' as const, function: { name: 'read_file', arguments: '{}' } },
];

function task(): ChatMessage[] {
  return [
    { role: 'user', content: 'old task' },
    { role: 'assistant', content: 'done', reasoning: 'OLD TASK THINKING' },
    { role: 'user', content: 'refactor foo.ts' },
    {
      role: 'assistant',
      content: null,
      tool_calls: call('a'),
      reasoning: '  Round one:\nread it.  ',
    },
    { role: 'tool', tool_call_id: 'a', content: 'file body' },
    { role: 'user', content: 'also fix bar', midTurn: true },
    { role: 'assistant', content: null, tool_calls: call('b'), reasoning: 'Round two.' },
    { role: 'tool', tool_call_id: 'b', content: 'ok' },
    { role: 'user', content: 'nudge', internal: true },
    { role: 'assistant', content: null, tool_calls: call('c'), reasoning: '   ' },
  ];
}

describe('preserve_thinking', () => {
  it('is on for a local openai-compatible endpoint with the flag, never for a named cloud', () => {
    const at = (provider: string, flag?: boolean) =>
      preservesThinking({ name: 'q', provider, sampling: { preserve_thinking: flag } } as never);
    expect(at('openai-compatible', true)).toBe(true);
    expect(at('openai-compatible')).toBe(false);
    for (const cloud of ['openrouter', 'openai', 'ollama']) expect(at(cloud, true)).toBe(false);
  });

  it('is on by default for a llama.cpp model, off only when the flag is false', () => {
    expect(preservesThinking({ name: 'q', sampling: { preserve_thinking: true } } as never)).toBe(
      true,
    );
    expect(
      preservesThinking({
        name: 'q',
        provider: 'llama.cpp',
        sampling: { preserve_thinking: true },
      } as never),
    ).toBe(true);
    expect(preservesThinking({ name: 'q' } as never)).toBe(true);
    expect(preservesThinking({ name: 'q', sampling: { preserve_thinking: false } } as never)).toBe(
      false,
    );
    expect(
      preservesThinking({
        name: 'q',
        provider: 'openrouter',
        sampling: { preserve_thinking: true },
      } as never),
    ).toBe(false);
  });

  it('is on for an openai-compatible endpoint on this machine, off for a remote one', () => {
    const at = (endpoint: string | undefined, flag?: boolean) =>
      preservesThinking({
        name: 'q',
        provider: 'openai-compatible',
        ...(endpoint ? { endpoint } : {}),
        sampling: { preserve_thinking: flag },
      } as never);
    // Strata and Maya are served on this machine.
    expect(at('http://127.0.0.1:8091')).toBe(true);
    expect(at('http://localhost:8070')).toBe(true);
    // A strict API rejects `reasoning_content` on an input message, so a remote
    // endpoint stays opt-in: `true` still sends it.
    expect(at('https://api.cerebras.ai')).toBe(false);
    expect(at('https://api.cerebras.ai', true)).toBe(true);
    // No host to call loopback.
    expect(at(undefined)).toBe(false);
    // A named cloud provider stays off with or without the flag.
    for (const cloud of ['openrouter', 'openai', 'ollama']) {
      expect(preservesThinking({ name: 'q', provider: cloud } as never)).toBe(false);
      expect(
        preservesThinking({
          name: 'q',
          provider: cloud,
          sampling: { preserve_thinking: true },
        } as never),
      ).toBe(false);
    }
  });

  it('sends the template kwarg by default for a local model, and the flag for any provider', () => {
    expect(templatePreserveThinking({ name: 'q' } as never)).toBe(true);
    expect(
      templatePreserveThinking({ name: 'q', sampling: { preserve_thinking: false } } as never),
    ).toBe(false);
    expect(
      templatePreserveThinking({ name: 'q', provider: 'openrouter' } as never),
    ).toBeUndefined();
    expect(
      templatePreserveThinking({
        name: 'q',
        provider: 'openrouter',
        sampling: { preserve_thinking: true },
      } as never),
    ).toBe(true);
    expect(
      templatePreserveThinking({
        name: 'q',
        provider: 'openai-compatible',
        endpoint: 'https://api.cerebras.ai',
      } as never),
    ).toBeUndefined();
    expect(
      templatePreserveThinking({
        name: 'q',
        provider: 'openai-compatible',
        endpoint: 'http://127.0.0.1:8091',
      } as never),
    ).toBe(true);
  });

  it('puts the default kwarg beside enable_thinking in a built round request', () => {
    const built = buildRoundRequest({
      model: { name: 'q', think: true } as never,
      prepared: [{ role: 'user', content: 'go' }],
      toolDefinitions: [],
      nativeTools: undefined,
      stripAllTools: undefined,
      includeUsage: undefined,
      maxOutputTokens: undefined,
      canUseThinkingKwargs: true,
      suppressThinking: false,
      outputRoom: undefined,
    });
    expect(built.request.chat_template_kwargs).toEqual({
      preserve_thinking: true,
      enable_thinking: true,
    });
  });

  it('sends back every task, verbatim, but never blank thinking', () => {
    const messages = task();
    const out = attachReasoning(messages);
    // An earlier task's thinking stays: stripping it at the next typed message
    // changed the prompt prefix and cold-read Strata back to a checkpoint.
    expect(out[1]?.reasoning_content).toBe('OLD TASK THINKING');
    // Byte-for-byte, whitespace included: a trimmed copy would miss the KV cache.
    expect(out[3]?.reasoning_content).toBe('  Round one:\nread it.  ');
    expect(out[6]?.reasoning_content).toBe('Round two.');
    expect(out[9]?.reasoning_content).toBeUndefined();
    // The stored transcript is never touched.
    expect(messages.some((m) => m.reasoning_content !== undefined)).toBe(false);
  });

  it('counts sent reasoning in the estimate, and never the sidebar-only copy', () => {
    const thinking = 'x'.repeat(3100);
    const sidebarOnly: ChatMessage[] = [{ role: 'assistant', content: 'hi', reasoning: thinking }];
    const sent: ChatMessage[] = [{ ...sidebarOnly[0]!, reasoning_content: thinking }];
    expect(estimateTokens(sent) - estimateTokens(sidebarOnly)).toBe(1000);
  });

  it('drops the oldest reasoning first', () => {
    const out = attachReasoning(task());
    const trimmed = dropOldestReasoning(out, 2);
    expect(trimmed[1]?.reasoning_content).toBeUndefined();
    expect(trimmed[3]?.reasoning_content).toBeUndefined();
    expect(trimmed[6]?.reasoning_content).toBe('Round two.');
  });

  it('gives up thinking before it excerpts any tool result', () => {
    const model = { name: 'local', num_ctx: 12_000, n_parallel: 1 } as never;
    const messages: ChatMessage[] = [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: null,
        tool_calls: call('a'),
        reasoning_content: 'r'.repeat(20_000),
      },
      { role: 'tool', tool_call_id: 'a', content: 't'.repeat(8_000) },
    ];
    const result = prepareToolResultContext({ messages, toolTokens: 0, model });
    expect(result.fits).toBe(true);
    expect(result.excerptedToolCallIds).toEqual([]);
    expect(result.messages[1]?.reasoning_content).toBeUndefined();
    expect(result.messages[2]?.content).toBe(messages[2]?.content);
  });

  it('puts reasoning_content on the wire when the model-facing copy carries it', async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response('data: [DONE]\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const request = {
      model: 'q',
      stream: true,
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: null,
          tool_calls: call('a'),
          reasoning: 'T',
          reasoning_content: 'T',
        },
        { role: 'assistant', content: 'x', reasoning: 'sidebar only' },
      ],
    } as unknown as ChatCompletionRequest;
    await streamChatCompletion('http://localhost:0', request, {
      onToken: vi.fn(),
      onReasoning: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
      onToolCalls: vi.fn(),
    });
    const body = JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string);
    expect(body.messages[1].reasoning_content).toBe('T');
    expect(body.messages[1].reasoning).toBeUndefined();
    expect(body.messages[2].reasoning_content).toBeUndefined();
  });
});
