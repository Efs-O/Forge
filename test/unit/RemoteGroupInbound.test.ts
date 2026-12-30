import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { MemorySecrets } from '../support/memorySecrets';
import { FakeRemoteChannel } from '../support/FakeRemoteChannel';
import { RemoteAuth } from '../../src/remote/RemoteAuth';
import { RemoteController } from '../../src/remote/RemoteController';
import { RemoteRequestStore } from '../../src/remote/RemoteRequestStore';
import { testRemoteControllerOptions } from '../support/remoteControllerOptions';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';
import type { RemoteInboundEvent } from '../../src/remote/types';

const tempDirs: string[] = [];
/** Every controller built here, so teardown can stop it before the folder goes. */
const controllers: RemoteController[] = [];

afterEach(async () => {
  for (const controller of controllers.splice(0)) await controller.stop();
  for (const directory of tempDirs.splice(0)) {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

const GROUP_ID = '-100200';

function groupMessage(
  senderId: string,
  text: string,
  providerMessageId: string,
): RemoteInboundEvent {
  return {
    channel: 'telegram',
    kind: 'text',
    providerMessageId,
    senderId,
    chatId: GROUP_ID,
    chatType: 'group',
    receivedAt: 1,
    text,
  };
}

async function harness(rateLimitPerMinute: number): Promise<FakeRemoteChannel> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-remote-group-'));
  tempDirs.push(directory);
  const store = new RemoteRequestStore(path.join(directory, 'state.json'));
  await store.load();
  const channel = new FakeRemoteChannel('telegram');
  const auth = new RemoteAuth(new MemorySecrets() as unknown as vscode.SecretStorage);
  const host = {
    send: vi.fn(),
    addApprovalSink: () => ({ dispose: () => undefined }),
    addQuestionSink: () => ({ dispose: () => undefined }),
    answerQuestion: () => false,
  } as unknown as ForgeHostFacade;
  const controller = new RemoteController(
    channel,
    store,
    auth,
    host,
    testRemoteControllerOptions({ workspaceId: 'workspace', rateLimitPerMinute }),
  );
  controllers.push(controller);
  await controller.start();
  return channel;
}

describe('RemoteController group inbound', () => {
  /**
   * A group event has no auth gate behind it, so before this the rate limiter
   * never saw one: a stranger flooding a bound group reached the contact
   * workflow on every message.
   */
  it('passes a group event through the rate limiter', async () => {
    const channel = await harness(2);
    const first = await channel.emit(groupMessage('20', 'hello', 'g1'));
    const second = await channel.emit(groupMessage('20', 'again', 'g2'));
    const third = await channel.emit(groupMessage('20', 'and again', 'g3'));
    // With no contact service the group branch answers "private chats only", so
    // the third event's reason names the limiter instead: it was refused there.
    expect(first).toMatchObject({ kind: 'rejected', reason: 'private chats only' });
    expect(second).toMatchObject({ kind: 'rejected', reason: 'private chats only' });
    expect(third).toMatchObject({
      kind: 'rejected',
      reason: 'remote rate limit exceeded',
    });
  });

  it('keeps every group event inside the limit', async () => {
    const channel = await harness(30);
    for (const index of [1, 2, 3]) {
      await expect(
        channel.emit(groupMessage('20', `hello ${String(index)}`, `g${String(index)}`)),
      ).resolves.toMatchObject({ kind: 'rejected', reason: 'private chats only' });
    }
  });
});
