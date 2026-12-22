import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '../../src/config/types';
import { streamOllamaChatCompletion } from '../../src/llm/OllamaNativeClient';
import { streamChatCompletion, type StreamHandlers } from '../../src/llm/OpenAIClient';
import type { ChatCompletionRequest } from '../../src/llm/types';
import { subscribeRequestOutput, type RequestOutputEvent } from '../../src/sessions/requestStats';

const encoder = new TextEncoder();

afterEach(() => vi.unstubAllGlobals());

function streamBody(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

function sseFrame(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

/** One chat chunk in the OpenAI-compatible shape. */
function openAiChunk(delta: unknown, finish: string | null = null): string {
  return sseFrame({ id: 'x', choices: [{ index: 0, delta, finish_reason: finish }] });
}

/**
 * Records the order of one request's events: the streamed-output bus, the handler calls and
 * the finished-request capture. The output bus is subscribed for the whole test.
 */
function traced(): {
  handlers: StreamHandlers;
  events: string[];
  identities: Set<symbol>;
  stop: () => void;
} {
  const events: string[] = [];
  const identities = new Set<symbol>();
  const stop = subscribeRequestOutput((event: RequestOutputEvent) => {
    identities.add(event.request);
    events.push(event.done ? 'end' : `out:${event.chars}`);
  });
  const handlers: StreamHandlers = {
    onToken: () => events.push('token'),
    onReasoning: () => events.push('reasoning'),
    onToolCalls: () => events.push('tool-calls'),
    onDone: () => events.push('done'),
    onError: (error) => events.push(`error:${error.name}`),
    onRequestStats: () => events.push('stats'),
  };
  return { handlers, events, identities, stop };
}

const openAiRequest: ChatCompletionRequest = { model: 'm', messages: [], stream: true };

describe('a streamed reply reports its output and its end to the Monitor', () => {
  it('OpenAI-compatible: output per delta, before its handler, and the end before the capture', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const body = [
          openAiChunk({ reasoning_content: 'think' }),
          openAiChunk({ content: 'hi' }),
          openAiChunk({
            tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"a":1}' } }],
          }),
          openAiChunk({}, 'tool_calls'),
          'data: [DONE]\n\n',
        ].join('');
        return new Response(streamBody(body), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }),
    );
    const t = traced();
    try {
      await streamChatCompletion('http://x', openAiRequest, t.handlers);
    } finally {
      t.stop();
    }
    const prefix = ['out:5', 'reasoning', 'out:2', 'token', 'out:7'];
    expect(t.events.slice(0, prefix.length)).toEqual(prefix);
    const end = t.events.indexOf('end');
    expect(end).toBeGreaterThan(t.events.lastIndexOf('out:7'));
    expect(end).toBeLessThan(t.events.indexOf('stats'));
    expect(t.identities.size).toBe(1);
  });

  it('Ollama: output per frame and its arguments, and the end before the capture', async () => {
    const model: ModelConfig = {
      name: 'qwen3.5:9b',
      provider: 'ollama',
      endpoint: 'http://127.0.0.1:11434',
      num_ctx: 8192,
    };
    const frames = [
      { message: { thinking: 'hmm' }, done: false },
      { message: { content: 'ok' }, done: false },
      {
        message: {
          tool_calls: [{ function: { name: 'read', arguments: { path: 'a.txt' } } }],
        },
        done: false,
      },
      { done: true, done_reason: 'stop' },
    ];
    const text = frames.map((frame) => `${JSON.stringify(frame)}\n`).join('');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, body: streamBody(text) })),
    );
    const t = traced();
    try {
      await streamOllamaChatCompletion(
        'http://127.0.0.1:11434',
        { ...openAiRequest, model: model.name },
        model,
        t.handlers,
      );
    } finally {
      t.stop();
    }
    // `{"path":"a.txt"}` is 16 characters of JSON.
    expect(t.events.slice(0, 5)).toEqual(['out:3', 'reasoning', 'out:2', 'token', 'out:16']);
    const end = t.events.indexOf('end');
    expect(end).toBeGreaterThan(t.events.indexOf('out:16'));
    expect(end).toBeLessThan(t.events.indexOf('stats'));
    expect(t.identities.size).toBe(1);
  });
});
