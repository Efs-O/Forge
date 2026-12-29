/**
 * Two durability gaps in the transport lease handover.
 *
 * • An outbox item left in `sending` by a window that died mid-send was reset to
 *   `pending` only at start-up (`RemoteRequestStore.load`), so a live window
 *   taking the lease over from that window never resent it. The reset now happens
 *   once the lease is actually held, and only for that lease's channel.
 * • `stopTransport` ran the voice dispose before its try/finally, so a rejecting
 *   dispose skipped the controller stop, the lease release and the claim-owner
 *   clear — and the next window then waited out the stale horizon for a
 *   transport that was already gone.
 *
 * The lease here is the real `FileLease` over a temporary directory: what these
 * tests are about is who holds it and what the store says afterwards.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemoteRequestStore } from '../../src/remote/RemoteRequestStore';
import { RemoteTransportLease } from '../../src/remote/RemoteTransportLease';
import {
  RemoteTransportManager,
  type ActiveTransport,
} from '../../src/remote/RemoteTransportManager';
import type { RemoteAuth } from '../../src/remote/RemoteAuth';
import type { RemoteAuditLog } from '../../src/remote/RemoteAuditLog';
import type { RemoteControllerOptionsDeps } from '../../src/remote/remoteControllerOptions';
import type {
  RemoteChannel,
  RemoteOutboxRecord,
  RemoteRuntimeOptions,
} from '../../src/remote/types';
import type { RemoteController } from '../../src/remote/RemoteController';
import type { HostSubscriptions } from '../../src/remote/remoteHostSubscriptions';
import type { JobOutboxWatcher } from '../../src/remote/JobOutboxWatcher';
import type { VoiceBridgeBundle } from '../../src/remote/RemoteVoiceBridge';

const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

async function fixture(): Promise<{
  directory: string;
  store: RemoteRequestStore;
}> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-durability-'));
  directories.push(directory);
  const store = new RemoteRequestStore(path.join(directory, 'remote-state-v2.json'));
  await store.load();
  return { directory, store };
}

/** One outbox item for a channel, left in the state a crash mid-send leaves. */
async function sending(store: RemoteRequestStore, channel: RemoteOutboxRecord['channel']) {
  await store.notifyOutbox(channel, 'chat', 'stuck message');
  const items = store.contactRead((snapshot) => snapshot.outbox);
  const item = items[items.length - 1];
  await store.markOutbox(item.id, 'sending');
  return item.id;
}

/** The state of every outbox item, by id. */
function outboxStates(store: RemoteRequestStore): Record<string, RemoteOutboxRecord['state']> {
  return Object.fromEntries(
    store.contactRead((snapshot) => snapshot.outbox).map((item) => [item.id, item.state]),
  );
}

/** A manager whose only job here is the lease: every other dep is unused. */
function managerFor(store: RemoteRequestStore, directory: string) {
  const setClaimOwner = vi.spyOn(store, 'setClaimOwner');
  const instance = new RemoteTransportManager({
    options: {
      storageDirectory: directory,
      workspaceId: 'workspace',
      host: {} as never,
      notifyLocal: vi.fn(),
    } as unknown as RemoteRuntimeOptions,
    store,
    auth: {} as unknown as RemoteAuth,
    audit: {} as unknown as RemoteAuditLog,
    controllerOptionsDeps: {} as unknown as RemoteControllerOptionsDeps,
    onCompaction: vi.fn(),
    onBeforeConversationNotify: async () => undefined,
    onTransportStopped: vi.fn(),
    notifyStatus: vi.fn(),
  });
  const acquireLease = (
    instance as unknown as {
      acquireTransportLease(channel: 'telegram'): Promise<RemoteTransportLease>;
    }
  ).acquireTransportLease.bind(instance);
  return { instance, acquireLease, setClaimOwner };
}

/** The order a stopping transport runs its steps in; pinned by these tests. */
const STOP_ORDER = [
  'subscriptions.dispose',
  'outbox.stop',
  'controller.stop',
  'voice.dispose',
  'lease.release',
];

/**
 * A transport whose every step records that it ran, with the two steps that can
 * reject given the error to reject with — the identity matters, because one
 * failure has to reach the caller as the very error it was rejected with. The
 * lease release always succeeds: what these tests are about is the steps behind
 * a rejection, and the cleanups behind all of them.
 */
function transportFor(
  order: string[],
  failures: { controller?: Error; voice?: Error } = {},
): ActiveTransport {
  return {
    channel: {} as RemoteChannel,
    controller: {
      stop: vi.fn(async () => {
        order.push('controller.stop');
        if (failures.controller !== undefined) throw failures.controller;
      }),
    } as unknown as RemoteController,
    lease: {
      release: vi.fn(async () => {
        order.push('lease.release');
      }),
    } as unknown as RemoteTransportLease,
    subscriptions: {
      dispose: vi.fn(() => {
        order.push('subscriptions.dispose');
      }),
    } as unknown as HostSubscriptions,
    abort: new AbortController(),
    jobOutboxWatcher: {
      stop: vi.fn(() => {
        order.push('outbox.stop');
      }),
    } as unknown as JobOutboxWatcher,
    voice: {
      dispose: async () => {
        order.push('voice.dispose');
        if (failures.voice !== undefined) throw failures.voice;
      },
    } as unknown as VoiceBridgeBundle,
  };
}

/** Put a transport in the manager's active map, the way a started one is. */
function start(manager: RemoteTransportManager, transport: ActiveTransport): void {
  (manager as unknown as { active: Map<string, ActiveTransport> }).active.set(
    'telegram',
    transport,
  );
}

describe('lease handover durability', () => {
  it('re-queues the sending items of the channel it just took the lease for', async () => {
    const { directory, store } = await fixture();
    const telegram = await sending(store, 'telegram');
    const other = await sending(store, 'fake');
    const { acquireLease } = managerFor(store, directory);

    const lease = await acquireLease('telegram');
    try {
      const states = outboxStates(store);
      expect(states[telegram]).toBe('pending');
      // Another channel's item belongs to whoever holds that lease, which may
      // well be a window that is still sending it right now.
      expect(states[other]).toBe('sending');
    } finally {
      await lease.release();
    }
  });

  it('leaves the sending items alone when the lease acquire is refused', async () => {
    const { directory, store } = await fixture();
    const telegram = await sending(store, 'telegram');
    const holder = await RemoteTransportLease.acquire({
      directory: path.join(directory, 'remote-leases'),
      key: 'telegram',
      workspaceId: 'source-workspace',
      instanceId: 'other-window',
      onLost: () => undefined,
    });
    const { acquireLease } = managerFor(store, directory);

    try {
      await expect(acquireLease('telegram')).rejects.toThrow(/already owned/);
      expect(outboxStates(store)[telegram]).toBe('sending');
    } finally {
      await holder.release();
    }
  });

  it('releases the lease and clears the claim owner when the voice dispose rejects', async () => {
    const { directory, store } = await fixture();
    const order: string[] = [];
    const { instance, setClaimOwner } = managerFor(store, directory);
    const voiceFailure = new Error('voice bridge would not close');
    start(instance, transportFor(order, { voice: voiceFailure }));

    // One failed step is rethrown unchanged: the caller gets the very error the
    // step rejected with, not a copy of its message.
    const thrown = await instance.stopTransport('telegram').catch((error: unknown) => error);
    expect(thrown).toBe(voiceFailure);
    // The pinned order — subscriptions disposed before the controller stops, the
    // voice bridge closed before the lease is released — plus the two cleanups a
    // rejecting dispose used to skip.
    expect(order).toEqual(STOP_ORDER);
    expect(setClaimOwner).toHaveBeenLastCalledWith('telegram', undefined);
    expect(instance.has('telegram')).toBe(false);
  });

  it('names every failed step when more than one rejects', async () => {
    const { directory, store } = await fixture();
    const order: string[] = [];
    const { instance, setClaimOwner } = managerFor(store, directory);
    start(
      instance,
      transportFor(order, {
        controller: new Error('controller would not stop'),
        voice: new Error('voice bridge would not close'),
      }),
    );

    let reported = '';
    try {
      await instance.stopTransport('telegram');
    } catch (error) {
      reported = String(error);
    }
    // A nested finally surfaced only the last rejection: the controller's failure
    // was hidden behind the voice one.
    expect(reported).toContain('controller stop: controller would not stop');
    expect(reported).toContain('voice dispose: voice bridge would not close');
    // Both ran, and so did the two cleanups behind them.
    expect(order).toEqual(STOP_ORDER);
    expect(setClaimOwner).toHaveBeenLastCalledWith('telegram', undefined);
    expect(instance.has('telegram')).toBe(false);
  });
});
