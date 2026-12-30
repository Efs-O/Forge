import { describe, expect, it, vi } from 'vitest';
import { FakeRemoteChannel } from '../support/FakeRemoteChannel';
import {
  handleRemoteModelCommand,
  handleSpeedCommand,
  type SpeedCommandContext,
} from '../../src/remote/remoteModelCommands';
import { createRemoteModelSpeedReader } from '../../src/remote/remoteModelSpeed';
import { createLatestRequestMemory } from '../../src/sessions/latestRequestStats';
import { ForgeConfigSchema } from '../../src/config/schema';
import { expandAlias, splitModelProfile } from '../../src/config/ConfigResolver';
import type { RequestCapture } from '../../src/sessions/requestStats';
import type { ForgeHostStatus } from '../../src/sidebar/ForgeHostFacade';
import type { RemoteCommandContext } from '../../src/remote/RemoteCommandHandler';
import type { RemoteBinding, RemoteInboundEvent } from '../../src/remote/types';

const engineModel = 'strata-qwen4-ista-iq3xxs-multi';
const sentAtMs = 1_800_000_000_000;

function finished(
  overrides: Partial<RequestCapture['stats']> = {},
  model = engineModel,
): RequestCapture {
  return {
    body: '{}',
    url: 'http://127.0.0.1:8091/v1/chat/completions',
    model,
    sentAtMs,
    stats: {
      outcome: 'ok',
      finishReason: 'stop',
      client: { total_ms: 12_000, chunks: 200 },
      timings: { prompt_n: 517, prompt_ms: 3_668.7, predicted_n: 370, predicted_ms: 8_989.4 },
      ...overrides,
    },
  };
}

// The same resolution `remoteControllerOptions` wires in: alias expansion, then `@profile`.
const aliasConfig = ForgeConfigSchema.parse({
  models: [{ name: engineModel, provider: 'openai-compatible', endpoint: 'http://127.0.0.1:8091' }],
  aliases: { coder: engineModel },
  llama_server: { binary: 'llama-server' },
});
const resolveAliasBase = (name: string): string =>
  splitModelProfile(expandAlias(aliasConfig, name)).base;

function context(
  memory: ReturnType<typeof createLatestRequestMemory>,
  channel: FakeRemoteChannel,
  options: { activeModel?: string; resolveBase?: (name: string) => string } = {},
): SpeedCommandContext {
  const activeModel = options.activeModel ?? engineModel;
  const binding: RemoteBinding = {
    channel: 'telegram',
    chatId: 'chat-1',
    workspaceId: 'workspace-1',
    conversationId: 'conversation-1',
  };
  const status: ForgeHostStatus = {
    activeConversationId: 'conversation-1',
    conversations: [
      {
        id: 'conversation-1',
        title: 'Conversation 1',
        archived: false,
        activeModel,
        updatedAt: sentAtMs,
        requestCount: 0,
        toolCallCount: 0,
        compactCount: 0,
        activeMs: 0,
        clanker: false,
      },
    ],
    requestChains: [],
    streamingConversationIds: [],
    modelDemandConversationIds: [],
  };
  return {
    channel,
    store: { binding: () => binding },
    host: { status: () => status },
    signal: new AbortController().signal,
    getLatestModelSpeed: vi.fn(
      createRemoteModelSpeedReader(memory, options.resolveBase ?? ((name) => name)),
    ),
  };
}

const speedEvent: Extract<RemoteInboundEvent, { kind: 'text' }> = {
  channel: 'telegram',
  kind: 'text',
  providerMessageId: 'message-1',
  senderId: 'owner',
  chatId: 'chat-1',
  chatType: 'private',
  receivedAt: 1,
  text: '/speed',
};

async function speedReply(
  memory: ReturnType<typeof createLatestRequestMemory>,
  options: { activeModel?: string; resolveBase?: (name: string) => string } = {},
): Promise<string | undefined> {
  const channel = new FakeRemoteChannel('telegram');
  const ctx = context(memory, channel, options);
  await expect(handleSpeedCommand(speedEvent, ctx)).resolves.toEqual({ kind: 'handled' });
  return channel.sent[0]?.text;
}

describe('/speed reads the newest finished request from the in-memory request memory', () => {
  it('derives the rates from the counts and times, and says when it was sent', async () => {
    const memory = createLatestRequestMemory();
    memory.record(finished());
    expect(await speedReply(memory)).toBe(
      `Forge: latest completed model request in this window for ${engineModel}: 370 output tokens at 41.2 tok/s; 517 prompt tokens at 140.9 tok/s. Sent at ${new Date(sentAtMs).toISOString()}.`,
    );
  });

  it('reads an aliased chat through the target its requests were recorded under', async () => {
    const memory = createLatestRequestMemory();
    memory.record(finished());
    const reply = await speedReply(memory, { activeModel: 'coder', resolveBase: resolveAliasBase });
    expect(reply).toContain(`for coder: 370 output tokens at 41.2 tok/s`);
  });

  it('finds no requests for an alias when the lookup skips alias resolution', async () => {
    const memory = createLatestRequestMemory();
    memory.record(finished());
    expect(await speedReply(memory, { activeModel: 'coder' })).toContain(
      'no finished request for this model',
    );
  });

  it('says there is no prompt rate when the newest request processed no prompt', async () => {
    const memory = createLatestRequestMemory();
    memory.record(
      finished({ timings: { prompt_n: 0, prompt_ms: 0, predicted_n: 40, predicted_ms: 1_000 } }),
    );
    expect(await speedReply(memory)).toContain(
      '40 output tokens at 40.0 tok/s; 0 prompt tokens (no prompt rate: no prompt was processed).',
    );
  });

  it('says why there is no reading: no finished request in this window since it started', async () => {
    const memory = createLatestRequestMemory();
    memory.record(finished({ outcome: 'error' }));
    memory.record(finished({}, 'some-other-model'));
    expect(await speedReply(memory)).toBe(
      `Forge: latest completed model request speed is unavailable for ${engineModel}: no finished request for this model in this window since it started.`,
    );
  });

  it('says why there is no reading: the newest finished request has no engine timings', async () => {
    const memory = createLatestRequestMemory();
    memory.record(finished({ timings: undefined }));
    expect(await speedReply(memory)).toContain(
      'the newest finished request reported no engine timings',
    );
  });
});

describe('/speed is routed by the model-command router', () => {
  it('hands /speed to the speed handler, which replies on the channel', async () => {
    const memory = createLatestRequestMemory();
    memory.record(finished());
    const channel = new FakeRemoteChannel('telegram');
    // The router takes the whole window context. Only the fields /speed reads
    // are real here; the rest of the window is not needed to reach the handler.
    const routed = context(memory, channel) as RemoteCommandContext;
    await expect(
      handleRemoteModelCommand('/speed', undefined, speedEvent, routed),
    ).resolves.toEqual({ kind: 'handled' });
    expect(channel.sent[0]?.text).toContain(`for ${engineModel}`);
  });
});
