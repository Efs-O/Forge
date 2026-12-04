import { afterEach, describe, expect, it, vi } from 'vitest';
import { streamChatCompletion } from '../../src/llm/OpenAIClient';
import { ToolCallTruncatedError } from '../../src/llm/ToolCallTruncatedError';
import { StreamStallError } from '../../src/llm/streamWatchdog';
import type { ChatCompletionRequest } from '../../src/llm/types';

const { logLines } = vi.hoisted(() => ({ logLines: [] as string[] }));

vi.mock('vscode', () => ({
  window: {
    createOutputChannel: () => ({
      appendLine: (line: string) => logLines.push(line),
      show: () => {},
      dispose: () => {},
    }),
  },
}));

function sseResponse(lines: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const line of lines) controller.enqueue(encoder.encode(`${line}\n`));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function chunk(delta: unknown, finish: string | null = null): string {
  return `data: ${JSON.stringify({
    id: 'x',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}`;
}

function handlers() {
  return {
    onToken: vi.fn(),
    onReasoning: vi.fn(),
    onDone: vi.fn(),
    onError: vi.fn(),
    onToolCalls: vi.fn(),
  };
}

const request: ChatCompletionRequest = { model: 'm', messages: [], stream: true };

afterEach(() => {
  vi.unstubAllGlobals();
  logLines.length = 0;
});

describe('OpenAIClient truncation handling', () => {
  it('stops on malformed SSE JSON and reports the frame prefix', async () => {
    const malformed = 'x'.repeat(240);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => sseResponse([`data: ${malformed}`])),
    );
    const h = handlers();
    await streamChatCompletion('http://127.0.0.1:8080', request, h);
    expect(h.onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: `OpenAI-compatible stream sent malformed JSON (${malformed.slice(0, 200)}); the reply was stopped there.`,
      }),
    );
    expect(h.onDone).not.toHaveBeenCalled();
  });

  it('ignores SSE comments and empty lines and still handles [DONE]', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([': keep-alive', '', chunk({ content: 'ok' }), 'data: [DONE]']),
      ),
    );
    const h = handlers();
    await streamChatCompletion('http://127.0.0.1:8080', request, h);
    expect(h.onToken).toHaveBeenCalledWith('ok');
    expect(h.onError).not.toHaveBeenCalled();
    expect(h.onDone).toHaveBeenCalledOnce();
  });

  it('throttles 20 argument deltas per call and sends the final count', async () => {
    const progress = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          chunk({ tool_calls: [{ index: 0, id: 'call-1', function: { name: 'write_file' } }] }),
          ...Array.from({ length: 20 }, (_, index) =>
            chunk({
              tool_calls: [
                {
                  index: 0,
                  function: {
                    arguments: index === 0 ? '{"path":"a",' : index === 19 ? '"x":1}' : ' ',
                  },
                },
              ],
            }),
          ),
          chunk({}, 'tool_calls'),
          'data: [DONE]',
        ]),
      ),
    );
    const h = { ...handlers(), onToolCallProgress: progress };
    await streamChatCompletion('http://127.0.0.1:8080', request, h);
    expect(progress.mock.calls.length).toBeLessThanOrEqual(2);
    expect(progress.mock.lastCall?.[0]).toMatchObject({
      index: 0,
      id: 'call-1',
      name: 'write_file',
      argDeltas: 20,
    });
    expect(h.onToolCalls).toHaveBeenCalledOnce();
  });
  it('rejects incomplete tool arguments when the stream ends at EOF', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          chunk({
            tool_calls: [
              {
                index: 0,
                id: 'call-1',
                function: { name: 'read_file', arguments: '{\"path\":\"a' },
              },
            ],
          }),
        ]),
      ),
    );
    const h = handlers();

    await streamChatCompletion('http://127.0.0.1:8080', request, h);

    expect(h.onToolCalls).not.toHaveBeenCalled();
    expect(h.onError).toHaveBeenCalledWith(expect.any(ToolCallTruncatedError));
    expect(h.onError.mock.calls[0]?.[0]).toMatchObject({
      toolName: 'read_file',
      partialArguments: '{"path":"a',
    });
  });

  it('waits out a silent first byte longer than an idle stream', async () => {
    vi.useFakeTimers();
    const encoder = new TextEncoder();
    let push: ((line: string) => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (line) => controller.enqueue(encoder.encode(`${line}\n`));
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/slots')) return new Response('[]', { status: 200 });
        if (url.endsWith('/v1/status')) {
          return new Response(JSON.stringify({ busy: false, generated: 0 }), { status: 200 });
        }
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }),
    );
    const h = handlers();
    const done = streamChatCompletion('http://127.0.0.1:8080', request, h);
    // A reasoning provider can be silent for minutes after its headers.
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.onError).not.toHaveBeenCalled();
    push?.(chunk({ content: 'thinking done' }));
    await vi.advanceTimersByTimeAsync(135_000);
    expect(h.onError.mock.calls[0]?.[0]).toBeInstanceOf(StreamStallError);
    expect((h.onError.mock.calls[0]?.[0] as StreamStallError).stall).toMatchObject({
      last_delta_kind: 'content',
      idle_ms: 120_000,
      probe: 'not-alive',
    });
    await done;
    vi.useRealTimers();
  });

  it('logs request metrics and incomplete streams without logging prompt text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => sseResponse([chunk({ content: 'answer' })])),
    );
    const h = handlers();
    const diagnosticRequest = {
      ...request,
      messages: [{ role: 'user' as const, content: 'do not put this in logs' }],
    };

    await streamChatCompletion('http://127.0.0.1:8080', diagnosticRequest, h);

    const output = logLines.join('\n');
    expect(output).toContain('[OpenAIClient] request start');
    expect(output).toContain('messages=1');
    expect(output).toContain('message_chars=23');
    expect(output).toContain('stream ended without terminal frame');
    expect(output).not.toContain('do not put this in logs');
  });

  it('raises truncation instead of dispatching a half-written tool call', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          chunk({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'write_file' } }] }),
          chunk({ tool_calls: [{ index: 0, function: { arguments: '{"path":"ui.js","con' } }] }),
          chunk({}, 'length'),
        ]),
      ),
    );
    const h = handlers();
    await streamChatCompletion('http://x', request, h);

    // Flushing this was how an empty {} reached the dispatcher and got
    // reported as malformed.
    expect(h.onToolCalls).not.toHaveBeenCalled();
    expect(h.onError).toHaveBeenCalledOnce();
    const err = h.onError.mock.calls[0]![0] as ToolCallTruncatedError;
    expect(err).toBeInstanceOf(ToolCallTruncatedError);
    expect(err.toolName).toBe('write_file');
    expect(err.toolCallId).toBe('c1');
  });

  it('still dispatches complete arguments that finish on length', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          chunk({
            tool_calls: [
              { index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"path":"a"}' } },
            ],
          }),
          chunk({}, 'length'),
        ]),
      ),
    );
    const h = handlers();
    await streamChatCompletion('http://x', request, h);
    expect(h.onError).not.toHaveBeenCalled();
    expect(h.onToolCalls).toHaveBeenCalledOnce();
  });

  it('reads final usage after the terminal choice before settling the stream', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          chunk({ content: 'done' }, 'stop'),
          `data: ${JSON.stringify({
            id: 'x',
            object: 'chat.completion.chunk',
            choices: [],
            usage: { prompt_tokens: 36704, completion_tokens: 209, total_tokens: 36913 },
          })}`,
          'data: [DONE]',
        ]),
      ),
    );
    const h = { ...handlers(), onUsage: vi.fn() };
    await streamChatCompletion('http://x', request, h);
    expect(h.onUsage).toHaveBeenCalledWith({
      prompt_tokens: 36704,
      completion_tokens: 209,
      total_tokens: 36913,
    });
    expect(h.onDone).toHaveBeenCalledWith('stop');
  });

  it('surfaces a mid-stream error frame instead of ending in silence', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          chunk({ content: 'thinking' }),
          `data: ${JSON.stringify({ error: { code: 500, message: 'kv cache is full' } })}`,
        ]),
      ),
    );
    const h = handlers();
    await streamChatCompletion('http://x', request, h);
    expect(h.onError).toHaveBeenCalledOnce();
    expect((h.onError.mock.calls[0]![0] as Error).message).toBe('kv cache is full');
  });

  it('reads an error frame delivered on an error: line', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([`error: ${JSON.stringify({ error: { message: 'slot unavailable' } })}`]),
      ),
    );
    const h = handlers();
    await streamChatCompletion('http://x', request, h);
    expect(h.onError).toHaveBeenCalledOnce();
    expect((h.onError.mock.calls[0]![0] as Error).message).toBe('slot unavailable');
  });

  it('types a truncation 500 body so the caller retries smaller', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            '{"error":{"code":500,"message":"Failed to parse tool call arguments as JSON: parse error at line 1, column 10509: invalid string: missing closing quote"}}',
            { status: 500 },
          ),
      ),
    );
    const h = handlers();
    await streamChatCompletion('http://x', request, h);
    const err = h.onError.mock.calls[0]![0] as ToolCallTruncatedError;
    expect(err).toBeInstanceOf(ToolCallTruncatedError);
    expect(err.approxBytes).toBe(10509);
  });

  it('leaves an ordinary HTTP failure as a plain error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('model not found', { status: 404 })),
    );
    const h = handlers();
    await streamChatCompletion('http://x', request, h);
    const err = h.onError.mock.calls[0]![0] as Error;
    expect(err).not.toBeInstanceOf(ToolCallTruncatedError);
    expect(err.message).toContain('404');
  });
});

describe('OpenAIClient no-projector mapping', () => {
  const projectorBody = JSON.stringify({
    error: {
      message:
        'image input is not supported - hint: if this is unexpected, you may ' +
        'need to provide the mmproj',
      code: 500,
    },
  });

  it('maps a non-2xx projector rejection to an actionable error with the status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(projectorBody, { status: 500 })),
    );
    const h = handlers();

    await streamChatCompletion('http://127.0.0.1:8080', request, h);

    const error = h.onError.mock.calls[0]?.[0] as Error;
    expect(error.message).toContain('has no vision projector');
    expect(error.message).toContain('mmproj_path');
    expect(error.message).toContain('(HTTP 500)');
    expect(error).not.toBeInstanceOf(ToolCallTruncatedError);
  });

  it('maps a streamed error frame without inventing an HTTP status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          `data: ${JSON.stringify({
            error: {
              message: 'image input is not supported - hint: provide the mmproj',
            },
          })}`,
        ]),
      ),
    );
    const h = handlers();

    await streamChatCompletion('http://127.0.0.1:8080', request, h);

    const error = h.onError.mock.calls[0]?.[0] as Error;
    expect(error.message).toContain('has no vision projector');
    expect(error.message).not.toContain('HTTP');
  });
});
