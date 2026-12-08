import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatCompletionRequest, ChatMessage, ToolCall } from '../../src/llm/types';
import type { ModelConfig } from '../../src/config/types';
import type { ToolCallingLoopOptions } from '../../src/agent/ToolCallingLoop';
type StreamModelChatCompletion =
  typeof import('../../src/llm/ChatClient').streamModelChatCompletion;
const { stream } = vi.hoisted(() => ({ stream: vi.fn<StreamModelChatCompletion>() }));
vi.mock('../../src/llm/ChatClient', () => ({ streamModelChatCompletion: stream }));
import { runToolCallingLoop } from '../../src/agent/ToolCallingLoop';

type StreamHandlers = Parameters<StreamModelChatCompletion>[3];

const call: ToolCall = {
  id: 'c',
  type: 'function',
  function: { name: 'read_file', arguments: '{}' },
};
function fixture(enabled = true) {
  const messages: ChatMessage[] = [{ role: 'user', content: 'do it' }];
  const emitted: string[] = [];
  const done = vi.fn();
  const ctrl = new AbortController();
  const options: ToolCallingLoopOptions = {
    nextSuggestion: enabled,
    messages,
    resolveBaseUrl: async () => 'http://localhost:0',
    model: { name: 'test' },
    getToolDefinitions: () => [
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read',
          parameters: { type: 'object', properties: {} },
        },
      },
    ],
    dispatchToolCalls: async (_calls, target) => {
      target.push({ role: 'tool', content: 'read', tool_call_id: 'c' });
    },
    signal: ctrl.signal,
    maxRounds: 4,
    nativeTools: true,
    onToken: (text) => emitted.push(text),
    onDone: done,
  };
  return { options, messages, emitted, done, ctrl };
}
function answer(chunks: string[], reason: string | null = 'stop', reasoning = '') {
  return async (
    _url: string,
    _request: ChatCompletionRequest,
    _model: ModelConfig | undefined,
    h: StreamHandlers,
    _signal?: AbortSignal,
    _apiKey?: string,
    _laneLabel?: string,
  ) => {
    if (reasoning) {
      if (!h.onReasoning) throw new Error('reasoning callback is required for this fixture');
      h.onReasoning(reasoning);
    }
    if (!h.onToken || !h.onDone) throw new Error('token and done callbacks are required');
    chunks.forEach((chunk) => h.onToken?.(chunk));
    h.onDone(reason);
  };
}
beforeEach(() => {
  stream.mockReset();
});

describe('eligible generated-answer suggestion integration', () => {
  it('uses one model response, streams clean text and attaches only final metadata', async () => {
    const f = fixture();
    stream.mockImplementation(answer(['Done.\n<ne', 'xt> run  tests </next>\n']));
    const result = await runToolCallingLoop(f.options);
    expect(result.finalText).toBe('Done.\n');
    expect(f.emitted.join('')).toBe(result.finalText);
    expect(f.messages.at(-1)).toMatchObject({ content: 'Done.\n', nextSuggestion: 'run tests' });
    expect(f.done).toHaveBeenCalledExactlyOnceWith('stop', 'run tests');
    expect(stream).toHaveBeenCalledOnce();
  });
  it('passes a suffix produced only by the sanitizer flush through the same stripper', async () => {
    const f = fixture();
    // HTML has not found a body: its entire visible output arrives via flush().
    stream.mockImplementation(
      answer(['<html><head><title>Title</title></head>', '\nDone\n<next>test</next>']),
    );
    const result = await runToolCallingLoop(f.options);
    expect(result.finalText).toBe('Done\n');
    expect(f.emitted.join('')).toBe(result.finalText);
    expect(f.messages.at(-1)?.nextSuggestion).toBe('test');
  });
  it('strips a disabled turn final tag but keeps history literals and all reasoning', async () => {
    // A phone or notice turn is not eligible, yet the model still writes the
    // line it learned earlier in the chat; it must not reach the reply.
    const f = fixture(false);
    f.messages.push({ role: 'assistant', content: 'old\n<next>literal history</next>' });
    const text = 'Done\n<next>literal answer</next>';
    stream.mockImplementation(answer([text], 'stop', 'Reasoning\n<next>literal thought</next>'));
    const result = await runToolCallingLoop(f.options);
    expect(result.finalText).toBe('Done\n');
    expect(f.emitted.join('')).toBe('Done\n');
    expect(f.done).toHaveBeenCalledExactlyOnceWith('stop');
    expect(f.messages.at(-1)?.reasoning).toContain('<next>literal thought</next>');
    expect(f.messages[1].content).toContain('<next>literal history</next>');
    expect(f.messages.at(-1)?.nextSuggestion).toBeUndefined();
  });
  it.each(['length', 'cancelled', null])(
    'strips the suffix but exposes no hint after %s',
    async (reason) => {
      const f = fixture();
      stream.mockImplementation(answer(['Done\n<next>test</next>'], reason));
      expect((await runToolCallingLoop(f.options)).finalText).toBe('Done\n');
      expect(f.messages.at(-1)?.nextSuggestion).toBeUndefined();
      expect(f.done.mock.calls.at(-1)?.[1]).toBeUndefined();
    },
  );
  it('never exposes metadata after abort even if the provider says stop', async () => {
    const f = fixture();
    stream.mockImplementation(async (...args) => {
      f.ctrl.abort();
      await answer(['Done\n<next>test</next>'])(...args);
    });
    await runToolCallingLoop(f.options);
    expect(f.messages.at(-1)?.nextSuggestion).toBeUndefined();
    expect(f.done.mock.calls.at(-1)?.[1]).toBeUndefined();
  });
  it('strips tool-round narration without assigning its hint, then keeps a fresh final hint', async () => {
    const f = fixture();
    stream
      .mockImplementationOnce(async (_u, _r, _m, h: StreamHandlers) => {
        if (!h.onToken || !h.onToolCalls || !h.onDone)
          throw new Error('tool round callbacks are required');
        h.onToken('Reading\n<next>stale</next>');
        h.onToolCalls([call]);
        h.onDone('tool_calls');
      })
      .mockImplementationOnce(answer(['Done\n<next>fresh</next>']));
    const dispatch = f.options.dispatchToolCalls;
    f.options.dispatchToolCalls = async (calls, messages) => {
      expect(messages.at(-1)).toMatchObject({ content: 'Reading\n' });
      expect(messages.at(-1)?.nextSuggestion).toBeUndefined();
      await dispatch(calls, messages);
    };
    await runToolCallingLoop(f.options);
    expect(f.messages.filter((m) => m.nextSuggestion).map((m) => m.nextSuggestion)).toEqual([
      'fresh',
    ]);
    expect(f.emitted.join('')).not.toContain('<next>');
  });
  it('does not retain a nudge round suggestion or leak it at the round cap', async () => {
    const f = fixture();
    f.options.maxRounds = 1;
    stream.mockImplementation(
      answer(['<tool_call>\n{"name": }\n</tool_call>\n<next>stale</next>']),
    );
    const result = await runToolCallingLoop(f.options);
    expect(result.hitRoundCap).toBe(true);
    expect(f.messages.some((m) => m.nextSuggestion !== undefined)).toBe(false);
    expect(f.done).toHaveBeenCalledExactlyOnceWith('max_rounds');
  });
  it('drops a reasoning-only retry hint and leaves reasoning untouched', async () => {
    const f = fixture();
    stream
      .mockImplementationOnce(
        answer(['<next>stale</next>'], 'stop', 'thought <next>literal</next>'),
      )
      .mockImplementationOnce(answer(['Final answer']));
    expect((await runToolCallingLoop(f.options)).finalText).toBe('Final answer');
    expect(stream).toHaveBeenCalledTimes(2);
    expect(f.messages.some((m) => m.nextSuggestion !== undefined)).toBe(false);
    expect(f.messages.some((m) => m.reasoning?.includes('<next>literal</next>'))).toBe(true);
  });
  it('does not drop an ordinary partial prefix when the stream fails', async () => {
    const f = fixture();
    stream.mockImplementation(async (_u, _r, _m, h: StreamHandlers) => {
      if (!h.onToken || !h.onError) throw new Error('error stream callbacks are required');
      h.onToken('Body\n<ne');
      h.onError(new Error('offline'));
    });
    await expect(runToolCallingLoop(f.options)).rejects.toThrow('offline');
    expect(f.emitted.join('')).toBe('Body\n<ne');
    expect(f.messages.at(-1)?.nextSuggestion).toBeUndefined();
    expect(f.done).not.toHaveBeenCalled();
  });
});
