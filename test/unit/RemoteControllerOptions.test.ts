import { describe, expect, it } from 'vitest';
import * as path from 'path';
import { ForgeConfigSchema } from '../../src/config/schema';
import { RemoteConfigSchema } from '../../src/config/remoteSchema';
import {
  buildRemoteControllerOptions,
  speedReaderFor,
} from '../../src/remote/remoteControllerOptions';
import { testRemoteControllerOptionsDeps } from '../support/remoteControllerOptions';
import { createLatestRequestMemory } from '../../src/sessions/latestRequestStats';

function config(remote: Record<string, unknown>) {
  return ForgeConfigSchema.parse({
    models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
    remote: { enabled: true, ...remote },
  });
}

const deps = testRemoteControllerOptionsDeps();

describe('remote.unlock_backlog_max', () => {
  it('defaults to five and accepts only integers from one through fifty', () => {
    expect(RemoteConfigSchema.parse({})?.unlock_backlog_max).toBe(5);
    expect(RemoteConfigSchema.parse({ unlock_backlog_max: 1 })?.unlock_backlog_max).toBe(1);
    expect(RemoteConfigSchema.parse({ unlock_backlog_max: 50 })?.unlock_backlog_max).toBe(50);
    expect(RemoteConfigSchema.safeParse({ unlock_backlog_max: 0 }).success).toBe(false);
    expect(RemoteConfigSchema.safeParse({ unlock_backlog_max: 51 }).success).toBe(false);
    expect(RemoteConfigSchema.safeParse({ unlock_backlog_max: 2.5 }).success).toBe(false);
  });

  it('maps the live config value into RemoteControllerOptions', () => {
    expect(buildRemoteControllerOptions(config({}), deps).unlockBacklogMax).toBe(5);
    expect(
      buildRemoteControllerOptions(config({ unlock_backlog_max: 17 }), deps).unlockBacklogMax,
    ).toBe(17);
  });

  it('carries project-scoped approval policy lines to remote /approvals', () => {
    // The project folder has to be one every runner calls absolute: the remote
    // options ask `approvalPolicyLinesForWorkspace`, which drops a rule whose
    // workspace it cannot resolve — and `N:/ws/project` resolves only on Windows.
    const project = path.resolve('/ws/project').replace(/\\/gu, '/');
    const other = path.resolve('/ws/other').replace(/\\/gu, '/');
    const active = ForgeConfigSchema.parse({
      models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
      remote: { enabled: true },
      approvals: {
        always: [
          { key: 'cross_chat', workspace: project },
          { key: 'tool:browser', workspace: other },
        ],
      },
    });
    const options = buildRemoteControllerOptions(active, {
      ...deps,
      workspaceRoot: project,
    });

    expect(options.getApprovalPolicyLines?.()).toEqual([
      'Always in this project: messages to other chats  (cross_chat)',
    ]);
  });
});

describe('getLatestModelSpeed resolves aliases through the live config', () => {
  it('reads a request recorded under an alias target when asked by the alias', async () => {
    // Fails if the alias step is removed: the request is recorded under the target, so only an
    // alias-resolving lookup for `coder` finds it.
    const target = 'strata-qwen4-ista-iq3xxs-multi';
    const withAlias = ForgeConfigSchema.parse({
      models: [{ name: target, provider: 'openai-compatible', endpoint: 'http://127.0.0.1:8091' }],
      aliases: { coder: target },
      remote: { enabled: true },
    });
    const latestRequests = createLatestRequestMemory();
    latestRequests.record({
      body: '{}',
      url: 'http://127.0.0.1:8091/v1/chat/completions',
      model: target,
      sentAtMs: 1_800_000_000_000,
      stats: {
        outcome: 'ok',
        finishReason: 'stop',
        client: { total_ms: 12_000, chunks: 200 },
        timings: { prompt_n: 517, prompt_ms: 3_668.7, predicted_n: 370, predicted_ms: 8_989.4 },
      },
    });
    const options = buildRemoteControllerOptions(
      withAlias,
      testRemoteControllerOptionsDeps({ latestRequests }),
    );
    const reading = await options.getLatestModelSpeed?.('coder');
    expect(reading?.kind).toBe('measured');
  });
});

describe('speedReaderFor takes the /speed role alone', () => {
  it('resolves an alias through the live config with only the request memory supplied', async () => {
    // Fails if the alias step is dropped from speedReaderFor: the request is recorded under the
    // target, and the reader is handed nothing but { latestRequests }.
    const target = 'strata-qwen4-ista-iq3xxs-multi';
    const withAlias = ForgeConfigSchema.parse({
      models: [{ name: target, provider: 'openai-compatible', endpoint: 'http://127.0.0.1:8091' }],
      aliases: { coder: target },
      remote: { enabled: true },
    });
    const latestRequests = createLatestRequestMemory();
    latestRequests.record({
      body: '{}',
      url: 'http://127.0.0.1:8091/v1/chat/completions',
      model: target,
      sentAtMs: 1_800_000_000_000,
      stats: {
        outcome: 'ok',
        finishReason: 'stop',
        client: { total_ms: 12_000, chunks: 200 },
        timings: { prompt_n: 517, prompt_ms: 3_668.7, predicted_n: 370, predicted_ms: 8_989.4 },
      },
    });
    const reader = speedReaderFor({ latestRequests }, withAlias);
    expect((await reader('coder')).kind).toBe('measured');
  });
});
