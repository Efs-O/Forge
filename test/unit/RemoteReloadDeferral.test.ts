import { describe, expect, it } from 'vitest';
import type { ForgeConfig } from '../../src/config/types';
import {
  remoteTurnsInFlight,
  waitForRemoteTurnsToEnd,
} from '../../src/remote/remoteReloadDeferral';

const binding = (channel: string, conversationId: string) => ({
  channel,
  chatId: `chat-${conversationId}`,
  workspaceId: 'workspace',
  conversationId,
});

const config = { remote: { enabled: true } } as ForgeConfig;

describe('which turns a config reload must wait for', () => {
  it('counts a chat bound to a transport this window runs, and nothing else', () => {
    expect(
      remoteTurnsInFlight({
        bindings: () => [binding('telegram', 'c1'), binding('telegram', 'c2')],
        streamingConversationIds: ['c1'],
        requestChains: [],
        activeChannels: ['telegram'],
      }),
    ).toEqual(['c1']);
  });

  it('counts a request chain between rounds as well as a streaming turn', () => {
    expect(
      remoteTurnsInFlight({
        bindings: () => [binding('telegram', 'c1')],
        streamingConversationIds: [],
        requestChains: [{ conversationId: 'c1' }],
        activeChannels: ['telegram'],
      }),
    ).toEqual(['c1']);
  });

  it('ignores a chat bound to a channel this window does not run', () => {
    // The sidebar is working on a chat that happens to have a whatsapp binding.
    // This window runs no whatsapp transport, so there is nothing here to restart
    // and no phone turn of its own to wait for.
    expect(
      remoteTurnsInFlight({
        bindings: () => [binding('whatsapp', 'c1')],
        streamingConversationIds: ['c1'],
        requestChains: [],
        activeChannels: ['telegram'],
      }),
    ).toEqual([]);
  });

  it('ignores a busy chat with no remote binding at all', () => {
    expect(
      remoteTurnsInFlight({
        bindings: () => [binding('telegram', 'c1')],
        streamingConversationIds: ['c9'],
        requestChains: [],
        activeChannels: ['telegram'],
      }),
    ).toEqual([]);
  });
});

describe('the deferred reload wait', () => {
  it('returns idle once nothing is in flight', async () => {
    let inFlight = ['c1'];
    const wait = waitForRemoteTurnsToEnd({
      inFlight: () => inFlight,
      config,
      latestRequested: () => config,
      signal: new AbortController().signal,
      pollMs: 10,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight = [];
    await expect(wait).resolves.toBe('idle');
  });

  it('gives up when a newer config has been asked for', async () => {
    const newer = { remote: { enabled: true } } as ForgeConfig;
    await expect(
      waitForRemoteTurnsToEnd({
        inFlight: () => ['c1'],
        config,
        latestRequested: () => newer,
        signal: new AbortController().signal,
        pollMs: 10,
      }),
    ).resolves.toBe('superseded');
  });

  it('gives up when the window is going away', async () => {
    const ctrl = new AbortController();
    const wait = waitForRemoteTurnsToEnd({
      inFlight: () => ['c1'],
      config,
      latestRequested: () => config,
      signal: ctrl.signal,
      pollMs: 10,
    });
    ctrl.abort();
    await expect(wait).resolves.toBe('superseded');
  });
});
