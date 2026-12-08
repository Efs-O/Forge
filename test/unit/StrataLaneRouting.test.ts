/**
 * Which endpoint the chat label may reach.
 *
 * A chat title is private, so `X-Strata-Lane` belongs only on a request to a Strata
 * engine running on THIS machine — the one endpoint that knows the header and reports
 * per-chat figures back, and the only one close enough to be told a name. `ChatClient`
 * is where the endpoint is known, so this file pins its gate: local Strata yes, a
 * Strata engine on another host no, cloud provider no, Ollama no (a different client
 * entirely), no chat no. The header itself is the other file's half
 * (`StrataLaneHeader.test.ts`).
 */
import { describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '../../src/config/types';
import { isLocalStrataEngine, isStrataEngine } from '../../src/llm/strataLane';
import { streamModelChatCompletion } from '../../src/llm/ChatClient';
import type { ChatCompletionRequest } from '../../src/llm/types';

const { streamChatCompletion, streamOllamaChatCompletion } = vi.hoisted(() => ({
  streamChatCompletion: vi.fn(async (..._args: unknown[]) => undefined),
  streamOllamaChatCompletion: vi.fn(async () => undefined),
}));

vi.mock('../../src/llm/OpenAIClient', () => ({ streamChatCompletion }));
vi.mock('../../src/llm/OllamaNativeClient', () => ({ streamOllamaChatCompletion }));

const request: ChatCompletionRequest = { model: 'm', messages: [], stream: true };
const handlers = {
  onToken: () => {},
  onReasoning: () => {},
  onDone: () => {},
  onError: () => {},
  onToolCalls: () => {},
};

const strataModel = {
  name: 'strata-demo',
  provider: 'openai-compatible',
  endpoint: 'http://127.0.0.1:8091/v1',
  stats: 'strata',
  unload_path: '/unload',
} as unknown as ModelConfig;
const cloudModel = {
  name: 'grok-demo',
  provider: 'openai',
} as unknown as ModelConfig;
const plainExternalModel = {
  name: 'other-external',
  provider: 'openai-compatible',
  endpoint: 'http://127.0.0.1:9091/v1',
} as unknown as ModelConfig;
/** A Strata engine addressed on the tailnet rather than on this machine. */
const strataOnAnotherHost = {
  name: 'strata-tailnet',
  provider: 'openai-compatible',
  endpoint: 'http://100.64.12.3:8091/v1',
  stats: 'strata',
} as unknown as ModelConfig;
const strataOnLocalhost = {
  name: 'strata-localhost',
  provider: 'openai-compatible',
  endpoint: 'http://localhost:8091/v1',
  stats: 'strata',
} as unknown as ModelConfig;
const ollamaModel = { name: 'llama-demo', provider: 'ollama' } as unknown as ModelConfig;

/** The label `ChatClient` handed the OpenAI-compatible client, or undefined. */
async function laneSentTo(model: ModelConfig, laneLabel?: string): Promise<unknown> {
  streamChatCompletion.mockClear();
  await streamModelChatCompletion(
    'http://127.0.0.1:8091',
    request,
    model,
    handlers,
    undefined,
    'key',
    laneLabel,
  );
  return streamChatCompletion.mock.calls[0]?.[6];
}

describe('the chat label a request carries', () => {
  it('names the chat to a local Strata engine', async () => {
    await expect(laneSentTo(strataModel, 'Forge Monitor')).resolves.toBe('Forge Monitor');
  });

  it('names nothing to a cloud provider', async () => {
    await expect(laneSentTo(cloudModel, 'Forge Monitor')).resolves.toBeUndefined();
  });

  it('names nothing to another openai-compatible endpoint with no Strata engine', async () => {
    await expect(laneSentTo(plainExternalModel, 'Forge Monitor')).resolves.toBeUndefined();
  });

  it('names nothing to a Strata engine that runs on another machine', async () => {
    // A chat title is private: a Tailscale or LAN Strata server gets the request,
    // not the name of the chat that made it.
    await expect(laneSentTo(strataOnAnotherHost, 'Forge Monitor')).resolves.toBeUndefined();
  });

  it('names the chat to a Strata engine addressed as localhost', async () => {
    await expect(laneSentTo(strataOnLocalhost, 'Forge Monitor')).resolves.toBe('Forge Monitor');
  });

  it('names nothing to a request with no chat behind it', async () => {
    await expect(laneSentTo(strataModel, undefined)).resolves.toBeUndefined();
  });

  it('never reaches Ollama, which has its own client', async () => {
    streamChatCompletion.mockClear();
    streamOllamaChatCompletion.mockClear();
    await streamModelChatCompletion(
      'http://127.0.0.1:11434',
      request,
      ollamaModel,
      handlers,
      undefined,
      undefined,
      'Forge Monitor',
    );
    expect(streamOllamaChatCompletion).toHaveBeenCalledTimes(1);
    expect(streamChatCompletion).not.toHaveBeenCalled();
  });

  it('asks only for the engine the Monitor reads its numbers from', () => {
    // The same test `monitorReaders.ts` picks its Strata reader with: no endpoint,
    // and there is nothing to read and nothing to label.
    expect(isStrataEngine({ stats: 'strata', endpoint: 'http://127.0.0.1:8091/v1' })).toBe(true);
    expect(isStrataEngine({ stats: 'strata', endpoint: undefined })).toBe(false);
    expect(isStrataEngine({ stats: 'llama', endpoint: 'http://127.0.0.1:8080/v1' })).toBe(false);
    expect(isStrataEngine(undefined)).toBe(false);
  });

  it('keeps the sender stricter than the reader about where the engine runs', () => {
    // Reading another machine's numbers leaks nothing, so the Monitor still reads
    // them; sending it a chat title is what the sender refuses to do off this box.
    const tailnet = { stats: 'strata' as const, endpoint: 'http://100.64.12.3:8091/v1' };
    expect(isStrataEngine(tailnet)).toBe(true);
    expect(isLocalStrataEngine(tailnet)).toBe(false);
    expect(isLocalStrataEngine({ stats: 'strata', endpoint: 'http://127.0.0.1:8091/v1' })).toBe(
      true,
    );
    expect(isLocalStrataEngine({ stats: 'strata', endpoint: 'http://localhost:8091/v1' })).toBe(
      true,
    );
    expect(isLocalStrataEngine({ stats: 'strata', endpoint: 'http://[::1]:8091/v1' })).toBe(true);
    expect(isLocalStrataEngine({ stats: 'strata', endpoint: undefined })).toBe(false);
    expect(isLocalStrataEngine({ stats: 'llama', endpoint: 'http://127.0.0.1:8080/v1' })).toBe(
      false,
    );
    expect(isLocalStrataEngine(undefined)).toBe(false);
  });
});
