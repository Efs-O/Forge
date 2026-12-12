/**
 * `/logs` and `Forge: Show Backend Console` both answer through this resolver,
 * so it is tested here once: which surface gets revealed, and the line the user
 * sees when nothing can be. No vscode mock - `showModelLog.ts` reaches only
 * config types and the structural follower/pool types.
 */
import { describe, expect, it, vi } from 'vitest';
import { showModelLog } from '../../src/backend/showModelLog';
import { conversationModelName, resolveConversationModel } from '../../src/chat/conversationModel';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import { testConfig } from '../support/configFixture';

const STRATA_LOG = '/logs/strata-server.log';

const config = testConfig({
  active_model: 'strata',
  aliases: { 'strata-coder': 'strata' },
  profiles: { fast: {} },
  models: [
    {
      name: 'strata',
      display_name: 'Strata Coder',
      provider: 'openai-compatible',
      endpoint: 'http://127.0.0.1:8092/v1',
      server_log: STRATA_LOG,
      profiles: ['fast'],
    },
    {
      name: 'direct',
      provider: 'llama.cpp',
      gguf_path: '/models/direct.gguf',
      profiles: ['fast'],
    },
    {
      name: 'cloud',
      display_name: 'Cloud Big',
      provider: 'openai',
      endpoint: 'https://api.cloud.example/v1',
      api_key_secret: 'sk-secret-value',
    },
    { name: 'local-ollama', provider: 'ollama', model: 'qwen:latest' },
    {
      name: 'strata-managed',
      display_name: 'Strata Managed',
      provider: 'openai-compatible',
      endpoint: 'http://127.0.0.1:8123/v1',
      unload_path: '/unload',
    },
  ],
});

/** The pool as this resolver sees it: records the name it was asked for. */
function fakePool(revealed: boolean, shown: string[]) {
  return {
    showConsole: (name?: string) => {
      shown.push(name ?? '<no name>');
      return revealed;
    },
  };
}

/** The follower registry as this resolver sees it: holds `paths`, records asks. */
function fakeFollowers(paths: string[], asked: string[]) {
  return {
    show: (path: string) => {
      asked.push(path);
      return paths.includes(path);
    },
  };
}

const chatOn = (id: string, activeModel: string | undefined): ConversationRuntime =>
  ({ id, active_model: activeModel }) as ConversationRuntime;

/** Resolve exactly the way the two callers do: the chat's own model first. */
function resolveFor(conversation: ConversationRuntime) {
  const lookup = (id: string) => (id === conversation.id ? conversation : undefined);
  return {
    entry: resolveConversationModel(config, conversation.id, lookup),
    modelName: conversationModelName(config, conversation),
  };
}

describe('showModelLog', () => {
  it('reveals the followed server log and never asks the pool', () => {
    const asked: string[] = [];
    const shown: string[] = [];
    const outcome = showModelLog({
      entry: config.models[0],
      modelName: 'strata',
      followers: fakeFollowers([STRATA_LOG], asked),
      pool: fakePool(true, shown),
    });

    expect(outcome).toEqual({ kind: 'follower' });
    expect(asked).toEqual([STRATA_LOG]);
    expect(shown).toEqual([]);
  });

  it('falls back to the console of the model it was named, not of any slot', () => {
    const shown: string[] = [];
    const outcome = showModelLog({
      entry: config.models[1],
      modelName: 'direct',
      followers: fakeFollowers([], []),
      pool: fakePool(true, shown),
    });

    expect(outcome).toEqual({ kind: 'console' });
    expect(shown).toEqual(['direct']);
  });

  it('a chat whose own active_model differs from the config gets its own model', () => {
    const asked: string[] = [];
    const shown: string[] = [];
    const conversation = chatOn('chat-1', 'direct');
    const outcome = showModelLog({
      ...resolveFor(conversation),
      followers: fakeFollowers([STRATA_LOG], asked),
      pool: fakePool(true, shown),
    });

    // The config's model is Strata, which has a followed log: had the config
    // won, this would have revealed that channel instead of `direct`'s console.
    expect(outcome).toEqual({ kind: 'console' });
    expect(asked).toEqual([]);
    expect(shown).toEqual(['direct']);
  });

  it('an alias resolves to its target model, so that model log is the one revealed', () => {
    const asked: string[] = [];
    const conversation = chatOn('chat-alias', 'strata-coder');
    const outcome = showModelLog({
      ...resolveFor(conversation),
      followers: fakeFollowers([STRATA_LOG], asked),
      pool: fakePool(false, []),
    });

    expect(outcome).toEqual({ kind: 'follower' });
    expect(asked).toEqual([STRATA_LOG]);
  });

  it('a profiled name resolves to the model itself and reaches the pool as written', () => {
    const shown: string[] = [];
    const conversation = chatOn('chat-profile', 'direct@fast');
    const outcome = showModelLog({
      ...resolveFor(conversation),
      followers: fakeFollowers([], []),
      pool: fakePool(true, shown),
    });

    expect(outcome).toEqual({ kind: 'console' });
    // The raw name goes to the pool, which normalises it against its own keys.
    expect(shown).toEqual(['direct@fast']);
  });

  it('says so for a cloud model, naming it without leaking its endpoint or key', () => {
    const outcome = showModelLog({
      entry: config.models[2],
      modelName: 'cloud',
      followers: fakeFollowers([], []),
      pool: fakePool(false, []),
    });

    expect(outcome.kind).toBe('none');
    const reason = outcome.kind === 'none' ? outcome.reason : '';
    expect(reason).toContain('Cloud Big');
    expect(reason).toMatch(/cloud/u);
    expect(reason).not.toMatch(/https|api\.cloud|sk-secret/u);
  });

  it('says so when a server_log is configured but nothing follows it', () => {
    const outcome = showModelLog({
      entry: config.models[0],
      modelName: 'strata',
      followers: fakeFollowers([], []),
      pool: fakePool(false, []),
    });

    expect(outcome.kind).toBe('none');
    const reason = outcome.kind === 'none' ? outcome.reason : '';
    expect(reason).toContain('Strata Coder');
    expect(reason).toMatch(/not being followed/u);
  });

  it('says so for an Ollama model, naming it and no OS path', () => {
    const outcome = showModelLog({
      entry: config.models[3],
      modelName: 'local-ollama',
      followers: fakeFollowers([], []),
      pool: fakePool(false, []),
    });

    expect(outcome.kind).toBe('none');
    const reason = outcome.kind === 'none' ? outcome.reason : '';
    expect(reason).toContain('local-ollama');
    expect(reason).toMatch(/Ollama/u);
    expect(reason).not.toMatch(/[\\/]/u);
  });

  it('does not call a local openai-compatible server a cloud model', () => {
    const outcome = showModelLog({
      entry: config.models[4],
      modelName: 'strata-managed',
      followers: fakeFollowers([], []),
      pool: fakePool(false, []),
    });

    expect(outcome.kind).toBe('none');
    const reason = outcome.kind === 'none' ? outcome.reason : '';
    expect(reason).toContain('Strata Managed');
    // `openai-compatible` is how a managed engine (Strata) and a hand-started
    // llama-server are declared. An entry with an `unload_path` is this machine's,
    // so the cloud wording would send the user looking for a hosted endpoint.
    expect(reason).not.toMatch(/cloud/u);
    expect(reason).toMatch(/runs outside Forge/u);
    expect(reason).toMatch(/server_log/u);
  });

  it('says so when no server for a local model is running in this window', () => {
    const outcome = showModelLog({
      entry: config.models[1],
      modelName: 'direct',
      followers: fakeFollowers([], []),
      pool: fakePool(false, []),
    });

    expect(outcome.kind).toBe('none');
    const reason = outcome.kind === 'none' ? outcome.reason : '';
    expect(reason).toContain('direct');
    expect(reason).toMatch(/no server.*running in this window/u);
  });

  it('says so for a name that resolves to no model, naming it', () => {
    const showConsole = vi.fn(() => true);
    const outcome = showModelLog({
      entry: undefined,
      modelName: 'ghost',
      followers: fakeFollowers([], []),
      pool: { showConsole },
    });

    expect(outcome.kind).toBe('none');
    const reason = outcome.kind === 'none' ? outcome.reason : '';
    expect(reason).toContain('ghost');
    // Nothing was resolved, so nothing was revealed.
    expect(showConsole).not.toHaveBeenCalled();
  });
});
