import { describe, expect, it } from 'vitest';
import {
  remoteTurnsInFlight,
  waitForRemoteTurnsToEnd,
} from '../../src/remote/remoteReloadDeferral';
import type { RemoteBinding } from '../../src/remote/types';

const binding = (channel: RemoteBinding['channel'], conversationId: string): RemoteBinding => ({
  channel,
  chatId: `chat-${conversationId}`,
  workspaceId: 'workspace',
  conversationId,
});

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
    // The sidebar is working on a chat that happens to have a `fake` binding.
    // This window runs no fake transport, so there is nothing here to restart
    // and no phone turn of its own to wait for.
    expect(
      remoteTurnsInFlight({
        bindings: () => [binding('fake', 'c1')],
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
      superseded: () => false,
      signal: new AbortController().signal,
      pollMs: 10,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight = [];
    await expect(wait).resolves.toBe('idle');
  });

  it('gives up once any later ask has been made', async () => {
    // A counter, because a later ask can carry the same config object the wait
    // is working on; nothing that compares configs would see it.
    let asks = 1;
    const wait = waitForRemoteTurnsToEnd({
      inFlight: () => ['c1'],
      superseded: () => asks !== 1,
      signal: new AbortController().signal,
      pollMs: 10,
    });
    asks = 2;
    await expect(wait).resolves.toBe('superseded');
  });

  it('keeps waiting while the count still names this ask', async () => {
    const asks = 1;
    let inFlight = ['c1'];
    const wait = waitForRemoteTurnsToEnd({
      inFlight: () => inFlight,
      superseded: () => asks !== 1,
      signal: new AbortController().signal,
      pollMs: 10,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(asks).toBe(1);
    inFlight = [];
    await expect(wait).resolves.toBe('idle');
  });

  it('gives up when the window is going away', async () => {
    const ctrl = new AbortController();
    const wait = waitForRemoteTurnsToEnd({
      inFlight: () => ['c1'],
      superseded: () => false,
      signal: ctrl.signal,
      pollMs: 10,
    });
    ctrl.abort();
    await expect(wait).resolves.toBe('superseded');
  });
});
