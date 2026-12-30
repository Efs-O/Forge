import { describe, expect, it } from 'vitest';
import { buildRoundRequest } from '../../src/agent/buildRoundRequest';
import { RoundContextPlan } from '../../src/agent/RoundContextPlan';
import type { ModelConfig } from '../../src/config/types';
import type { ChatMessage, ToolDefinition } from '../../src/llm/types';

const TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a workspace file.',
      parameters: { type: 'object', properties: {} },
    },
  },
];

const MESSAGES: ChatMessage[] = [{ role: 'user', content: 'go' }];

function build(model: ModelConfig, suppressThinking = false, canUseThinkingKwargs = true) {
  return buildRoundRequest({
    model,
    prepared: MESSAGES,
    toolDefinitions: TOOLS,
    nativeTools: true,
    stripAllTools: undefined,
    includeUsage: true,
    maxOutputTokens: 4096,
    canUseThinkingKwargs,
    suppressThinking,
    outputRoom: undefined,
  });
}

const SAMPLED: ModelConfig = {
  name: 'sampled',
  sampling: { temperature: 0.31, top_p: 0.77, seed: 1234, stop: ['<|end|>'] },
};

describe('buildRoundRequest recovery request', () => {
  // The retry is the same round with the tools taken away. Built from the
  // un-merged base it ran at the server's own temperature with no seed and no
  // stop list, so the recovery round was not comparable to the round that just
  // failed — and a model that only misbehaves at its configured temperature
  // misbehaved again forever.
  it('carries the same sampling as the request it recovers from', () => {
    const built = build(SAMPLED);
    expect(built.usesNativeTools).toBe(true);
    expect(built.request.tools).toHaveLength(1);
    expect(built.fallbackRequest.tools).toBeUndefined();
    expect(built.fallbackRequest.temperature).toBe(built.request.temperature);
    expect(built.fallbackRequest.top_p).toBe(built.request.top_p);
    expect(built.fallbackRequest.seed).toBe(built.request.seed);
    expect(built.fallbackRequest.stop).toEqual(built.request.stop);
    expect(built.fallbackRequest.max_tokens).toBe(built.request.max_tokens);
  });

  it('teaches the fenced format only on the tool-less request', () => {
    const built = build(SAMPLED);
    const primary = String(built.request.messages[0]?.content ?? '');
    const fallback = String(built.fallbackRequest.messages[0]?.content ?? '');
    expect(primary).not.toContain('Native tool calling is unavailable');
    expect(fallback).toContain('Native tool calling is unavailable');
  });

  it('keeps a deliberate thinking-off override on both requests', () => {
    const built = build({ name: 'llama-ish', think: true }, true);
    expect(built.request.chat_template_kwargs).toMatchObject({ enable_thinking: false });
    expect(built.fallbackRequest.chat_template_kwargs).toEqual(built.request.chat_template_kwargs);
  });

  // A Strata body that turns thinking off carries kwargs `enable_thinking: false`.
  // Only a `none` off-effort survives beside it (Strata 400s the other levels).
  it('sends only the none off-effort on a Strata recovery round', () => {
    const strata: ModelConfig = {
      name: 'qwen38',
      provider: 'openai-compatible',
      think: true,
      reasoning_effort: 'xhigh',
      thinking_off_effort: 'none',
    };
    for (const request of [build(strata, true).request, build(strata, true).fallbackRequest]) {
      expect(request.chat_template_kwargs).toMatchObject({ enable_thinking: false });
      expect(request.reasoning_effort).toBe('none');
    }
  });
});

// Drives the real preflight: a recovery round is `preflight(1, 1)` (the
// reasoning-stop retry), a normal round is `preflight(1, 0)`.
function planFor(model: ModelConfig, canUseThinkingKwargs: boolean, recovering: boolean) {
  const plan = new RoundContextPlan({
    model,
    messages: [...MESSAGES],
    getToolDefinitions: () => TOOLS,
    resolveBaseUrl: async () => 'http://127.0.0.1:1',
    dispatchToolCalls: async () => undefined,
    signal: new AbortController().signal,
    maxRounds: 1,
    nativeTools: true,
    canUseThinkingKwargs,
  });
  return plan.preflight(1, recovering ? 1 : 0);
}

describe('RoundContextPlan recovery thinking-off effort', () => {
  // A cloud entry has no thinking kwargs, so its off-switch is the configured
  // `thinking_off_effort`. The recovery round sends it; a normal round keeps the
  // entry's own effort.
  const openrouter: ModelConfig = {
    name: 'deepseek',
    provider: 'openrouter',
    reasoning_effort: 'high',
    thinking_off_effort: 'none',
  };

  it('sends the configured off-effort on a recovery round and the entry effort otherwise', async () => {
    const recovery = await planFor(openrouter, false, true);
    expect(recovery.request.reasoning_effort).toBe('none');
    expect(recovery.built.fallbackRequest.reasoning_effort).toBe('none');
    expect((await planFor(openrouter, false, false)).request.reasoning_effort).toBe('high');
  });

  // A Strata body that turns thinking off carries kwargs `enable_thinking: false`.
  // The normalizer strips every off-effort except `none` (Strata 400s `low`).
  it('keeps a Strata recovery body on enable_thinking:false with only the none off-effort', async () => {
    const strata: ModelConfig = {
      name: 'qwen38',
      provider: 'openai-compatible',
      think: true,
      reasoning_effort: 'xhigh',
      thinking_off_effort: 'none',
    };
    const recovery = await planFor(strata, true, true);
    for (const request of [recovery.request, recovery.built.fallbackRequest]) {
      expect(request.chat_template_kwargs).toMatchObject({ enable_thinking: false });
      expect(request.reasoning_effort).toBe('none');
    }
    expect((await planFor(strata, true, false)).request.reasoning_effort).toBe('xhigh');
  });

  // The llama.cpp and Ollama paths never take the off-effort on a recovery round:
  // the recovery body carries the same effort as a normal round.
  it.each([
    ['llama.cpp', undefined],
    ['ollama', 'ollama'],
  ] as const)('leaves the effort alone on a %s recovery round', async (_label, provider) => {
    const model: ModelConfig = {
      name: 'local',
      provider,
      reasoning_effort: 'high',
      thinking_off_effort: 'none',
    };
    const recovery = await planFor(model, false, true);
    const normal = await planFor(model, false, false);
    expect(recovery.request.reasoning_effort).toBe(normal.request.reasoning_effort);
    expect(recovery.request.reasoning_effort).not.toBe('none');
  });
});

describe('RoundContextPlan recovery body on a cloud route with a kwargs route', () => {
  // The resolved model carries think:true (it came from defaults or a group), so
  // the cloud route also takes enable_thinking:false. A top-level none is kept.
  it('keeps a top-level none on a cloud recovery body that carries enable_thinking:false', async () => {
    const model: ModelConfig = {
      name: 'deepseek',
      provider: 'openrouter',
      think: true,
      reasoning_effort: 'high',
      thinking_off_effort: 'none',
    };
    const recovery = await planFor(model, true, true);
    expect(recovery.request.chat_template_kwargs).toMatchObject({ enable_thinking: false });
    expect(recovery.request.reasoning_effort).toBe('none');
    expect(recovery.built.fallbackRequest.reasoning_effort).toBe('none');
  });

  // Strata answers enable_thinking:false with low with HTTP 400, so only none survives.
  it('strips a non-none off-effort from a cloud recovery body that carries enable_thinking:false', async () => {
    const model: ModelConfig = {
      name: 'deepseek',
      provider: 'openrouter',
      think: true,
      reasoning_effort: 'high',
      thinking_off_effort: 'low',
    };
    const recovery = await planFor(model, true, true);
    expect(recovery.request.chat_template_kwargs).toMatchObject({ enable_thinking: false });
    expect(recovery.request.reasoning_effort).toBeUndefined();
  });

  // The owner's Strata shape (no thinking_off_effort): the recovery body is pinned.
  it('pins the recovery body of a Strata entry with no thinking_off_effort', async () => {
    const strata: ModelConfig = {
      name: 'qwen4',
      provider: 'openai-compatible',
      reasoning_effort: 'xhigh',
      sampling: { preserve_thinking: true },
    };
    const recovery = await planFor(strata, true, true);
    expect(recovery.request.chat_template_kwargs).toEqual({
      preserve_thinking: true,
      enable_thinking: false,
    });
    expect(recovery.request.reasoning_effort).toBeUndefined();
    expect((await planFor(strata, true, false)).request.reasoning_effort).toBe('xhigh');
  });
});

describe('llama.cpp recovery body stays free of the effort', () => {
  // The llama.cpp kwargs carry the off-switch; a top-level none beside them is not
  // kept on this route, so the recovery body has no effort at all.
  it('sends enable_thinking:false with no effort on a llama.cpp recovery round', async () => {
    const model: ModelConfig = {
      name: 'qwen38',
      provider: 'llama.cpp',
      chat_template_thinking: true,
      think: true,
      reasoning_effort: 'high',
      thinking_off_effort: 'none',
    };
    const recovery = await planFor(model, true, true);
    expect(recovery.request.chat_template_kwargs).toMatchObject({ enable_thinking: false });
    expect(recovery.request.chat_template_kwargs).not.toHaveProperty('reasoning_effort');
    expect(recovery.request.reasoning_effort).toBeUndefined();
  });
});
