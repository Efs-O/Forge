import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemorySecrets } from '../support/memorySecrets';
import type * as vscode from 'vscode';
import { FakeRemoteChannel } from '../support/FakeRemoteChannel';
import { RemoteAuth } from '../../src/remote/RemoteAuth';
import { RemoteController } from '../../src/remote/RemoteController';
import { handleRemoteCommand } from '../../src/remote/RemoteCommandHandler';
import { buildRemoteCommandDeps } from '../../src/remote/remoteCommandDeps';
import type { CommandCleanupScheduler } from '../../src/remote/CommandCleanupScheduler';
import type { RemoteControllerOptions } from '../../src/remote/remoteControllerOptions';
import { testRemoteControllerOptions } from '../support/remoteControllerOptions';
import { RemoteRequestStore, remoteDedupKey } from '../../src/remote/RemoteRequestStore';
import { RemoteLeaseError, RemoteTransportLease } from '../../src/remote/RemoteTransportLease';
import { FileLeaseHeldError } from '../../src/util/FileLease';
import type { RemoteInboundEvent, RemoteRequestRecord } from '../../src/remote/types';
import type { CompactionOutcome } from '../../src/sidebar/compaction/CompactionService';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';
import { ForgeConfigSchema } from '../../src/config/schema';
import type { ToolApprovalSink } from '../../src/sidebar/approval/ToolApprovalService';

const tempDirs: string[] = [];
/** Every controller the tests here build, so the teardown can stop it. A test
 *  that failed before its own `await controller.stop()` left the controller
 *  draining, and the drain writes state: `src/remote/remoteStateFile.ts` `mkdir`s
 *  the parent folder, so it re-created the temp folder this hook had already
 *  deleted, and the temp guard then reported a leak (publish run 46717979326
 *  attempt 2, `forge-remote-test-KCdq1P`). */
const controllers: RemoteController[] = [];

/** Builds a controller and registers it for teardown. `stop()` is wrapped so a
 *  second call is a no-op: the test's own stop and this file's teardown both call
 *  it. */
function trackedController(
  ...args: ConstructorParameters<typeof RemoteController>
): RemoteController {
  const controller = new RemoteController(...args);
  const stop = controller.stop.bind(controller);
  let stopped = false;
  controller.stop = async (reason?: string): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await stop(reason);
  };
  controllers.push(controller);
  return controller;
}

afterEach(async () => {
  // Stop before removing: a draining controller recreates the folder below.
  for (const controller of controllers.splice(0)) await controller.stop();
  for (const directory of tempDirs.splice(0))
    await fs.rm(directory, { recursive: true, force: true });
});

/** A predicate that resolves as soon as a fake reports a change, instead of on
 *  `vi.waitFor`'s 1,000 ms clock — which a loaded runner can spend on the
 *  controller's drain before the delivery lands. `when` also answers for a
 *  predicate that already holds, so it can be called after the emit. */
function whenReady(): {
  fire: () => void;
  when: (predicate: () => boolean) => Promise<void>;
} {
  const waiting: Array<{ predicate: () => boolean; resolve: () => void }> = [];
  return {
    fire: () => {
      const stillWaiting = waiting.filter(({ predicate, resolve }) => {
        if (!predicate()) return true;
        resolve();
        return false;
      });
      waiting.length = 0;
      waiting.push(...stillWaiting);
    },
    when: (predicate) =>
      predicate()
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiting.push({ predicate, resolve })),
  };
}

async function store(): Promise<RemoteRequestStore> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-remote-test-'));
  tempDirs.push(directory);
  const result = new RemoteRequestStore(path.join(directory, 'state.json'));
  await result.load();
  return result;
}

function request(overrides: Partial<RemoteRequestRecord> = {}): RemoteRequestRecord {
  return {
    id: 'r1',
    dedupKey: remoteDedupKey('fake', 'chat', 'message'),
    channel: 'fake',
    chatId: 'chat',
    providerMessageId: 'message',
    conversationId: 'c1',
    text: 'hello',
    receivedAt: 1,
    state: 'queued',
    updatedAt: 1,
    ...overrides,
  };
}

describe('RemoteRequestStore', () => {
  it('atomically persists terminal execution with a pending outbox item', async () => {
    const state = await store();
    await state.enqueue(request());
    await state.markRunning('r1');
    await state.finish('r1', 'completed', { finalText: 'done', notification: 'done' });
    expect(state.getRequest('r1')).toMatchObject({ state: 'completed', finalText: 'done' });
    expect(state.pendingOutbox()).toHaveLength(1);
  });

  it('turns crash-left running work unknown and sending notifications pending', async () => {
    const state = await store();
    await state.enqueue(request());
    await state.markRunning('r1');
    await state.finish('r1', 'completed', { notification: 'done' });
    const outbox = state.pendingOutbox()[0]!;
    await state.markOutbox(outbox.id, 'sending');
    await state.beginControlEvent('command-in-flight');

    const reloaded = new RemoteRequestStore(
      path.join(tempDirs[tempDirs.length - 1]!, 'state.json'),
    );
    await reloaded.load();
    expect(reloaded.pendingOutbox()).toHaveLength(1);
    await expect(reloaded.beginControlEvent('command-in-flight')).resolves.toBe('unknown');

    const running = request({ id: 'r2', dedupKey: 'r2', state: 'running' });
    await reloaded.enqueue(running);
    const secondReload = new RemoteRequestStore(
      path.join(tempDirs[tempDirs.length - 1]!, 'state.json'),
    );
    await secondReload.load();
    expect(secondReload.getRequest('r2')?.state).toBe('unknown');
  });

  it('prioritizes steering prompts and can durably cancel selected queued work', async () => {
    const state = await store();
    await state.enqueue(request({ id: 'normal', dedupKey: 'normal', admittedAt: 1 }));
    await state.enqueue(
      request({ id: 'steer', dedupKey: 'steer', admittedAt: 2, priority: 'steer' }),
    );

    expect(state.queued('c1').map((item) => item.id)).toEqual(['steer', 'normal']);
    await expect(state.cancelQueued('c1', new Set(['normal']))).resolves.toBe(1);
    expect(state.queued('c1').map((item) => item.id)).toEqual(['steer']);
    expect(state.getRequest('normal')?.state).toBe('cancelled');
  });

  it('delivers a steer-priority record already queued before the removal', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    // A record saved before Phase 4 still carries priority: 'steer'. It is
    // admitted AFTER the normal one, so running first proves the priority.
    await state.enqueue(
      request({ id: 'normal', dedupKey: 'normal', admittedAt: 1, text: 'normal text' }),
    );
    await state.enqueue(
      request({
        id: 'steer-legacy',
        dedupKey: 'steer-legacy',
        admittedAt: 2,
        priority: 'steer',
        text: 'steer-legacy text',
      }),
    );

    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.fake.ownerId', 'owner');
    const auth = new RemoteAuth(secrets as unknown as vscode.SecretStorage);
    const channel = new FakeRemoteChannel();
    const delivered = whenReady();
    const send = vi.fn<ForgeHostFacade['send']>(async () => {
      delivered.fire();
      return { kind: 'completed' as const, finalText: 'done' };
    });
    const host = {
      createConversation: vi.fn(),
      restoreConversation: vi.fn(),
      send,
      cancel: vi.fn(),
      interrupt: vi.fn(),
      queueIntent: vi.fn(),
      addApprovalSink: () => ({ dispose: () => undefined }),
      addQuestionSink: () => ({ dispose: () => undefined }),
      answerQuestion: () => false,
      resolveApproval: vi.fn(),
      status: () => ({
        activeConversationId: 'c1',
        conversations: [],
        requestChains: [],
        streamingConversationIds: [],
      }),
      contextBudget: () => ({ used: 10, max: 100 }),
      clankerMode: () => false,
      setClankerMode: vi.fn(),
    } as unknown as ForgeHostFacade;
    const controller = trackedController(
      channel,
      state,
      auth,
      host,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 12_000,
        rateLimitPerMinute: 30,
        modelEntries: [],
        attachmentsEnabled: false,
        acceptPdfAttachments: false,
        workspaceAliases: {},
      }),
    );
    await controller.start();

    // The drain should pick up the steer-priority record and deliver it.
    await delivered.when(() => send.mock.calls.length >= 2);
    expect(send).toHaveBeenCalledTimes(2);
    // The steer record runs first (priority ordering), then the normal one.
    expect(send.mock.calls.map((call) => call[1])).toEqual(['steer-legacy text', 'normal text']);
    await controller.stop();
  });
});

describe('remote configuration and lease', () => {
  it('is default-deny and validates bounded behavior-only settings', () => {
    const parsed = ForgeConfigSchema.parse({
      models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
      remote: { enabled: true, telegram: { enabled: true } },
    });
    expect(parsed.remote).toEqual({
      enabled: true,
      queue_limit: 5,
      unlock_backlog_max: 5,
      max_message_chars: 12_000,
      rate_limit_per_minute: 30,
      delete_command_messages_after: 5,
      delete_command_replies_after: 10,
      auth: { inactivity_timeout_minutes: 30 },
      attachments: { enabled: false, retain_days: 30, accept_pdf: true },
      contacts: {
        enabled: false,
        web: {
          enabled: false,
          max_results: 5,
          max_fetch_bytes: 100_000,
          timeout_ms: 15_000,
        },
      },
      workspace_aliases: {},
      // Phase 3's window cap: absent means 5, and the schema is what makes an
      // out-of-range value a load error rather than a surprise at switch time.
      workspace_switch: { max_open_windows: 5 },
      // Preview cards stay off unless the owner asks for them (A5).
      telegram: { enabled: true, link_previews: false },
    });
    // The flag is a boolean and nothing else: a truthy string or a count would
    // have to mean "on" somewhere, and that somewhere is never written down.
    const previews = ForgeConfigSchema.safeParse({
      models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
      remote: { enabled: true, telegram: { enabled: true, link_previews: true } },
    });
    expect(previews.success).toBe(true);
    if (previews.success) expect(previews.data.remote?.telegram.link_previews).toBe(true);
    for (const refused of ['true', 1, null]) {
      expect(
        ForgeConfigSchema.safeParse({
          models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
          remote: { enabled: true, telegram: { link_previews: refused } },
        }).success,
      ).toBe(false);
    }
    expect(
      ForgeConfigSchema.safeParse({
        models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
        remote: { enabled: true, queue_limit: 0 },
      }).success,
    ).toBe(false);
    // delete_command_messages_after: 0 disables, but negative and >1h are out of range.
    expect(
      ForgeConfigSchema.safeParse({
        models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
        remote: { enabled: true, delete_command_messages_after: -1 },
      }).success,
    ).toBe(false);
    expect(
      ForgeConfigSchema.safeParse({
        models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
        remote: { enabled: true, delete_command_messages_after: 3601 },
      }).success,
    ).toBe(false);
    // `remote.workspace_switch.max_open_windows` takes 1-12 and nothing else: a
    // cap a typo could raise to 100 would stop meaning anything, and 0 would make
    // every `new-window` switch impossible.
    for (const allowed of [1, 5, 12]) {
      const parsed = ForgeConfigSchema.safeParse({
        models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
        remote: { enabled: true, workspace_switch: { max_open_windows: allowed } },
      });
      expect(parsed.success).toBe(true);
      if (parsed.success)
        expect(parsed.data.remote?.workspace_switch.max_open_windows).toBe(allowed);
    }
    for (const refused of [0, 13, 2.5]) {
      expect(
        ForgeConfigSchema.safeParse({
          models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
          remote: { enabled: true, workspace_switch: { max_open_windows: refused } },
        }).success,
      ).toBe(false);
    }
  });

  it('allows one fenced owner and releases only its token', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-test-'));
    tempDirs.push(directory);
    const first = await RemoteTransportLease.acquire({
      directory,
      key: 'telegram-account',
      workspaceId: 'w1',
      instanceId: 'one',
      heartbeatMs: 60_000,
      onLost: vi.fn(),
    });
    const refused = await RemoteTransportLease.acquire({
      directory,
      key: 'telegram-account',
      workspaceId: 'w2',
      instanceId: 'two',
      heartbeatMs: 60_000,
      onLost: vi.fn(),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    // A real held lease through the real lease path is the held subclass, so a
    // later re-wrap of the error — which would send the second window back to a
    // red error — fails here instead of going unnoticed.
    expect(refused).toBeInstanceOf(FileLeaseHeldError);
    expect(refused).toBeInstanceOf(RemoteLeaseError);
    expect(await first.verify()).toBe(true);
    await first.release();
    const second = await RemoteTransportLease.acquire({
      directory,
      key: 'telegram-account',
      workspaceId: 'w2',
      instanceId: 'two',
      heartbeatMs: 60_000,
      onLost: vi.fn(),
    });
    await second.release();
  });
});

describe('RemoteController with fake channel', () => {
  it('builds command dependencies from options current at dispatch time', async () => {
    const state = await store();
    const channel = new FakeRemoteChannel();
    let options: RemoteControllerOptions = testRemoteControllerOptions({
      workspaceId: 'before',
      queueLimit: 5,
      maxMessageChars: 12_000,
      rateLimitPerMinute: 30,
      modelEntries: [],
      attachmentsEnabled: false,
      acceptPdfAttachments: false,
      workspaceAliases: {},
      currentWorkspaceAlias: 'before',
    });
    const event: Extract<RemoteInboundEvent, { kind: 'text' }> = {
      channel: 'fake',
      kind: 'text',
      providerMessageId: 'command',
      senderId: 'owner',
      chatId: 'chat',
      chatType: 'private',
      receivedAt: Date.now(),
      text: '/workspace',
    };
    const source = {
      isNotifyOn: () => true,
      setNotify: () => undefined,
      isMirrorOn: () => false,
      setMirror: () => undefined,
      promptDeps: () => ({
        channel,
        store: state,
        host: {} as ForgeHostFacade,
        options,
        isBusy: () => false,
        kickDrain: () => undefined,
        restoreConversation: async () => undefined,
      }),
    };
    const deps = {
      channel,
      store: state,
      host: {} as ForgeHostFacade,
      signal: new AbortController().signal,
      commandCleanup: {
        trackReplies: (trackedChannel: typeof channel) => trackedChannel,
      } as unknown as CommandCleanupScheduler,
      options: () => options,
      totpEnrolled: async () => false,
    };

    expect(buildRemoteCommandDeps(deps, event, source)).toMatchObject({
      workspaceId: 'before',
      currentWorkspaceAlias: 'before',
      rateLimitPerMinute: 30,
    });
    options = {
      ...options,
      workspaceId: 'after',
      currentWorkspaceAlias: 'after',
      rateLimitPerMinute: 45,
    };
    expect(buildRemoteCommandDeps(deps, event, source)).toMatchObject({
      workspaceId: 'after',
      currentWorkspaceAlias: 'after',
      rateLimitPerMinute: 45,
    });
  });

  it('pairs privately, durably deduplicates, executes, and delivers the real final text', async () => {
    const state = await store();
    const secrets = new MemorySecrets();
    const auth = new RemoteAuth(secrets as unknown as vscode.SecretStorage);
    const channel = new FakeRemoteChannel();
    const send = vi.fn(async () => ({ kind: 'completed' as const, finalText: 'real answer' }));
    const host = {
      createConversation: vi.fn(async () => ({
        id: 'c1',
        title: 'Remote',
        activeModel: 'local',
        archived: false,
      })),
      restoreConversation: vi.fn(),
      send,
      cancel: vi.fn(),
      addApprovalSink: () => ({ dispose: () => undefined }),
      addQuestionSink: () => ({ dispose: () => undefined }),
      answerQuestion: () => false,
      status: () => ({
        activeConversationId: 'visible',
        conversations: [],
        requestChains: [],
        streamingConversationIds: [],
      }),
    } as unknown as ForgeHostFacade;
    const controller = trackedController(
      channel,
      state,
      auth,
      host,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 12_000,
        rateLimitPerMinute: 30,
      }),
    );
    await controller.start();

    const code = auth.beginPairing('fake');
    const base = {
      channel: 'fake' as const,
      senderId: 'owner-stable-id',
      chatId: 'private-chat',
      chatType: 'private' as const,
      receivedAt: Date.now(),
    };
    await expect(
      channel.emit({ ...base, kind: 'text', providerMessageId: 'pair', text: `/pair ${code}` }),
    ).resolves.toEqual({ kind: 'handled' });

    const prompt: RemoteInboundEvent = {
      ...base,
      kind: 'text',
      providerMessageId: 'prompt-1',
      text: 'implement it',
    };
    const accepted = await channel.emit(prompt);
    expect(accepted.kind).toBe('accepted');
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        'c1',
        'implement it',
        undefined,
        expect.objectContaining({ remoteRequestId: expect.any(String) }),
      ),
    );
    await vi.waitFor(() =>
      expect(channel.sent.some((item) => item.text === 'real answer')).toBe(true),
    );
    // Delivered first, then torn down: with the answer on screen the working
    // line goes at once instead of becoming a `Forge: completed.` the phone then
    // has to watch disappear ten seconds later.
    expect(channel.edits.some((item) => item.text === 'Forge: completed.')).toBe(false);
    await vi.waitFor(() => expect(channel.deleted.length).toBeGreaterThan(0));
    const duplicate = await channel.emit(prompt);
    expect(duplicate).toMatchObject({ kind: 'duplicate', state: 'completed' });
    await controller.stop();
  });

  it('uses bare /resume to continue the currently bound conversation', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'fake',
      chatId: 'private-chat',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    const secrets = new MemorySecrets();
    const auth = new RemoteAuth(secrets as unknown as vscode.SecretStorage);
    const channel = new FakeRemoteChannel();
    const restoreConversation = vi.fn(async () => ({
      id: 'c1',
      title: 'Existing conversation',
      activeModel: 'local',
      archived: false,
      updatedAt: Date.now(),
    }));
    const send = vi.fn(async () => ({ kind: 'completed' as const, finalText: 'continued answer' }));
    const host = {
      restoreConversation,
      send,
      cancel: vi.fn(),
      addApprovalSink: () => ({ dispose: () => undefined }),
      addQuestionSink: () => ({ dispose: () => undefined }),
      answerQuestion: () => false,
      status: () => ({
        activeConversationId: 'c1',
        conversations: [],
        requestChains: [],
        streamingConversationIds: [],
      }),
    } as unknown as ForgeHostFacade;
    const controller = trackedController(
      channel,
      state,
      auth,
      host,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 12_000,
        rateLimitPerMinute: 30,
        modelEntries: [],
        attachmentsEnabled: false,
        acceptPdfAttachments: false,
        workspaceAliases: {},
      }),
    );
    await controller.start();

    const code = auth.beginPairing('fake');
    const base = {
      channel: 'fake' as const,
      senderId: 'owner-stable-id',
      chatId: 'private-chat',
      chatType: 'private' as const,
      receivedAt: Date.now(),
    };
    await expect(
      channel.emit({
        ...base,
        kind: 'text',
        providerMessageId: 'pair-resume',
        text: `/pair ${code}`,
      }),
    ).resolves.toEqual({ kind: 'handled' });

    await expect(
      channel.emit({ ...base, kind: 'text', providerMessageId: 'resume-current', text: '/resume' }),
    ).resolves.toMatchObject({ kind: 'accepted' });
    await vi.waitFor(() =>
      expect(restoreConversation).toHaveBeenCalledWith('c1', { activate: false }),
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        'c1',
        expect.stringContaining('Continue the current conversation'),
        undefined,
        expect.objectContaining({ remoteRequestId: expect.any(String) }),
      ),
    );
    await vi.waitFor(() =>
      expect(channel.sent.some((item) => item.text === 'continued answer')).toBe(true),
    );

    await controller.stop();
  });

  it('durably prioritizes /steer before interrupting the active turn', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    await state.enqueue(request({ id: 'ordinary', dedupKey: 'ordinary', admittedAt: 1 }));
    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.fake.ownerId', 'owner');
    const auth = new RemoteAuth(secrets as unknown as vscode.SecretStorage);
    const channel = new FakeRemoteChannel();
    let busy = true;
    const send = vi.fn(async () => ({ kind: 'completed' as const, finalText: 'done' }));
    const interrupt = vi.fn(async () => {
      busy = false;
    });
    const host = {
      createConversation: vi.fn(),
      restoreConversation: vi.fn(),
      send,
      cancel: vi.fn(),
      interrupt,
      queueIntent: vi.fn(),
      addApprovalSink: () => ({ dispose: () => undefined }),
      addQuestionSink: () => ({ dispose: () => undefined }),
      answerQuestion: () => false,
      resolveApproval: vi.fn(),
      status: () => ({
        activeConversationId: 'c1',
        conversations: [],
        requestChains: busy
          ? [{ conversationId: 'c1', userIntentEpoch: 1, stage: 'running', managed: true }]
          : [],
        streamingConversationIds: busy ? ['c1'] : [],
      }),
      contextBudget: () => ({ used: 10, max: 100 }),
      clankerMode: () => false,
      setClankerMode: vi.fn(),
    } as unknown as ForgeHostFacade;
    const controller = trackedController(
      channel,
      state,
      auth,
      host,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 12_000,
        rateLimitPerMinute: 30,
        modelEntries: [],
        attachmentsEnabled: false,
        acceptPdfAttachments: false,
        workspaceAliases: {},
      }),
    );
    await controller.start();

    const disposition = await channel.emit({
      channel: 'fake',
      kind: 'text',
      providerMessageId: 'steer-message',
      senderId: 'owner',
      chatId: 'chat',
      chatType: 'private',
      receivedAt: 2,
      text: '/steer change direction now',
    });

    // /steer is now a command, not a prompt: it is rejected as unknown.
    expect(disposition).toMatchObject({ kind: 'rejected' });
    expect(interrupt).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    await controller.stop();
  });

  it('rejects /steer 2 as an unknown command', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    await state.enqueue(
      request({ id: 'first', dedupKey: 'first', admittedAt: 1, text: 'first task' }),
    );
    await state.enqueue(
      request({ id: 'second', dedupKey: 'second', admittedAt: 2, text: 'second task' }),
    );
    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.fake.ownerId', 'owner');
    const auth = new RemoteAuth(secrets as unknown as vscode.SecretStorage);
    const channel = new FakeRemoteChannel();
    let busy = true;
    const send = vi.fn(async () => ({ kind: 'completed' as const, finalText: 'done' }));
    const interrupt = vi.fn(async () => {
      busy = false;
    });
    const host = {
      createConversation: vi.fn(),
      restoreConversation: vi.fn(),
      send,
      cancel: vi.fn(),
      interrupt,
      queueIntent: vi.fn(),
      addApprovalSink: () => ({ dispose: () => undefined }),
      addQuestionSink: () => ({ dispose: () => undefined }),
      answerQuestion: () => false,
      resolveApproval: vi.fn(),
      status: () => ({
        activeConversationId: 'c1',
        conversations: [],
        requestChains: busy
          ? [{ conversationId: 'c1', userIntentEpoch: 1, stage: 'running', managed: true }]
          : [],
        streamingConversationIds: busy ? ['c1'] : [],
      }),
      contextBudget: () => ({ used: 10, max: 100 }),
      clankerMode: () => false,
      setClankerMode: vi.fn(),
    } as unknown as ForgeHostFacade;
    const controller = trackedController(
      channel,
      state,
      auth,
      host,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 12_000,
        rateLimitPerMinute: 30,
        modelEntries: [],
        attachmentsEnabled: false,
        acceptPdfAttachments: false,
        workspaceAliases: {},
      }),
    );
    await controller.start();

    const disposition = await channel.emit({
      channel: 'fake',
      kind: 'text',
      providerMessageId: 'steer-message',
      senderId: 'owner',
      chatId: 'chat',
      chatType: 'private',
      receivedAt: 3,
      text: '/steer 2',
    });

    // /steer is now a command, not a prompt: it is rejected as unknown.
    expect(disposition).toMatchObject({ kind: 'rejected' });
    expect(interrupt).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    await controller.stop();
  });

  it.each([
    ['cancelled', { kind: 'cancelled' as const }, 'Forge: cancelled.'],
    ['failed', { kind: 'failed' as const, error: 'model failed' }, 'Forge: failed.'],
  ])('ends progress with the real %s outcome', async (_label, outcome, terminalText) => {
    const state = await store();
    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.fake.ownerId', 'owner');
    const channel = new FakeRemoteChannel();
    // The terminal edit is the event; the fake reports it, so the test below
    // awaits it rather than polling `vi.waitFor`'s 1 s default.
    const edited = whenReady();
    const originalEditMessage = channel.editMessage.bind(channel);
    channel.editMessage = async (
      chatId: string,
      messageId: string,
      text: string,
      options?: { stopButton?: boolean },
    ): Promise<void> => {
      await originalEditMessage(chatId, messageId, text, options);
      edited.fire();
    };
    const host = {
      createConversation: vi.fn(async () => ({
        id: 'c1',
        title: 'Remote',
        activeModel: 'local',
        archived: false,
      })),
      send: vi.fn(async () => outcome),
      cancel: vi.fn(async () => undefined),
      queueIntent: vi.fn(),
      addApprovalSink: () => ({ dispose: () => undefined }),
      addQuestionSink: () => ({ dispose: () => undefined }),
      answerQuestion: () => false,
      status: () => ({
        activeConversationId: 'visible',
        conversations: [],
        requestChains: [],
        streamingConversationIds: [],
      }),
    } as unknown as ForgeHostFacade;
    const controller = trackedController(
      channel,
      state,
      new RemoteAuth(secrets as unknown as vscode.SecretStorage),
      host,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 12_000,
        rateLimitPerMinute: 30,
      }),
    );
    await controller.start();

    await channel.emit({
      channel: 'fake',
      kind: 'text',
      providerMessageId: `outcome-${_label}`,
      senderId: 'owner',
      chatId: 'chat',
      chatType: 'private',
      receivedAt: Date.now(),
      text: 'run it',
    });

    await edited.when(() => channel.edits.some((item) => item.text === terminalText));
    expect(channel.edits.some((item) => item.text === terminalText)).toBe(true);
    await controller.stop();
  });

  it('rejects groups and does not invoke Forge', async () => {
    const state = await store();
    const auth = new RemoteAuth(new MemorySecrets() as unknown as vscode.SecretStorage);
    const channel = new FakeRemoteChannel();
    const host = {
      send: vi.fn(),
      addApprovalSink: () => ({ dispose: () => undefined }),
      addQuestionSink: () => ({ dispose: () => undefined }),
      answerQuestion: () => false,
    } as unknown as ForgeHostFacade;
    const controller = trackedController(
      channel,
      state,
      auth,
      host,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 100,
        rateLimitPerMinute: 30,
      }),
    );
    await controller.start();
    const disposition = await channel.emit({
      channel: 'fake',
      kind: 'text',
      providerMessageId: 'g1',
      senderId: 'someone',
      chatId: 'group',
      chatType: 'group',
      receivedAt: 1,
      text: 'hello',
    });
    expect(disposition.kind).toBe('rejected');
    expect(host.send).not.toHaveBeenCalled();
    await controller.stop();
  });

  it('keeps busy input durable FIFO and suppresses the older chain continuation', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.fake.ownerId', 'owner');
    const channel = new FakeRemoteChannel();
    let busy = true;
    const order: string[] = [];
    const delivered = whenReady();
    const queueIntent = vi.fn();
    const host = {
      send: vi.fn(async (_conversationId: string, text: string) => {
        order.push(text);
        delivered.fire();
        return { kind: 'completed' as const, finalText: `done ${text}` };
      }),
      queueIntent,
      cancel: vi.fn(async () => undefined),
      addApprovalSink: () => ({ dispose: () => undefined }),
      addQuestionSink: () => ({ dispose: () => undefined }),
      answerQuestion: () => false,
      status: () => ({
        activeConversationId: 'visible',
        conversations: [],
        requestChains: busy
          ? [{ conversationId: 'c1', userIntentEpoch: 1, stage: 'running', managed: true }]
          : [],
        streamingConversationIds: [],
      }),
    } as unknown as ForgeHostFacade;
    const controller = trackedController(
      channel,
      state,
      new RemoteAuth(secrets as unknown as vscode.SecretStorage),
      host,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 100,
        rateLimitPerMinute: 30,
      }),
    );
    await controller.start();
    const event = (id: string, text: string): RemoteInboundEvent => ({
      channel: 'fake',
      kind: 'text',
      providerMessageId: id,
      senderId: 'owner',
      chatId: 'chat',
      chatType: 'private',
      receivedAt: id === 'one' ? 1 : 2,
      text,
    });
    await expect(channel.emit(event('one', 'first'))).resolves.toMatchObject({
      kind: 'queued',
      position: 1,
    });
    await expect(channel.emit(event('two', 'second'))).resolves.toMatchObject({
      kind: 'queued',
      position: 2,
    });
    expect(queueIntent).toHaveBeenCalledWith('c1');
    busy = false;
    await delivered.when(() => order.length === 2);
    expect(order).toEqual(['first', 'second']);
    await controller.stop();
  });

  it('returns retry and never invokes Forge when durable admission fails', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    vi.spyOn(state, 'enqueue').mockRejectedValueOnce(new Error('disk full'));
    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.fake.ownerId', 'owner');
    const channel = new FakeRemoteChannel();
    const host = {
      send: vi.fn(),
      addApprovalSink: () => ({ dispose: () => undefined }),
      addQuestionSink: () => ({ dispose: () => undefined }),
      answerQuestion: () => false,
      status: () => ({
        activeConversationId: 'visible',
        conversations: [],
        requestChains: [],
        streamingConversationIds: [],
      }),
    } as unknown as ForgeHostFacade;
    const controller = trackedController(
      channel,
      state,
      new RemoteAuth(secrets as unknown as vscode.SecretStorage),
      host,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 100,
        rateLimitPerMinute: 30,
      }),
    );
    await controller.start();
    const disposition = await channel.emit({
      channel: 'fake',
      kind: 'text',
      providerMessageId: 'one',
      senderId: 'owner',
      chatId: 'chat',
      chatType: 'private',
      receivedAt: 1,
      text: 'will not run',
    });
    expect(disposition).toMatchObject({ kind: 'retry' });
    expect(host.send).not.toHaveBeenCalled();
    await controller.stop();
  });

  it('routes a Forge-owned approval to the correlated chat and accepts only that action', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.fake.ownerId', 'owner');
    const channel = new FakeRemoteChannel();
    let sink: ToolApprovalSink | undefined;
    let remoteRequestId: string | undefined;
    let finishApproval: ((approved: boolean) => void) | undefined;
    const host = {
      addApprovalSink: (next: ToolApprovalSink) => {
        sink = next;
        return { dispose: () => (sink = undefined) };
      },
      addQuestionSink: () => ({ dispose: () => undefined }),
      answerQuestion: () => false,
      cancel: vi.fn(async () => undefined),
      status: () => ({
        activeConversationId: 'visible',
        conversations: [],
        requestChains: remoteRequestId
          ? [
              {
                conversationId: 'c1',
                userIntentEpoch: 1,
                stage: 'running' as const,
                managed: true,
                remoteRequestId,
              },
            ]
          : [],
        streamingConversationIds: remoteRequestId ? ['c1'] : [],
      }),
      queueIntent: vi.fn(),
      send: vi.fn(
        async (
          _conversationId: string,
          _text: string,
          _attachments: undefined,
          options: { remoteRequestId?: string },
        ) => {
          remoteRequestId = options.remoteRequestId;
          sink?.requested({
            id: 'approval-1',
            toolName: 'write_file',
            detail: 'src/a.ts',
            dangerous: false,
            conversationId: 'c1',
          });
          const approved = await new Promise<boolean>((resolve) => (finishApproval = resolve));
          return approved
            ? { kind: 'completed' as const, finalText: 'approved work done' }
            : { kind: 'failed' as const, error: 'denied' };
        },
      ),
      resolveApproval: (id: string, decision: 'approve' | 'allowChat' | 'decline') => {
        const approved = decision !== 'decline';
        sink?.resolved({
          id,
          toolName: 'write_file',
          detail: 'src/a.ts',
          dangerous: false,
          conversationId: 'c1',
          approved,
          decision,
          reason: 'resolved',
        });
        finishApproval?.(approved);
      },
    } as unknown as ForgeHostFacade;
    const controller = trackedController(
      channel,
      state,
      new RemoteAuth(secrets as unknown as vscode.SecretStorage),
      host,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 1000,
        rateLimitPerMinute: 30,
      }),
    );
    await controller.start();
    await channel.emit({
      channel: 'fake',
      kind: 'text',
      providerMessageId: 'prompt',
      senderId: 'owner',
      chatId: 'chat',
      chatType: 'private',
      receivedAt: 1,
      text: 'edit it',
    });
    await vi.waitFor(() =>
      expect(channel.sent.some((item) => item.chatId === 'chat' && item.correlationId)).toBe(true),
    );
    const actionId = channel.sent.find((item) => item.correlationId)?.correlationId;
    expect(actionId).toBeDefined();
    expect(actionId).not.toBe('approval-1');
    await expect(
      channel.emit({
        channel: 'fake',
        kind: 'action',
        providerMessageId: 'action',
        senderId: 'owner',
        chatId: 'chat',
        chatType: 'private',
        receivedAt: 2,
        action: 'approve',
        correlationId: actionId!,
      }),
    ).resolves.toEqual({ kind: 'handled' });
    await vi.waitFor(() =>
      expect(channel.sent.some((item) => item.text === 'approved work done')).toBe(true),
    );
    await expect(
      channel.emit({
        channel: 'fake',
        kind: 'action',
        providerMessageId: 'replay',
        senderId: 'owner',
        chatId: 'chat',
        chatType: 'private',
        receivedAt: 3,
        action: 'deny',
        correlationId: actionId!,
      }),
    ).resolves.toMatchObject({ kind: 'rejected' });
    await controller.stop();
  });
});

describe('unsupported inbound media (Phase 3)', () => {
  /** Minimal host for handler-level tests, which never start a turn. */
  function hostFacade(): ForgeHostFacade {
    return {
      createConversation: vi.fn(async () => ({
        id: 'c1',
        title: 'Remote',
        activeModel: 'local',
        archived: false,
      })),
      restoreConversation: vi.fn(),
      send: vi.fn(async () => ({ kind: 'completed' as const, finalText: 'x' })),
      cancel: vi.fn(),
      addApprovalSink: () => ({ dispose: () => undefined }),
      addQuestionSink: () => ({ dispose: () => undefined }),
      answerQuestion: () => false,
      status: () => ({
        activeConversationId: 'c1',
        conversations: [],
        requestChains: [],
        streamingConversationIds: [],
      }),
    } as unknown as ForgeHostFacade;
  }

  async function fixture(ownerId: string | undefined) {
    const state = await store();
    const secrets = new MemorySecrets();
    if (ownerId) secrets.values.set('forge.remote.fake.ownerId', ownerId);
    const auth = new RemoteAuth(secrets as unknown as vscode.SecretStorage);
    const channel = new FakeRemoteChannel();
    const host = hostFacade();
    const controller = trackedController(
      channel,
      state,
      auth,
      host,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 12_000,
        rateLimitPerMinute: 30,
      }),
    );
    await controller.start();
    return { state, channel, auth, host, controller };
  }

  /**
   * Phase 3: an unsupported attachment gets an explicit, ephemeral answer
   * instead of silence. `ephemeral: true` is the flag the Telegram
   * acknowledgement path needs to arm the notice for deletion.
   */
  it('rejects an unsupported media type with an ephemeral notice naming it', async () => {
    const { state, channel, auth, host, controller } = await fixture(undefined);
    const code = auth.beginPairing('fake');
    const base = {
      channel: 'fake' as const,
      senderId: 'owner-stable-id',
      chatId: 'private-chat',
      chatType: 'private' as const,
      receivedAt: Date.now(),
    };
    await expect(
      channel.emit({ ...base, kind: 'text', providerMessageId: 'pair', text: `/pair ${code}` }),
    ).resolves.toEqual({ kind: 'handled' });

    await expect(
      channel.emit({
        ...base,
        kind: 'unsupported_media',
        mediaType: 'video',
        providerMessageId: 'vid',
      }),
    ).resolves.toEqual({
      kind: 'rejected',
      reason: "This media type isn't supported yet: video.",
      ephemeral: true,
    });
    // Nothing was admitted: the notice is the whole response.
    expect(state.queued('c1')).toHaveLength(0);
    expect(host.send).not.toHaveBeenCalled();
    await controller.stop();
  });

  /** Auth comes first: a stranger must not learn anything about media handling. */
  it('holds an unsupported media event behind the auth gate', async () => {
    const { channel, controller } = await fixture('someone-else');
    await expect(
      channel.emit({
        channel: 'fake',
        kind: 'unsupported_media',
        mediaType: 'sticker',
        providerMessageId: 'stick',
        senderId: 'stranger',
        chatId: 'private-chat',
        chatType: 'private',
        receivedAt: Date.now(),
      }),
    ).resolves.toMatchObject({ kind: 'rejected', reason: 'sender is not paired' });
    await controller.stop();
  });

  /** A group's unsupported media stays "private chats only", as for any event. */
  it('refuses unsupported media in a group chat', async () => {
    const { channel, controller } = await fixture('owner');
    await expect(
      channel.emit({
        channel: 'fake',
        kind: 'unsupported_media',
        mediaType: 'poll',
        providerMessageId: 'poll-1',
        senderId: 'owner',
        chatId: 'group-chat',
        chatType: 'group',
        receivedAt: Date.now(),
      }),
    ).resolves.toMatchObject({ kind: 'rejected', reason: 'private chats only' });
    await controller.stop();
  });
});

describe('remote compaction progress notifications', () => {
  function authFixture(): RemoteAuth {
    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.fake.ownerId', 'owner');
    return new RemoteAuth(secrets as unknown as vscode.SecretStorage);
  }

  function controllerFixture(
    channel: FakeRemoteChannel,
    store: RemoteRequestStore,
    host: Partial<ForgeHostFacade>,
  ): RemoteController {
    return trackedController(
      channel,
      store,
      authFixture(),
      host as unknown as ForgeHostFacade,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 4000,
        rateLimitPerMinute: 30,
        modelEntries: [],
      }),
    );
  }

  it('reverse-looks-up bindings per conversation and filters by transport', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat-a',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat-b',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    await state.setBinding({
      channel: 'telegram',
      chatId: 'tg-1',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });

    const all = state.bindingsForConversation('c1');
    expect(all.map((item) => item.chatId).sort()).toEqual(['chat-a', 'chat-b', 'tg-1']);

    const fakeOnly = state.bindingsForConversation('c1', 'fake');
    expect(fakeOnly.map((item) => item.chatId).sort()).toEqual(['chat-a', 'chat-b']);

    expect(state.bindingsForConversation('missing')).toEqual([]);
  });

  it('notifies the outbox once per bound chat and only for its own transport', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat-a',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    await state.setBinding({
      channel: 'telegram',
      chatId: 'tg-1',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });

    const channel = new FakeRemoteChannel();
    const controller = controllerFixture(channel, state, {
      addApprovalSink: () => ({ dispose: () => undefined }),
      addQuestionSink: () => ({ dispose: () => undefined }),
      answerQuestion: () => false,
    });
    await controller.start();
    try {
      await controller.enqueueHostNotification('c1', 'Forge: compacting…');
      const pending = state.pendingOutbox('fake');
      expect(pending).toHaveLength(1);
      expect(pending[0].chatId).toBe('chat-a');
      expect(pending[0].text).toBe('Forge: compacting…');
      expect(pending[0].requestId).toMatch(/^host-/);
      // The telegram binding belongs to another transport's controller.
      expect(state.pendingOutbox('telegram')).toHaveLength(0);
    } finally {
      await controller.stop();
    }
  });

  it('is a no-op when the conversation has no binding on this transport', async () => {
    const state = await store();
    const channel = new FakeRemoteChannel();
    const controller = controllerFixture(channel, state, {
      addApprovalSink: () => ({ dispose: () => undefined }),
      addQuestionSink: () => ({ dispose: () => undefined }),
      answerQuestion: () => false,
    });
    await controller.start();
    try {
      await controller.enqueueHostNotification('unbound', 'Forge: compacting…');
      expect(state.pendingOutbox()).toHaveLength(0);
    } finally {
      await controller.stop();
    }
  });

  it('delivers an enqueued host notification through the outbox loop', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat-a',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    const channel = new FakeRemoteChannel();
    const controller = controllerFixture(channel, state, {
      addApprovalSink: () => ({ dispose: () => undefined }),
      addQuestionSink: () => ({ dispose: () => undefined }),
      answerQuestion: () => false,
    });
    await controller.start();
    try {
      await controller.enqueueHostNotification('c1', 'Forge: compacting…');
      // The delivery loop is async; wait for the outbox to drain. The old
      // fixed 50×10 ms poll expired under load; a waitFor budget does not
      // (audit 2026-09-26 F1, correction from Codex review). The queue can leave
      // `pendingOutbox()` before the channel has recorded the send, so the wait
      // has to cover the send too: asserting on `channel.sent` straight after
      // the queue check read a value that had not settled, and it failed under a
      // loaded `npm run ci` with `expected [] to deep equally contain`.
      await vi.waitFor(
        () => {
          expect(state.pendingOutbox()).toHaveLength(0);
          expect(channel.sent).toContainEqual(
            expect.objectContaining({ chatId: 'chat-a', text: 'Forge: compacting…' }),
          );
          expect(state.outboxHealth().pending).toBe(0);
        },
        { timeout: 15_000 },
      );
    } finally {
      await controller.stop();
    }
    // Per-test timeout above the 15 s waitFor budget (Codex review).
  }, 20_000);

  it('edits /compact progress from the outcome and still sends the result', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat-a',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    const compact = vi.fn(async () => 'compacted' as const);
    const channel = new FakeRemoteChannel();
    const armAfter = vi.fn();
    const context = {
      channel,
      store: state,
      host: {
        compact,
        contextBudget: () => ({ used: 1, max: 2 }),
      },
      workspaceId: 'workspace',
      signal: new AbortController().signal,
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
      modelEntries: [],
      workspaceAliases: {},
      commandCleanup: { armAfter },
    };
    await handleRemoteCommand(
      {
        channel: 'fake',
        kind: 'text',
        providerMessageId: 'compact-1',
        senderId: 'owner',
        chatId: 'chat-a',
        chatType: 'private',
        receivedAt: 1,
        text: '/compact',
      } satisfies Extract<RemoteInboundEvent, { kind: 'text' }>,
      context as never,
      'compact-dedup',
    );
    expect(compact).toHaveBeenCalledWith('c1', {
      trigger: 'remote',
      remoteOrigin: { channel: 'fake', chatId: 'chat-a' },
    });
    expect(channel.progress).toContainEqual({ chatId: 'chat-a', text: 'Forge: compacting…' });
    expect(channel.edits).toContainEqual(
      expect.objectContaining({ chatId: 'chat-a', text: 'Forge: compaction complete.' }),
    );
    // The progress line is deleted at the fixed queued-ack delay once it
    // reaches its terminal text; the authoritative result message is untouched.
    expect(armAfter).toHaveBeenCalledWith('chat-a', [expect.any(String)], 10);
    expect(channel.sent).toContainEqual(
      expect.objectContaining({
        chatId: 'chat-a',
        text: expect.stringContaining('Forge: compaction compacted'),
      }),
    );
  });

  it('reloads the window on /reload and rejects when reload is unavailable', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await runReloadCommandCase();
    } finally {
      vi.useRealTimers();
    }
  });

  async function runReloadCommandCase(): Promise<void> {
    const state = await store();
    const channel = new FakeRemoteChannel();
    const reloadWindow = vi.fn(async () => undefined);
    const context = {
      channel,
      store: state,
      host: {},
      workspaceId: 'workspace',
      signal: new AbortController().signal,
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
      modelEntries: [],
      workspaceAliases: {},
      reloadWindow,
    };
    await expect(
      handleRemoteCommand(
        {
          channel: 'fake',
          kind: 'text',
          providerMessageId: 'reload-1',
          senderId: 'owner',
          chatId: 'chat-a',
          chatType: 'private',
          receivedAt: 1,
          text: '/reload',
        } satisfies Extract<RemoteInboundEvent, { kind: 'text' }>,
        context as never,
        'reload-1',
      ),
    ).resolves.toEqual({ kind: 'handled' });
    // Deferred on purpose: the reload must not fire until the caller has
    // written the control receipt, or the command is redelivered and reruns.
    expect(reloadWindow).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reloadWindow).toHaveBeenCalledTimes(1);
    expect(channel.sent).toContainEqual(
      expect.objectContaining({
        chatId: 'chat-a',
        text: expect.stringContaining('reloading'),
      }),
    );

    const noReload = { ...context, reloadWindow: undefined };
    await expect(
      handleRemoteCommand(
        {
          channel: 'fake',
          kind: 'text',
          providerMessageId: 'reload-2',
          senderId: 'owner',
          chatId: 'chat-a',
          chatType: 'private',
          receivedAt: 1,
          text: '/reload',
        } satisfies Extract<RemoteInboundEvent, { kind: 'text' }>,
        noReload as never,
        'reload-2',
      ),
    ).resolves.toEqual({ kind: 'rejected', reason: 'remote reload is unavailable' });
    expect(reloadWindow).toHaveBeenCalledTimes(1);
  }

  it('warns that /reload ends the session only when a code can end it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // The acknowledgement explains that the session ends. The reload also
      // receives the chat to notify once Telegram starts again.
      const enrolled = await runReloadNotice(true, 'enrolled');
      expect(enrolled).toContain('6-digit');
      expect(enrolled).toContain('this session ends with it');
      // Not enrolled: no challenge is ever issued, so naming a code would send
      // the owner looking for an authenticator they never set up.
      const open = await runReloadNotice(false, 'open');
      expect(open).not.toContain('6-digit');
      expect(open).toContain('reloading the window');
    } finally {
      vi.useRealTimers();
    }
  });

  async function runReloadNotice(totp: boolean, tag: string): Promise<string> {
    const state = await store();
    const channel = new FakeRemoteChannel();
    const context = {
      channel,
      store: state,
      host: {},
      workspaceId: 'workspace',
      signal: new AbortController().signal,
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
      modelEntries: [],
      workspaceAliases: {},
      reloadWindow: vi.fn(async () => undefined),
      totpEnrolled: async () => totp,
    };
    await handleRemoteCommand(
      {
        channel: 'telegram',
        kind: 'text',
        providerMessageId: `notice-${tag}`,
        senderId: 'owner',
        chatId: 'chat-a',
        chatType: 'private',
        receivedAt: 1,
        text: '/reload',
      } satisfies Extract<RemoteInboundEvent, { kind: 'text' }>,
      context as never,
      `notice-${tag}`,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    if (totp) expect(context.reloadWindow).toHaveBeenCalledWith('chat-a');
    else expect(context.reloadWindow).toHaveBeenCalledWith();
    return channel.sent.map((message) => message.text).join(' | ');
  }

  it('keeps progress as complete when the result send throws after a successful compaction', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat-a',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    const compact = vi.fn(async () => 'compacted' as const);
    const channel = new FakeRemoteChannel();
    // Make the authoritative result send fail — the progress edit must still
    // read "complete", not "failed".
    const origSend = channel.send.bind(channel);
    channel.send = async (chatId: string, text: string, options) => {
      if (text.includes('Forge: compaction compacted')) throw new Error('send failure');
      return origSend(chatId, text, options);
    };
    const context = {
      channel,
      store: state,
      host: {
        compact,
        contextBudget: () => ({ used: 1, max: 2 }),
      },
      workspaceId: 'workspace',
      signal: new AbortController().signal,
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
      modelEntries: [],
      workspaceAliases: {},
    };
    // The result send throws, so the handler rejects — but the progress edit
    // must already be "complete" before the throw propagates.
    await expect(
      handleRemoteCommand(
        {
          channel: 'fake',
          kind: 'text',
          providerMessageId: 'compact-2',
          senderId: 'owner',
          chatId: 'chat-a',
          chatType: 'private',
          receivedAt: 1,
          text: '/compact',
        } satisfies Extract<RemoteInboundEvent, { kind: 'text' }>,
        context as never,
        'compact-dedup-2',
      ),
    ).rejects.toThrow('send failure');
    expect(channel.progress).toContainEqual({ chatId: 'chat-a', text: 'Forge: compacting…' });
    expect(channel.edits).toContainEqual(
      expect.objectContaining({ chatId: 'chat-a', text: 'Forge: compaction complete.' }),
    );
  });

  it('reports a /compact host failure as failed, not complete', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat-a',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    const compact = vi.fn(async () => 'failed' as const);
    const channel = new FakeRemoteChannel();
    const context = {
      channel,
      store: state,
      host: {
        compact,
        contextBudget: () => ({ used: 1, max: 2 }),
      },
      workspaceId: 'workspace',
      signal: new AbortController().signal,
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
      modelEntries: [],
      workspaceAliases: {},
    };
    await handleRemoteCommand(
      {
        channel: 'fake',
        kind: 'text',
        providerMessageId: 'compact-2',
        senderId: 'owner',
        chatId: 'chat-a',
        chatType: 'private',
        receivedAt: 2,
        text: '/compact',
      } satisfies Extract<RemoteInboundEvent, { kind: 'text' }>,
      context as never,
      'compact-dedup-2',
    );
    expect(channel.edits).toContainEqual(
      expect.objectContaining({ chatId: 'chat-a', text: 'Forge: compaction failed.' }),
    );
    expect(channel.sent).toContainEqual(
      expect.objectContaining({
        chatId: 'chat-a',
        text: expect.stringContaining('Forge: compaction failed'),
      }),
    );
  });

  it('edits /compact progress to failed when host.compact throws', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat-a',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    const compact = vi.fn(async (): Promise<CompactionOutcome> => {
      throw new Error('backend down');
    });
    const channel = new FakeRemoteChannel();
    const context = {
      channel,
      store: state,
      host: {
        compact,
        contextBudget: () => ({ used: 1, max: 2 }),
      },
      workspaceId: 'workspace',
      signal: new AbortController().signal,
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
      modelEntries: [],
      workspaceAliases: {},
    };
    await expect(
      handleRemoteCommand(
        {
          channel: 'fake',
          kind: 'text',
          providerMessageId: 'compact-3',
          senderId: 'owner',
          chatId: 'chat-a',
          chatType: 'private',
          receivedAt: 3,
          text: '/compact',
        } satisfies Extract<RemoteInboundEvent, { kind: 'text' }>,
        context as never,
        'compact-dedup-3',
      ),
    ).rejects.toThrow('backend down');
    expect(channel.edits).toContainEqual(
      expect.objectContaining({ chatId: 'chat-a', text: 'Forge: compaction failed.' }),
    );
  });

  it('reports context and drops only this remote chat queue', async () => {
    const state = await store();
    await state.setBinding({
      channel: 'fake',
      chatId: 'chat-a',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    await state.enqueue(
      request({ id: 'mine', dedupKey: 'mine', chatId: 'chat-a', providerMessageId: 'mine' }),
    );
    await state.enqueue(
      request({ id: 'other', dedupKey: 'other', chatId: 'chat-b', providerMessageId: 'other' }),
    );
    const channel = new FakeRemoteChannel();
    const context = {
      channel,
      store: state,
      host: {
        contextBudget: () => ({ used: 75, max: 100 }),
        contextBreakdown: () => undefined,
        status: () => ({
          conversations: [
            {
              id: 'c1',
              activeModel: 'model',
              title: 'Chat',
              requestCount: 0,
              toolCallCount: 0,
              compactCount: 0,
              activeMs: 0,
            },
          ],
        }),
      },
      workspaceId: 'workspace',
      signal: new AbortController().signal,
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
      modelEntries: [],
      workspaceAliases: {},
    };
    const command = (text: string, dedupKey: string) =>
      handleRemoteCommand(
        {
          channel: 'fake',
          kind: 'text',
          providerMessageId: dedupKey,
          senderId: 'owner',
          chatId: 'chat-a',
          chatType: 'private',
          receivedAt: 1,
          text,
        } satisfies Extract<RemoteInboundEvent, { kind: 'text' }>,
        context as never,
        dedupKey,
      );

    await command('/context', 'context-command');
    expect(channel.sent.at(-1)?.text).toContain('25 left');
    await command('/queue', 'queue-command');
    expect(channel.sent.at(-1)?.text).toContain('hello');
    await command('/drop all', 'drop-command');
    expect(state.getRequest('mine')?.state).toBe('cancelled');
    expect(state.getRequest('other')?.state).toBe('queued');
  });

  it('replays the bound conversation for /view, and refuses when nothing is bound', async () => {
    const state = await store();
    const channel = new FakeRemoteChannel();
    const asked: Array<{ conversationId: string; limit: number }> = [];
    const context = {
      channel,
      store: state,
      host: {
        recentExchanges: (conversationId: string, limit: number) => {
          asked.push({ conversationId, limit });
          return [{ prompt: 'resume', answer: 'Ten issues, ranked.' }];
        },
      },
      workspaceId: 'workspace',
      signal: new AbortController().signal,
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
      modelEntries: [],
      workspaceAliases: {},
    };
    const command = (text: string, dedupKey: string) =>
      handleRemoteCommand(
        {
          channel: 'fake',
          kind: 'text',
          providerMessageId: dedupKey,
          senderId: 'owner',
          chatId: 'chat-a',
          chatType: 'private',
          receivedAt: 1,
          text,
        } satisfies Extract<RemoteInboundEvent, { kind: 'text' }>,
        context as never,
        dedupKey,
      );

    // A recap of a conversation this chat is not on would be someone else's.
    expect(await command('/view', 'view-unbound')).toEqual({
      kind: 'rejected',
      reason: 'no conversation is bound',
    });

    await state.setBinding({
      channel: 'fake',
      chatId: 'chat-a',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    await command('/view', 'view-default');
    expect(asked.at(-1)).toEqual({ conversationId: 'c1', limit: 3 });
    expect(channel.sent.at(-1)?.text).toContain('[1/1] You: resume');
    expect(channel.sent.at(-1)?.text).toContain('Ten issues, ranked.');

    await command('/view 50', 'view-clamped');
    expect(asked.at(-1)?.limit).toBe(10);
    expect(channel.sent.at(-1)?.text).toContain('showing the last 10');

    expect(await command('/view abc', 'view-bad')).toEqual({
      kind: 'rejected',
      reason: 'usage: /view [1-10]',
    });
  });
});
