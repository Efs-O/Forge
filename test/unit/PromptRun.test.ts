/**
 * The summarizer's request shape.
 *
 * Every assertion here is a measured decision, not a preference: the minimal
 * system prompt scored 1.00 written-file recall against the agent persona's
 * 0.81 with zero fabricated paths, and `max_tokens` must clear the reasoning
 * reserve because thinking spends from the same budget as the prose.
 * See docs/plans/COMPACTION_SUMMARIZER_REQUEST_PLAN.md.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { ChatCompletionRequest } from '../../src/llm/types';
import type { StreamHandlers } from '../../src/llm/OpenAIClient';
import type { ForgeConfig } from '../../src/config/types';
import type { IBackendPool } from '../../src/backend/BackendPool';

/** The callbacks these fakes drive. `onDone` takes the finish reason optionally
 * because a fake that ends a stream cleanly calls it with nothing. */
type FakeStreamHandlers = Pick<StreamHandlers, 'onToken'> & {
  onReasoning: NonNullable<StreamHandlers['onReasoning']>;
  onDone: (finishReason?: string | null) => void;
};

const { streamModelChatCompletion } = vi.hoisted(() => ({
  streamModelChatCompletion: vi.fn(),
}));

vi.mock('vscode', () => ({
  window: {
    activeTextEditor: undefined,
    createOutputChannel: () => ({
      appendLine: vi.fn(),
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      show: vi.fn(),
      dispose: vi.fn(),
    }),
  },
}));

vi.mock('../../src/llm/ChatClient', () => ({ streamModelChatCompletion }));

import {
  PromptIncompleteError,
  runPromptToMarkdown,
  type PromptRunContext,
} from '../../src/sidebar/PromptRun';

const config = (): ForgeConfig =>
  ({
    active_model: 'picker-default',
    models: [
      {
        name: 'picker-default',
        provider: 'llama.cpp',
        extra_llama_server_args: ['--reasoning-budget', '3072'],
      },
      {
        name: 'pinned',
        provider: 'llama.cpp',
        extra_llama_server_args: ['--reasoning-budget', '1024'],
      },
      {
        name: 'cerebras-qwen',
        provider: 'openai-compatible',
        endpoint: 'https://api.cerebras.ai',
        api_key_secret: 'cerebras',
        sampling: { max_tokens: 32768 },
      },
      {
        name: 'strata',
        provider: 'openai-compatible',
        endpoint: 'http://127.0.0.1:8090',
        api_key_secret: 'strata',
        reasoning_effort: 'xhigh',
        sampling: { max_tokens: 32768 },
      },
    ],
  }) as unknown as ForgeConfig;

let sent: ChatCompletionRequest;
let reply: string;

const pool = {
  acquire: async () => ({
    isReady: () => true,
    start: async () => undefined,
    loadedModel: () => 'm',
    baseUrl: () => 'http://127.0.0.1:8080',
  }),
} as unknown as IBackendPool;

const ctx = (): PromptRunContext => ({
  getConfig: config,
  pool,
  events: {},
  templateEngine: {
    render: (name: string) =>
      name === 'summarize' ? '  You compress a conversation.  ' : 'Forge coding persona.',
  } as unknown as PromptRunContext['templateEngine'],
  setController: () => undefined,
  releaseController: () => undefined,
});

beforeEach(() => {
  reply = 'ok';
  streamModelChatCompletion.mockImplementation(
    (
      _url: string,
      request: ChatCompletionRequest,
      _model: unknown,
      handlers: FakeStreamHandlers,
    ) => {
      sent = request;
      handlers.onToken(reply);
      handlers.onDone();
    },
  );
});

describe('runPromptToMarkdown options', () => {
  it('posts cancelled done for a conversation-owned prompt run', async () => {
    const post = vi.fn();
    let active: AbortController | undefined;
    streamModelChatCompletion.mockClear();
    streamModelChatCompletion.mockImplementation(
      (
        _url: string,
        _request: ChatCompletionRequest,
        _model: unknown,
        handlers: { onDone: (reason: string) => void },
        signal: AbortSignal,
      ) => {
        signal.addEventListener('abort', () => handlers.onDone('cancelled'), { once: true });
      },
    );
    const run = runPromptToMarkdown(
      {
        ...ctx(),
        post,
        setController: (ctrl) => {
          active = ctrl;
        },
      },
      'summarize',
      'conv-1',
    );
    await vi.waitFor(() => expect(streamModelChatCompletion).toHaveBeenCalled());
    active?.abort();
    await run;
    expect(post).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledWith({
      type: 'done',
      conversationId: 'conv-1',
      finishReason: 'cancelled',
    });
  });

  // The controller was published only after the backend was up, so a Stop
  // during a cold load was lost and the run started anyway (U12-01).
  it('a Stop during the backend wait cancels the run before it streams', async () => {
    const post = vi.fn();
    let active: AbortController | undefined;
    let loaded!: () => void;
    const slowPool = {
      acquire: () =>
        new Promise((resolve) => {
          loaded = () =>
            resolve({
              isReady: () => true,
              start: async () => undefined,
              loadedModel: () => 'm',
              baseUrl: () => 'http://127.0.0.1:8080',
            });
        }),
    } as unknown as IBackendPool;
    streamModelChatCompletion.mockClear();
    const run = runPromptToMarkdown(
      {
        ...ctx(),
        pool: slowPool,
        post,
        setController: (ctrl) => {
          active = ctrl;
        },
      },
      'summarize',
      'conv-1',
    );
    await vi.waitFor(() => expect(loaded).toBeDefined());
    active?.abort();
    loaded();

    await expect(run).rejects.toThrow(/cancelled before it started/);
    expect(streamModelChatCompletion).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith({
      type: 'done',
      conversationId: 'conv-1',
      finishReason: 'cancelled',
    });
  });

  it('forwards argument progress for a conversation-owned prompt run', async () => {
    const post = vi.fn();
    streamModelChatCompletion.mockImplementation(
      (
        _url: string,
        _request: ChatCompletionRequest,
        _model: unknown,
        handlers: {
          onToolCallProgress?: (progress: {
            index: number;
            id: string;
            name: string;
            arguments: string;
            argDeltas: number;
          }) => void;
          onDone: (reason: string) => void;
        },
      ) => {
        handlers.onToolCallProgress?.({
          index: 0,
          id: 'call-1',
          name: 'read_file',
          arguments: '{"path":"src/a.ts"}',
          argDeltas: 9,
        });
        handlers.onDone('stop');
      },
    );
    await runPromptToMarkdown({ ...ctx(), post }, 'review', 'conv-1');
    expect(post).toHaveBeenCalledWith({
      type: 'toolCallProgress',
      conversationId: 'conv-1',
      index: 0,
      toolCallId: 'call-1',
      toolName: 'read_file',
      target: 'src/a.ts',
      tokens: 9,
    });
  });
  it('sends a cloud model to its provider with its key, never through the local pool', async () => {
    const acquire = vi.fn();
    let url = '';
    let key: string | undefined;
    streamModelChatCompletion.mockImplementation(
      (
        u: string,
        request: ChatCompletionRequest,
        _m: unknown,
        handlers: FakeStreamHandlers,
        _s: unknown,
        k?: string,
      ) => {
        url = u;
        key = k;
        sent = request;
        handlers.onToken('summary');
        handlers.onDone();
      },
    );
    const cloud: PromptRunContext = {
      ...ctx(),
      pool: { acquire } as unknown as IBackendPool,
      secrets: {
        get: async (name: string) => (name === 'cerebras' ? 'sk-test' : undefined),
      } as never,
    };

    await expect(
      runPromptToMarkdown(cloud, 'summarize', 'c1', { modelName: 'cerebras-qwen' }),
    ).resolves.toBe('summary');
    expect(acquire).not.toHaveBeenCalled();
    expect(url).toContain('api.cerebras.ai');
    expect(key).toBe('sk-test');
    expect(sent.model).toBe('cerebras-qwen');
  });

  it('leaves existing callers untouched: default model, persona, 4096 max_tokens', async () => {
    await runPromptToMarkdown(ctx(), 'review this');

    expect(sent.model).toBe('picker-default');
    expect(sent.max_tokens).toBe(4096);
    expect(sent.messages[0]?.content).toContain('Forge coding persona');
  });

  it('adds the reasoning reserve on top of the requested output room', async () => {
    await runPromptToMarkdown(ctx(), 'summarize', 'c1', { outputTokens: 2048 });

    // 3072 reserve + 2048 prose. Subtracting instead would shrink the answer
    // twice and is what produced empty summaries on thinking models.
    expect(sent.max_tokens).toBe(5120);
  });

  it('gives a thinking model with no reasoning reserve its own output cap', async () => {
    streamModelChatCompletion.mockImplementation(
      (_u: string, request: ChatCompletionRequest, _m: unknown, handlers: FakeStreamHandlers) => {
        sent = request;
        handlers.onToken('summary');
        handlers.onDone('stop');
      },
    );
    const cloud: PromptRunContext = {
      ...ctx(),
      secrets: { get: async () => 'sk-test' } as never,
    };
    await runPromptToMarkdown(cloud, 'summarize', 'c1', {
      modelName: 'cerebras-qwen',
      outputTokens: 3072,
    });

    // A cloud model has no --reasoning-budget; 3072 alone was all spent thinking.
    expect(sent.max_tokens).toBe(32768);
  });

  it('keeps Strata thinking enabled while honoring the strict 16K compaction cap', async () => {
    const strata: PromptRunContext = {
      ...ctx(),
      secrets: { get: async () => 'test-key' } as never,
    };

    await runPromptToMarkdown(strata, 'summarize', 'c1', {
      modelName: 'strata',
      outputTokens: 16_384,
      strictOutputTokens: true,
    });

    expect(sent.max_tokens).toBe(16_384);
    expect(sent.reasoning_effort).toBe('xhigh');
  });

  it('hands the chat label to the client for a run made for a chat, and none otherwise', async () => {
    const strata: PromptRunContext = {
      ...ctx(),
      secrets: { get: async () => 'test-key' } as never,
    };
    streamModelChatCompletion.mockClear();
    await runPromptToMarkdown(strata, 'summarize', 'c1', {
      modelName: 'strata',
      laneLabel: 'App UI #43a7c9',
    });
    expect(streamModelChatCompletion.mock.calls[0]?.[6]).toBe('App UI #43a7c9');

    streamModelChatCompletion.mockClear();
    await runPromptToMarkdown(strata, 'summarize', undefined, { modelName: 'strata' });
    expect(streamModelChatCompletion.mock.calls[0]?.[6]).toBeUndefined();
  });

  it('overrides Strata to low for one isolated compaction request', async () => {
    const strata: PromptRunContext = {
      ...ctx(),
      secrets: { get: async () => 'test-key' } as never,
    };
    await runPromptToMarkdown(strata, 'summarize', 'c1', {
      modelName: 'strata',
      outputTokens: 12_500,
      strictOutputTokens: true,
      reasoningEffort: 'low',
    });
    expect(sent.reasoning_effort).toBe('low');
    expect(sent.max_tokens).toBe(12_500);
    expect(config().models.find((model) => model.name === 'strata')?.reasoning_effort).toBe(
      'xhigh',
    );
  });

  it('turns Strata thinking off for a summary when disableThinking is set', async () => {
    // With no reasoning reserve the cap holds the visible summary only, so a
    // thinking summarizer cut itself off with finish_reason=length.
    const strata: PromptRunContext = {
      ...ctx(),
      secrets: { get: async () => 'test-key' } as never,
    };
    await runPromptToMarkdown(strata, 'summarize', 'c1', {
      modelName: 'strata',
      outputTokens: 12_500,
      strictOutputTokens: true,
      reasoningEffort: 'low',
      disableThinking: true,
    });
    expect(sent.reasoning_effort).toBe('none');
    expect(sent.max_tokens).toBe(12_500);
  });

  it('turns llama.cpp thinking off through the template kwarg', async () => {
    await runPromptToMarkdown(ctx(), 'summarize', 'c1', {
      modelName: 'pinned',
      outputTokens: 4_000,
      strictOutputTokens: true,
      disableThinking: true,
    });
    expect(sent.chat_template_kwargs?.['enable_thinking']).toBe(false);
  });

  it('leaves a named cloud provider on its requested effort, guessing no off switch', async () => {
    const withCloudRouter = (): ForgeConfig => {
      const base = config();
      return {
        ...base,
        models: [
          ...base.models,
          {
            name: 'grok',
            provider: 'openrouter',
            endpoint: 'https://api.x.ai',
            api_key_secret: 'cloud-key',
          },
        ],
      } as unknown as ForgeConfig;
    };
    await runPromptToMarkdown(
      { ...ctx(), getConfig: withCloudRouter, secrets: { get: async () => 'k' } as never },
      'summarize',
      'c1',
      { modelName: 'grok', outputTokens: 4_000, reasoningEffort: 'low', disableThinking: true },
    );
    expect(sent.reasoning_effort).toBe('low');
    expect(sent.chat_template_kwargs).toBeUndefined();
  });

  it('sends a cloud group its configured thinking_off_effort when thinking is off', async () => {
    const withCloudGroup = (): ForgeConfig => {
      const base = config();
      return {
        ...base,
        groups: { ...base.groups, cloud: { provider: 'openrouter', thinking_off_effort: 'none' } },
        models: [
          ...base.models,
          {
            name: 'grok',
            group: 'cloud',
            endpoint: 'https://api.x.ai',
            api_key_secret: 'cloud-key',
          },
        ],
      } as unknown as ForgeConfig;
    };
    const run = (disableThinking: boolean) =>
      runPromptToMarkdown(
        { ...ctx(), getConfig: withCloudGroup, secrets: { get: async () => 'k' } as never },
        'summarize',
        'c1',
        { modelName: 'grok', outputTokens: 4_000, reasoningEffort: 'low', disableThinking },
      );
    await run(true);
    expect(sent.reasoning_effort).toBe('none');
    await run(false);
    expect(sent.reasoning_effort).toBe('low');
  });

  it('names the budget when a reply is all thinking and no answer', async () => {
    streamModelChatCompletion.mockImplementation(
      (_u: string, request: ChatCompletionRequest, _m: unknown, handlers: FakeStreamHandlers) => {
        sent = request;
        handlers.onReasoning('thinking '.repeat(100));
        handlers.onDone('length');
      },
    );

    await expect(
      runPromptToMarkdown(ctx(), 'summarize', 'c1', { outputTokens: 2048 }),
    ).rejects.toThrow(/spent its whole 5120-token output budget thinking/);
  });

  it('rejects nonempty prose stopped at length when the caller requires a complete result', async () => {
    streamModelChatCompletion.mockImplementation(
      (_u: string, _request: ChatCompletionRequest, _m: unknown, handlers: FakeStreamHandlers) => {
        handlers.onToken('partial but plausible summary');
        handlers.onDone('length');
      },
    );

    await expect(
      runPromptToMarkdown(ctx(), 'summarize', 'c1', { requireComplete: true }),
    ).rejects.toMatchObject({ name: 'PromptIncompleteError', finishReason: 'length' });
  });

  it('attaches the cut-off text only for a caller that opts in', async () => {
    streamModelChatCompletion.mockImplementation(
      (_u: string, _request: ChatCompletionRequest, _m: unknown, handlers: FakeStreamHandlers) => {
        handlers.onToken('<think>planning</think>Goal: partial');
        handlers.onDone('length');
      },
    );

    const plain = await runPromptToMarkdown(ctx(), 'summarize', 'c1', {
      requireComplete: true,
    }).catch((err: unknown) => err);
    expect(plain).toBeInstanceOf(PromptIncompleteError);
    expect((plain as PromptIncompleteError).partialContent).toBeUndefined();

    const opted = await runPromptToMarkdown(ctx(), 'summarize', 'c1', {
      requireComplete: true,
      partialOnIncomplete: true,
      alwaysStripThinking: true,
    }).catch((err: unknown) => err);
    expect((opted as PromptIncompleteError).partialContent).toBe('Goal: partial');
  });

  it('does not treat a missing finish reason as a complete compaction result', async () => {
    await expect(
      runPromptToMarkdown(ctx(), 'summarize', 'c1', { requireComplete: true }),
    ).rejects.toMatchObject({ name: 'PromptIncompleteError' });
  });

  it('serves the run from the requested model, not the picker default', async () => {
    await runPromptToMarkdown(ctx(), 'summarize', 'c1', {
      modelName: 'pinned',
      outputTokens: 2048,
    });

    expect(sent.model).toBe('pinned');
    expect(sent.max_tokens).toBe(3072); // 1024 reserve + 2048
  });

  it('sends the rendered template as the only system message', async () => {
    await runPromptToMarkdown(ctx(), 'summarize', 'c1', { systemPromptTemplate: 'summarize' });

    expect(sent.messages[0]).toEqual({ role: 'system', content: 'You compress a conversation.' });
    expect(sent.messages).toHaveLength(2);
  });

  it('fails loudly rather than silently reinstating the agent persona', async () => {
    const bare = { ...ctx(), templateEngine: undefined };

    await expect(
      runPromptToMarkdown(bare, 'summarize', 'c1', { systemPromptTemplate: 'summarize' }),
    ).rejects.toThrow(/summarize/);
  });

  it('strips an inline think block even when the model does not opt in', async () => {
    reply = '<think>weighing it up</think>Goal: ship it';

    const out = await runPromptToMarkdown(ctx(), 'summarize', 'c1', { alwaysStripThinking: true });

    expect(out).not.toContain('weighing it up');
    expect(out).toContain('Goal: ship it');
  });

  it('does not marker-match the answer once the engine sent reasoning_content', async () => {
    streamModelChatCompletion.mockImplementation(
      (_u: string, _request: ChatCompletionRequest, _m: unknown, handlers: FakeStreamHandlers) => {
        handlers.onReasoning('weighing it up');
        handlers.onToken('the tag <think> is quoted in the answer');
        handlers.onDone();
      },
    );

    const out = await runPromptToMarkdown(ctx(), 'summarize', 'c1', { alwaysStripThinking: true });

    // The engine split the round: marker matching would flip on the quoted open
    // tag and eat the rest of the answer.
    expect(out).toBe('the tag <think> is quoted in the answer');
  });

  it('does not marker-match the cut-off text once reasoning_content was seen', async () => {
    streamModelChatCompletion.mockImplementation(
      (_u: string, _request: ChatCompletionRequest, _m: unknown, handlers: FakeStreamHandlers) => {
        handlers.onReasoning('planning');
        handlers.onToken('partial with a <think> quoted tag');
        handlers.onDone('length');
      },
    );

    const err = await runPromptToMarkdown(ctx(), 'summarize', 'c1', {
      requireComplete: true,
      partialOnIncomplete: true,
      alwaysStripThinking: true,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PromptIncompleteError);
    expect((err as PromptIncompleteError).partialContent).toBe('partial with a <think> quoted tag');
  });
});
