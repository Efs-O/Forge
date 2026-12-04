import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatCompletionRequest, ChatMessage } from '../../src/llm/types';
import { extractNextSuggestion } from '../../src/llm/NextSuggestionStripper';
import {
  chatMessagesFromSlim,
  slimMsgSchema,
  slimPersistMessages,
} from '../../src/sidebar/conversation/slimPersist';
import { displayPersistMessages } from '../../src/sidebar/conversation/sessionProjections';
import { streamChatCompletion } from '../../src/llm/OpenAIClient';
import { streamOllamaChatCompletion } from '../../src/llm/OllamaNativeClient';
vi.mock('vscode', () => ({
  window: { createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }) },
}));
afterEach(() => vi.unstubAllGlobals());

function history(): ChatMessage[] {
  const extracted = extractNextSuggestion('Answer\n<next>run tests</next>');
  return [
    { role: 'system', content: 'Protocol example: <next>…</next>' },
    { role: 'user', content: 'Explain <next>literal user text</next>' },
    { role: 'assistant', content: '```\n<next>literal code</next>\n```' },
    {
      role: 'assistant',
      content: extracted.text,
      nextSuggestion: extracted.suggestion!,
      reasoning: 'thought',
    },
  ];
}
describe('suggestion persistence and provider boundaries', () => {
  it('round-trips metadata in slim persistence and preserves it on the display answer only', () => {
    const messages = history();
    const slim = slimPersistMessages(messages).map((m) => slimMsgSchema.parse(m));
    const restored = chatMessagesFromSlim(slim);
    expect(restored.at(-1)).toMatchObject({
      content: 'Answer\n',
      nextSuggestion: 'run tests',
      reasoning: 'thought',
    });
    const display = displayPersistMessages(restored);
    expect(display.filter((m) => 'nextSuggestion' in m)).toEqual([
      expect.objectContaining({
        role: 'assistant',
        content: 'Answer\n',
        nextSuggestion: 'run tests',
      }),
    ]);
    expect(display.some((m) => m.role === 'assistant' && m.reasoning === 'thought')).toBe(true);
  });
  it.each(['openai', 'ollama'] as const)(
    'omits metadata and generated suffix on %s wire while preserving literals',
    async (provider) => {
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response(provider === 'openai' ? 'data: [DONE]\n' : '{"done":true}\n', {
            status: 200,
          }),
      );
      vi.stubGlobal('fetch', fetch);
      const request: ChatCompletionRequest = { model: 'test', stream: true, messages: history() };
      const handlers = {
        onToken: vi.fn(),
        onReasoning: vi.fn(),
        onDone: vi.fn(),
        onError: vi.fn(),
        onToolCalls: vi.fn(),
      };
      if (provider === 'openai')
        await streamChatCompletion('http://localhost:0', request, handlers);
      else
        await streamOllamaChatCompletion(
          'http://localhost:0',
          request,
          { name: 'test', provider: 'ollama' },
          handlers,
        );
      const call = fetch.mock.calls[0];
      if (!call) throw new Error('expected a provider fetch call');
      const requestInit = call[1];
      if (!requestInit) throw new Error('expected provider request options');
      const body = JSON.parse(String(requestInit.body));
      expect(JSON.stringify(body)).not.toContain('nextSuggestion');
      expect(body.messages.at(-1).content).toBe('Answer\n');
      expect(body.messages[0].content).toContain('<next>…</next>');
      expect(body.messages[1].content).toContain('<next>literal user text</next>');
      expect(body.messages[2].content).toContain('<next>literal code</next>');
      expect(handlers.onError).not.toHaveBeenCalled();
    },
  );
});
