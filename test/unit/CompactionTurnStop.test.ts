import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  window: {
    showWarningMessage: () => Promise.resolve(undefined),
    showInformationMessage: () => Promise.resolve(undefined),
    createOutputChannel: () => ({
      appendLine: () => {},
      append: () => {},
      clear: () => {},
      show: () => {},
      dispose: () => {},
    }),
  },
  workspace: { getConfiguration: () => ({ get: () => undefined }) },
}));

const { streamModelChatCompletion } = vi.hoisted(() => ({
  streamModelChatCompletion: vi.fn(),
}));
vi.mock('../../src/llm/ChatClient', () => ({ streamModelChatCompletion }));

import { TurnLifecycle } from '../../src/sidebar/turn/TurnLifecycle';
import {
  runLocalProviderTurn,
  type ProviderTurnContext,
} from '../../src/sidebar/turn/ProviderTurn';
import { runModelTurn, type ModelTurnContext } from '../../src/sidebar/turn/ModelTurn';
import { compactMidTurn } from '../../src/sidebar/compaction/midTurnCompaction';
import {
  runMidTurnCompaction,
  type CompactionDeps,
} from '../../src/sidebar/compaction/CompactionService';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import type { ForgeConfig, ModelConfig } from '../../src/config/types';
import type { HostToWebview } from '../../src/sidebar/messageBridge';
import { ToolRegistry } from '../../src/tools/ToolRegistry';
import type { ToolDispatch } from '../../src/sidebar/toolDispatch/ToolDispatch';
import type { RuntimeModelCapabilities } from '../../src/backend/ModelCapabilities';
import type { ToolFailureTracker } from '../../src/tools/StripTools';
import type { CheckpointSession } from '../../src/checkpoint/CheckpointStack';

function makeConfig(): ForgeConfig {
  return {
    auto_compact: { enabled: true, at: 0.75, resume: true },
    models: [],
    tools: {},
  } as unknown as ForgeConfig;
}

function makeModel(): ModelConfig {
  return {
    name: 'test-model',
    num_ctx: 8192,
    max_tokens: 1024,
  } as unknown as ModelConfig;
}

function makeConversation(id = 'conv-1'): ConversationRuntime {
  return {
    id,
    title: 'Test chat',
    messages: [
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'did first task' },
      { role: 'user', content: 'second task' },
    ],
    createdAt: 0,
    updatedAt: 0,
    lastInputTokens: 7000,
  } as ConversationRuntime;
}

function makeHarness(compactMidTurnFn: ModelTurnContext['compactMidTurn']): {
  lifecycle: TurnLifecycle;
  posted: HostToWebview[];
  conv: ConversationRuntime;
  model: ModelConfig;
  ctrl: AbortController;
  runTurn: () => ReturnType<typeof runLocalProviderTurn>;
} {
  const lifecycle = new TurnLifecycle();
  const posted: HostToWebview[] = [];
  const conv = makeConversation();
  const model = makeModel();
  const ctrl = new AbortController();
  lifecycle.register(conv.id, ctrl);

  const postC = (msg: HostToWebview): void => {
    posted.push({ ...msg, conversationId: conv.id } as HostToWebview);
  };

  const config = makeConfig();
  const modelTurnCtx: ModelTurnContext = {
    getConfig: () => config,
    capabilities: async () =>
      ({
        nativeTools: false,
        thinkingTemplate: 'none',
        vision: false,
      }) as unknown as RuntimeModelCapabilities,
    toolRegistry: new ToolRegistry(),
    toolDispatch: {} as unknown as ToolDispatch,
    failureTracker: {
      shouldStrip: () => false,
    } as unknown as ToolFailureTracker,
    lifecycle,
    templateEngine: {
      render: () => 'system prompt',
    } as unknown as ModelTurnContext['templateEngine'],
    emitAgentProgress: () => undefined,
    warnOnce: () => undefined,
    compactMidTurn: compactMidTurnFn,
  };

  const checkpoint: CheckpointSession = {
    record: () => undefined,
    commit: async () => undefined,
    discard: async () => undefined,
  } as unknown as CheckpointSession;

  const providerCtx: ProviderTurnContext = {
    getConfig: () => config,
    pool: {
      acquire: async () => ({
        baseUrl: () => 'http://127.0.0.1:0',
        isReady: () => true,
        loadedModel: () => model.name,
      }),
      acquireForTurn: async () => ({
        backend: {
          baseUrl: () => 'http://127.0.0.1:0',
          isReady: () => true,
          loadedModel: () => model.name,
          stop: async () => undefined,
        },
        release: async () => undefined,
      }),
    } as unknown as ProviderTurnContext['pool'],
    checkpoints: {
      beginTurn: () => checkpoint,
      depth: () => 0,
      commitTurn: () => undefined,
    } as unknown as ProviderTurnContext['checkpoints'],
    lifecycle,
    events: {},
    emitAgentProgress: () => undefined,
    commitUserPrompt: (c, text) => {
      c.messages.push({ role: 'user', content: text });
    },
    runModelTurn: (req) => runModelTurn(modelTurnCtx, req),
  };

  return {
    lifecycle,
    posted,
    conv,
    model,
    ctrl,
    runTurn: () =>
      runLocalProviderTurn(providerCtx, {
        conv,
        model,
        text: 'hello',
        attachments: undefined,
        activeFile: undefined,
        ctrl,
        postC,
      }),
  };
}

describe('compaction failure and Stop before the first model round', () => {
  it('(a) ends the turn with an error and leaves the chat idle when compaction rejects', async () => {
    streamModelChatCompletion.mockReset();
    const h = makeHarness(async (conv, req, signal) =>
      compactMidTurn(
        {
          getConfig: makeConfig,
          snapshot: () => ({ used: 7000, max: 8192 }),
          compact: async () => {
            throw new Error('summarizer connection refused');
          },
        },
        conv,
        req,
        signal,
      ),
    );

    const outcome = await h.runTurn();

    expect(outcome.kind).toBe('failed');
    if (outcome.kind === 'failed') {
      expect(outcome.error).toContain('summarizer connection refused');
    }
    expect(h.lifecycle.isStreaming(h.conv.id)).toBe(false);
    expect(
      h.posted.some(
        (m) => m.type === 'error' && m.message.includes('summarizer connection refused'),
      ),
    ).toBe(true);
    expect(streamModelChatCompletion).not.toHaveBeenCalled();
  });

  it('(b) ends the turn and marks the chat idle when compaction hangs and Stop is pressed', async () => {
    streamModelChatCompletion.mockReset();
    let compactionStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      compactionStarted = resolve;
    });

    const h = makeHarness(async (conv, req, signal) =>
      compactMidTurn(
        {
          getConfig: makeConfig,
          snapshot: () => ({ used: 7000, max: 8192 }),
          compact: async () => {
            compactionStarted();
            // Simulates a hung compaction call that ignores cancellation on its own.
            return await new Promise<never>(() => undefined);
          },
        },
        conv,
        req,
        signal,
      ),
    );

    const turnPromise = h.runTurn();
    await startedPromise;
    expect(h.lifecycle.isStreaming(h.conv.id)).toBe(true);

    const cancelResult = await Promise.race([
      h.lifecycle.cancel(h.conv.id, 'user pressed Stop').then(() => 'settled'),
      new Promise<string>((resolve) => setTimeout(() => resolve('timed-out'), 250)),
    ]);

    expect(cancelResult).toBe('settled');
    const outcome = await turnPromise;
    expect(outcome.kind).toBe('cancelled');
    expect(h.lifecycle.isStreaming(h.conv.id)).toBe(false);
    expect(h.posted.some((m) => m.type === 'done' && m.finishReason === 'cancelled')).toBe(true);
    expect(streamModelChatCompletion).not.toHaveBeenCalled();
  });

  it('(c) threads the turn AbortSignal through runMidTurnCompaction to runPromptToMarkdown', async () => {
    const conv = makeConversation('conv-signal');
    const posted: HostToWebview[] = [];
    let observedSignal: AbortSignal | undefined;
    let promptStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      promptStarted = resolve;
    });

    const deps: CompactionDeps = {
      post: (msg) => posted.push(msg),
      getConversation: () => conv,
      persistSession: () => undefined,
      postSessionSync: () => undefined,
      invalidateExactTokenBudget: () => undefined,
      postTokenBudget: () => undefined,
      isStreaming: () => true,
      beginCompaction: () => () => undefined,
      currentLocalTime: () => '2026-12-06 09:00',
      runPromptToMarkdown: async (_text, _convId, options) => {
        observedSignal = (options as { signal?: AbortSignal } | undefined)?.signal;
        promptStarted();
        return await new Promise<string>((_resolve, reject) => {
          observedSignal?.addEventListener(
            'abort',
            () => reject(new Error('aborted by turn signal')),
            { once: true },
          );
        });
      },
    };

    const ctrl = new AbortController();
    const compactionPromise = runMidTurnCompaction(deps, conv.id, 7000, ctrl.signal);
    await startedPromise;

    expect(observedSignal).toBe(ctrl.signal);
    ctrl.abort(new Error('user pressed Stop'));

    await expect(compactionPromise).rejects.toThrow();
    expect(posted.some((m) => m.type === 'error')).toBe(false);
  });

  it('(d) names the chat on the compaction summary request, so Strata files it under its letter', async () => {
    const conv = makeConversation('conv-signal');
    let observedLabel: string | undefined;
    const deps: CompactionDeps = {
      post: () => undefined,
      getConversation: () => conv,
      persistSession: () => undefined,
      postSessionSync: () => undefined,
      invalidateExactTokenBudget: () => undefined,
      postTokenBudget: () => undefined,
      isStreaming: () => true,
      beginCompaction: () => () => undefined,
      currentLocalTime: () => '2026-12-06 09:00',
      runPromptToMarkdown: async (_text, _convId, options) => {
        observedLabel = options?.laneLabel;
        // Ends the summary here: only the request's label is under test.
        throw new Error('stop after the request was made');
      },
    };

    await runMidTurnCompaction(deps, conv.id, 7000).catch(() => undefined);

    // `strataLaneLabel`: the title, then the last six characters of the conversation id.
    expect(observedLabel).toBe('Test chat #signal');
  });
});
