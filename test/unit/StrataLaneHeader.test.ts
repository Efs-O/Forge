/**
 * The chat label a Strata request carries.
 *
 * Two chats on one Strata engine looked like one on its Monitor page, so a request
 * names the chat it came from (`X-Strata-Lane`) and the server can report per-chat
 * figures. What this file pins: the label's shape, the encoding, and that a request
 * with no chat gets no header at all. Which endpoint may receive it is the routing
 * file's half (`StrataLaneRouting.test.ts`).
 */
import { describe, expect, it, vi } from 'vitest';
import { UNTITLED_TITLE } from '../../src/chat/conversationTitle';
import { streamOnce } from '../../src/agent/toolCallingStream';
import { streamChatCompletion } from '../../src/llm/OpenAIClient';
import { STRATA_LANE_HEADER, strataLaneLabel } from '../../src/llm/strataLane';
import type { ToolCallingLoopOptions } from '../../src/agent/ToolCallingLoop';
import type { ChatCompletionRequest } from '../../src/llm/types';

const { logLines, streamModelChatCompletion } = vi.hoisted(() => ({
  logLines: [] as string[],
  streamModelChatCompletion: vi.fn(
    async (
      _baseUrl: string,
      _request: ChatCompletionRequest,
      _model: unknown,
      handlers: { onDone: (reason: string | null) => void },
    ) => handlers.onDone('stop'),
  ),
}));

vi.mock('vscode', () => ({
  window: {
    createOutputChannel: () => ({
      appendLine: (line: string) => logLines.push(line),
      show: () => {},
      dispose: () => {},
    }),
  },
}));
vi.mock('../../src/llm/ChatClient', () => ({ streamModelChatCompletion }));

const request: ChatCompletionRequest = { model: 'm', messages: [], stream: true };

function handlers() {
  return {
    onToken: vi.fn(),
    onReasoning: vi.fn(),
    onDone: vi.fn(),
    onError: vi.fn(),
    onToolCalls: vi.fn(),
  };
}

/** One SSE answer that ends cleanly, so the reader finishes instead of hanging. */
function sseResponse(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            id: 'x',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],
          })}\n`,
        ),
      );
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

/** The headers one streamed request went out with. */
async function sentHeaders(lane?: string): Promise<Record<string, string>> {
  const seen: Record<string, string>[] = [];
  const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
    seen.push(init.headers as Record<string, string>);
    return sseResponse();
  }) as unknown as typeof fetch;
  await streamChatCompletion(
    'http://127.0.0.1:8080',
    request,
    handlers(),
    undefined,
    undefined,
    fetchImpl,
    lane,
  );
  return seen[0] ?? {};
}

describe('the Strata chat label', () => {
  it('is the chat title, cut to 40 characters, then the last 6 of the id', () => {
    const id = '156e5e25-1111-2222-3333-444455556666';
    expect(strataLaneLabel({ id, title: 'Forge Monitor' })).toBe('Forge Monitor #556666');
    const long = 'x'.repeat(60);
    expect(strataLaneLabel({ id, title: long })).toBe(`${'x'.repeat(40)} #556666`);
  });

  it('gives two chats with the same 40-character title different labels', () => {
    const title = 'y'.repeat(40);
    const first = strataLaneLabel({ id: 'c-1798440000000', title });
    const second = strataLaneLabel({ id: 'c-1798440000123', title });
    expect(first).not.toBe(second);
    expect(first).toBe(`${title} #000000`);
    expect(second).toBe(`${title} #000123`);
    for (const label of [first, second]) {
      expect(Array.from(label).length).toBeLessThanOrEqual(48);
    }
  });

  it('cuts at a whole character, so the header cannot throw on half an emoji', async () => {
    // The cut falls at index 40. An emoji that starts there is a surrogate pair,
    // and the old `slice(0, 40)` left the high half behind: `encodeURIComponent`
    // (`src/llm/OpenAIClient.ts:525`) throws `URIError: URI malformed` on it
    // before the request is sent, so every turn in that chat failed against a
    // local Strata engine until the chat was renamed (BL-066).
    const id = '156e5e25-1111-2222-3333-444455556666';
    const label = strataLaneLabel({ id, title: `${'x'.repeat(39)}😀 tail` });
    expect(label).toBe(`${'x'.repeat(39)}😀 #556666`);
    expect(() => encodeURIComponent(label)).not.toThrow();
    // The producer and the sender together, which is the pair that used to throw.
    const headers = await sentHeaders(label);
    expect(headers[STRATA_LANE_HEADER]).toBe(encodeURIComponent(label));
    // A pair that fits inside the limit is kept whole.
    expect(strataLaneLabel({ id, title: `${'x'.repeat(38)}😀` })).toBe(
      `${'x'.repeat(38)}😀 #556666`,
    );
  });

  it('names a chat that has no title yet by the first 8 of its conversation id', () => {
    const id = '156e5e25-1111-2222-3333-444455556666';
    expect(strataLaneLabel({ id, title: UNTITLED_TITLE })).toBe('Chat 156e5e25');
    expect(strataLaneLabel({ id, title: '' })).toBe('Chat 156e5e25');
    expect(strataLaneLabel({ id, title: '   ' })).toBe('Chat 156e5e25');
    // A placeholder a pre-0.13.22 session still carries.
    expect(strataLaneLabel({ id, title: 'New chat' })).toBe('Chat 156e5e25');
  });

  it('goes out percent-encoded, because a title is free-form text', async () => {
    const headers = await sentHeaders('Fix the Monitor: 2 chats & é');
    expect(headers[STRATA_LANE_HEADER]).toBe(encodeURIComponent('Fix the Monitor: 2 chats & é'));
  });

  it('is absent from the request when there is no chat behind it', async () => {
    const headers = await sentHeaders();
    expect(headers[STRATA_LANE_HEADER]).toBeUndefined();
    expect(headers['Content-Type']).toBe('application/json');
  });

  it('travels with the round from the tool-calling loop to the chat client', async () => {
    const options = {
      resolveBaseUrl: async () => 'http://127.0.0.1:8080',
      model: { name: 'strata-demo' },
      messages: [],
      getToolDefinitions: () => [],
      dispatchToolCalls: async () => undefined,
      signal: new AbortController().signal,
      maxRounds: 2,
      nativeTools: true,
      laneLabel: 'Forge Monitor',
    } as unknown as ToolCallingLoopOptions;
    await streamOnce(
      options,
      request,
      () => {},
      () => {},
      [],
    );
    expect(streamModelChatCompletion).toHaveBeenLastCalledWith(
      'http://127.0.0.1:8080',
      request,
      options.model,
      expect.anything(),
      options.signal,
      undefined,
      'Forge Monitor',
    );
  });

  it('sends nothing on that path when the round has no label', async () => {
    const options = {
      resolveBaseUrl: async () => 'http://127.0.0.1:8080',
      model: { name: 'strata-demo' },
      messages: [],
      getToolDefinitions: () => [],
      dispatchToolCalls: async () => undefined,
      signal: new AbortController().signal,
      maxRounds: 2,
      nativeTools: true,
    } as unknown as ToolCallingLoopOptions;
    await streamOnce(
      options,
      request,
      () => {},
      () => {},
      [],
    );
    expect(streamModelChatCompletion).toHaveBeenLastCalledWith(
      'http://127.0.0.1:8080',
      request,
      options.model,
      expect.anything(),
      options.signal,
      undefined,
      undefined,
    );
  });
});
