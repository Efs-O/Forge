import { GLOBAL_CONFIG_TRUST } from '../../src/config/workspaceConfigTrustRecord';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemorySecrets } from '../support/memorySecrets';
import type * as vscode from 'vscode';
import { ForgeConfigSchema } from '../../src/config/schema';
import { FakeRemoteChannel } from '../support/FakeRemoteChannel';
import { RemoteAuditLog } from '../../src/remote/RemoteAuditLog';
import { RemoteAuth } from '../../src/remote/RemoteAuth';
import { RemoteController } from '../../src/remote/RemoteController';
import { CommandCleanupScheduler } from '../../src/remote/CommandCleanupScheduler';
import { RemoteOutboxDelivery } from '../../src/remote/RemoteOutboxDelivery';
import { RemoteRateLimiter } from '../../src/remote/RemoteRateLimiter';
import { RemoteRequestStore, remoteDedupKey } from '../../src/remote/RemoteRequestStore';
import { RemoteRuntime } from '../../src/remote/RemoteRuntime';
import { generateTotp } from '../../src/remote/RemoteTotp';
import { RemoteTransportLease } from '../../src/remote/RemoteTransportLease';
import type {
  EphemeralKind,
  RemoteChannel,
  RemoteInboundEvent,
  RemoteRequestRecord,
} from '../../src/remote/types';
import type { CompactionEvent } from '../../src/sidebar/compaction/CompactionService';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';
import { CONVERSATION_BUSY_ERROR } from '../../src/chat/chatErrors';
import { testRemoteControllerOptions } from '../support/remoteControllerOptions';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const directory of tempDirs.splice(0)) {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function event(overrides: Partial<RemoteInboundEvent> = {}): RemoteInboundEvent {
  return {
    channel: 'fake',
    kind: 'text',
    providerMessageId: 'm1',
    senderId: 'owner-raw-id',
    chatId: 'chat-raw-id',
    chatType: 'private',
    receivedAt: Date.now(),
    text: 'TOP SECRET PROMPT',
    ...overrides,
  } as RemoteInboundEvent;
}

async function newStore(): Promise<{ store: RemoteRequestStore; directory: string }> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-remote-hardening-'));
  tempDirs.push(directory);
  const store = new RemoteRequestStore(path.join(directory, 'state.json'));
  await store.load();
  return { store, directory };
}

function host(overrides: Partial<ForgeHostFacade> = {}): ForgeHostFacade {
  return {
    createConversation: vi.fn(async () => ({
      id: 'c1',
      title: 'Remote',
      activeModel: 'local',
      archived: false,
    })),
    restoreConversation: vi.fn(),
    send: vi.fn(async () => ({ kind: 'completed' as const, finalText: 'done' })),
    cancel: vi.fn(async () => undefined),
    queueIntent: vi.fn(),
    resolveApproval: vi.fn(),
    addApprovalSink: () => ({ dispose: () => undefined }),
    addQuestionSink: () => ({ dispose: () => undefined }),
    answerQuestion: () => false,
    status: () => ({
      activeConversationId: 'visible',
      conversations: [],
      requestChains: [],
      streamingConversationIds: [],
    }),
    clankerMode: vi.fn(() => false),
    setClankerMode: vi.fn(),
    contextBudget: vi.fn(() => ({ used: 1000, max: 4000 })),
    compact: vi.fn(async () => 'compacted' as const),
    ...overrides,
  } as ForgeHostFacade;
}

/** A parsed config carrying one model and the given `remote` block. */
function remoteConfig(remote: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return ForgeConfigSchema.parse({
    models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
    ...extra,
    remote,
  });
}

/**
 * The smallest change a running transport cannot absorb on its own: voice
 * runners capture their settings at construction, so a new `voice` block means
 * the transports have to be stopped and started again. Used by the deferred
 * reload tests, which need a reload that cannot update in place.
 */
const NEEDS_REBUILD = { voice: { enabled: true, whisper_binary: 'w', whisper_model: 'm' } };

describe('remote authorization and privacy hardening', () => {
  it('blocks all owner routing while TOTP is locked, then drains only after authentication', async () => {
    const { store } = await newStore();
    await store.setBinding({
      channel: 'fake',
      chatId: 'chat-raw-id',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    await store.enqueue({
      id: 'queued-totp',
      dedupKey: 'queued-totp',
      channel: 'fake',
      chatId: 'chat-raw-id',
      providerMessageId: 'queued-totp',
      conversationId: 'c1',
      text: 'queued prompt',
      receivedAt: 1,
      state: 'queued',
      updatedAt: 1,
    });
    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.fake.ownerId', 'owner-raw-id');
    const auth = new RemoteAuth(secrets as unknown as vscode.SecretStorage);
    const secret = await auth.createTotpEnrollmentSecret('fake');
    const now = Date.now();
    const code = generateTotp(secret, now).code;
    await auth.confirmTotpEnrollment('fake', secret, code, now);
    const channel = new FakeRemoteChannel();
    const forgeHost = host();
    const controller = new RemoteController(
      channel,
      store,
      auth,
      forgeHost,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 100,
        rateLimitPerMinute: 30,
      }),
    );
    await controller.start();
    expect(forgeHost.send).not.toHaveBeenCalled();
    await expect(
      channel.emit(event({ providerMessageId: 'status', text: '/status' })),
    ).resolves.toEqual({
      kind: 'handled',
    });
    await expect(channel.emit(event({ providerMessageId: 'auth', text: code }))).resolves.toEqual({
      kind: 'handled',
    });
    await vi.waitFor(() =>
      expect(forgeHost.send).toHaveBeenCalledWith('c1', 'queued prompt', undefined, {
        remoteRequestId: 'queued-totp',
      }),
    );
    await controller.stop();
  });

  /**
   * The whole of phase 0, seen from the phone.
   *
   * An authenticated owner who sent a sticker was told "remote authentication
   * is required" instead of being told the media type is unsupported -- the
   * voice-note defect again, from the same cause: `applyRemoteAuthGate` runs
   * before the `unsupported_media` branch, and that kind was not in
   * `ACTIONABLE_WHEN_AUTHENTICATED`, so the gate denied the event and named the
   * one thing that was not wrong. Sticker is the kind this test names because
   * it stays unsupported after video becomes work, so the sentence it checks
   * will still be true next release.
   */
  it('names an unsupported media type to an authenticated owner instead of demanding authentication', async () => {
    const { store } = await newStore();
    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.fake.ownerId', 'owner-raw-id');
    const auth = new RemoteAuth(secrets as unknown as vscode.SecretStorage);
    const secret = await auth.createTotpEnrollmentSecret('fake');
    const now = Date.now();
    const code = generateTotp(secret, now).code;
    await auth.confirmTotpEnrollment('fake', secret, code, now);
    const channel = new FakeRemoteChannel();
    const forgeHost = host();
    const controller = new RemoteController(
      channel,
      store,
      auth,
      forgeHost,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 12_000,
        rateLimitPerMinute: 30,
      }),
    );
    await controller.start();
    try {
      await channel.emit(event({ providerMessageId: 'auth', text: code }));
      await expect(
        channel.emit(
          event({ kind: 'unsupported_media', mediaType: 'sticker', providerMessageId: 'sticker' }),
        ),
      ).resolves.toEqual({
        kind: 'rejected',
        reason: "This media type isn't supported yet: sticker.",
        ephemeral: true,
      });
      // Authentication is still required first, not instead: locking the chat
      // puts the media notice back behind the gate, and a sticker cannot carry
      // the code that would open it, so the owner has to send text.
      await channel.emit(event({ providerMessageId: 'lock', text: '/lock' }));
      await expect(
        channel.emit(
          event({
            kind: 'unsupported_media',
            mediaType: 'sticker',
            providerMessageId: 'sticker-2',
          }),
        ),
      ).resolves.toEqual({
        kind: 'rejected',
        reason: 'remote authentication is required',
        ephemeral: true,
      });
      await channel.emit(event({ providerMessageId: 'note', text: 'do the thing' }));
      expect(channel.sent.at(-1)?.text).toMatch(/6-digit code/i);
    } finally {
      await controller.stop();
    }
  });

  it('enforces pairing grammar, expiry, one-time use, and stable exact owner identity', async () => {
    const secrets = new MemorySecrets();
    const auth = new RemoteAuth(secrets as unknown as vscode.SecretStorage);
    const code = auth.beginPairing('fake', 1_000);
    await expect(auth.tryPair(event({ text: `/pair  ${code}` }), 1_001)).resolves.toBe('rejected');
    await expect(auth.tryPair(event({ text: `/pair ${code}` }), 301_001)).resolves.toBe('rejected');

    const fresh = auth.beginPairing('fake', 10_000);
    await expect(auth.tryPair(event({ text: `/pair ${fresh}` }), 10_001)).resolves.toBe('paired');
    await expect(auth.tryPair(event({ text: `/pair ${fresh}` }), 10_002)).resolves.toBe('rejected');
    await expect(auth.isOwner(event())).resolves.toBe(true);
    await expect(auth.isOwner(event({ senderId: 'OWNER-RAW-ID' }))).resolves.toBe(false);

    const exhausted = auth.beginPairing('fake', 20_000);
    const wrong = exhausted === '00000000' ? '11111111' : '00000000';
    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(auth.tryPair(event({ text: `/pair ${wrong}` }), 20_001 + attempt)).resolves.toBe(
        'rejected',
      );
    }
    await expect(auth.tryPair(event({ text: `/pair ${exhausted}` }), 20_010)).resolves.toBe(
      'rejected',
    );
  });

  it('rate-limits each exact owner/chat tuple with a bounded window', () => {
    const limiter = new RemoteRateLimiter(2, 1_000);
    expect(limiter.allow('owner', 1_000)).toBe(true);
    expect(limiter.allow('owner', 1_001)).toBe(true);
    expect(limiter.allow('owner', 1_002)).toBe(false);
    expect(limiter.allow('other', 1_002)).toBe(true);
    expect(limiter.allow('owner', 2_001)).toBe(true);
  });

  it('writes only bounded hashed audit metadata', async () => {
    const { directory } = await newStore();
    const filePath = path.join(directory, 'audit.json');
    const secrets = new MemorySecrets();
    const audit = new RemoteAuditLog(filePath, secrets as unknown as vscode.SecretStorage);
    await audit.record(event(), 'request_accepted', 'request-1');
    const raw = await fs.readFile(filePath, 'utf8');
    expect(raw).not.toContain('owner-raw-id');
    expect(raw).not.toContain('chat-raw-id');
    expect(raw).not.toContain('TOP SECRET PROMPT');
    expect(secrets.values.size).toBe(1);
    expect(JSON.parse(raw).entries[0]).toMatchObject({
      channel: 'fake',
      action: 'request_accepted',
      requestId: 'request-1',
    });
  });
});

describe('remote owner commands', () => {
  async function ownerController(overrides = {}) {
    const { store } = await newStore();
    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.fake.ownerId', 'owner-raw-id');
    const channel = new FakeRemoteChannel();
    const forgeHost = host(overrides);
    const auth = new RemoteAuth(secrets as unknown as vscode.SecretStorage);
    const controller = new RemoteController(
      channel,
      store,
      auth,
      forgeHost,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 500,
        rateLimitPerMinute: 30,
      }),
    );
    await controller.start();
    return { channel, controller, forgeHost, auth };
  }

  it('reports the context meter and the approval gate in /status', async () => {
    const { channel, controller } = await ownerController({ clankerMode: vi.fn(() => true) });
    await channel.emit(event({ providerMessageId: 'new', text: '/new' }));
    await channel.emit(event({ providerMessageId: 'status', text: '/status' }));
    const reply = channel.sent.at(-1)?.text ?? '';
    expect(reply).toContain('1K of 4K · 3K left');
    // A remote owner cannot see the sidebar, so a disabled gate must be stated.
    expect(reply).toContain('CLANKER');
    await controller.stop();
  });

  it('confirms a pressed approval button, clears its keyboard, and rejects a replay', async () => {
    let sink: { requested: (e: never) => void; resolved: (e: never) => void } | undefined;
    // The chain is what ties an approval back to the remote request that caused
    // it; filled in once the prompt below has been admitted.
    // eslint-disable-next-line prefer-const -- the sink closure reads this before the assignment below, which is the order the test pins.
    let chainRequestId: string | undefined;
    const { channel, controller, forgeHost, auth } = await ownerController({
      addApprovalSink: (registered: never) => {
        sink = registered as unknown as typeof sink;
        return { dispose: () => undefined };
      },
      status: () => ({
        activeConversationId: 'c1',
        conversations: [],
        requestChains: [
          {
            conversationId: 'c1',
            userIntentEpoch: 1,
            stage: 'running',
            managed: true,
            ...(chainRequestId ? { remoteRequestId: chainRequestId } : {}),
          },
        ],
        streamingConversationIds: [],
      }),
    });
    const secret = await auth.createTotpEnrollmentSecret('fake');
    const now = Date.now();
    const code = generateTotp(secret, now).code;
    await auth.confirmTotpEnrollment('fake', secret, code, now);
    await expect(
      channel.emit(event({ providerMessageId: 'authenticate', text: code })),
    ).resolves.toEqual({ kind: 'handled' });
    await channel.emit(event({ providerMessageId: 'new', text: '/new' }));
    const accepted = await channel.emit(event({ providerMessageId: 'ask', text: 'edit README' }));
    const requestId = 'requestId' in accepted ? accepted.requestId : undefined;
    expect(requestId).toBeDefined();
    chainRequestId = requestId;

    const approvalId = 'confirm-1788120000000-abcdefghij';
    const approval = {
      id: approvalId,
      conversationId: 'c1',
      toolName: 'edit_file',
      detail: '{}',
      dangerous: false,
    };
    sink?.requested(approval as never);
    await vi.waitFor(() => expect(channel.sent.at(-1)?.correlationId).toBeDefined());
    const prompt = channel.sent.at(-1);
    // FakeRemoteChannel addresses its sends in order, so this is the id of the
    // message that carried the keyboard.
    const promptMessageId = `sent-${channel.sent.length}`;
    expect(prompt?.correlationId).not.toBe(approvalId);
    expect(prompt?.correlationId?.length).toBeLessThanOrEqual(62);

    const action = event({
      providerMessageId: 'press',
      kind: 'action',
      action: 'approve',
      correlationId: prompt!.correlationId!,
    });
    await expect(channel.emit(action)).resolves.toEqual({ kind: 'handled' });
    expect(forgeHost.resolveApproval).toHaveBeenCalledWith(approvalId, 'approve', 'telegram');
    // A second press of a button Telegram never takes away must not re-resolve.
    await expect(
      channel.emit({ ...action, providerMessageId: 'press-again' }),
    ).resolves.toMatchObject({ kind: 'rejected' });
    expect(forgeHost.resolveApproval).toHaveBeenCalledTimes(1);

    sink?.resolved({
      ...approval,
      approved: true,
      decision: 'approve',
      reason: 'remote',
    } as never);
    await vi.waitFor(() =>
      expect(channel.resolvedKeyboards).toEqual([
        {
          chatId: 'chat-raw-id',
          correlationId: prompt!.correlationId!,
          keyboardMessageIds: [promptMessageId],
          approved: true,
          // The button has to say which of the four answers this was; the
          // bridge knows, because it routed the tap.
          decision: 'approve',
        },
      ]),
    );
    // The old blank-keyboard path is not used once the channel can grey a button out.
    expect(channel.retracted).toEqual([]);
    const confirmation = channel.sent.at(-1);
    expect(confirmation?.text).toContain('approved');
    // A correlationId here would hang a second live keyboard on the notice.
    expect(confirmation?.correlationId).toBeUndefined();
    await controller.stop();
  });

  it('toggles clanker mode only for the owner, only with a valid argument, and only for the chat that is bound', async () => {
    const { channel, controller, forgeHost } = await ownerController();
    await expect(
      channel.emit(event({ providerMessageId: 'bad', text: '/clanker maybe' })),
    ).resolves.toMatchObject({ kind: 'rejected' });
    expect(forgeHost.setClankerMode).not.toHaveBeenCalled();
    // An unbound chat has nothing to arm: Clanker is a chat's mode now, so the
    // command refuses rather than arming every tab in the window beside a chat that
    // does not exist yet.
    await expect(
      channel.emit(event({ providerMessageId: 'unbound', text: '/clanker on' })),
    ).resolves.toMatchObject({ kind: 'rejected' });
    expect(forgeHost.setClankerMode).not.toHaveBeenCalled();
    await channel.emit(event({ providerMessageId: 'new', text: '/new' }));
    await expect(
      channel.emit(event({ providerMessageId: 'on', text: '/clanker on' })),
    ).resolves.toEqual({ kind: 'handled' });
    // The bound chat and no other: the fake `/new` above binds conversation 'c1'.
    expect(forgeHost.setClankerMode).toHaveBeenCalledWith('c1', true);
    await controller.stop();
  });

  it('compacts the bound conversation and reports the new budget', async () => {
    const { channel, controller, forgeHost } = await ownerController();
    // Unbound chats have nothing to compact.
    await expect(
      channel.emit(event({ providerMessageId: 'early', text: '/compact' })),
    ).resolves.toMatchObject({ kind: 'rejected' });
    await channel.emit(event({ providerMessageId: 'new', text: '/new' }));
    await expect(
      channel.emit(event({ providerMessageId: 'compact', text: '/compact' })),
    ).resolves.toEqual({ kind: 'handled' });
    expect(forgeHost.compact).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({ trigger: 'remote' }),
    );
    expect(channel.sent.at(-1)?.text).toContain('compaction compacted');
    await controller.stop();
  });
});

describe('remote durable boundaries', () => {
  it('durably suppresses replayed control-command side effects', async () => {
    const { store } = await newStore();
    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.fake.ownerId', 'owner-raw-id');
    const channel = new FakeRemoteChannel();
    const forgeHost = host();
    const controller = new RemoteController(
      channel,
      store,
      new RemoteAuth(secrets as unknown as vscode.SecretStorage),
      forgeHost,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 100,
        rateLimitPerMinute: 30,
      }),
    );
    await controller.start();
    const command = event({ providerMessageId: 'command', text: '/new' });
    await expect(channel.emit(command)).resolves.toEqual({ kind: 'handled' });
    await expect(channel.emit(command)).resolves.toEqual({ kind: 'handled' });
    expect(forgeHost.createConversation).toHaveBeenCalledTimes(1);
    await controller.stop();
  });

  it('rejects stale cross-workspace bindings and queue overflow before host execution', async () => {
    const { store } = await newStore();
    await store.setBinding({
      channel: 'fake',
      chatId: 'chat-raw-id',
      workspaceId: 'other-workspace',
      conversationId: 'c1',
    });
    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.fake.ownerId', 'owner-raw-id');
    const channel = new FakeRemoteChannel();
    const forgeHost = host();
    const controller = new RemoteController(
      channel,
      store,
      new RemoteAuth(secrets as unknown as vscode.SecretStorage),
      forgeHost,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 1,
        maxMessageChars: 100,
        rateLimitPerMinute: 30,
      }),
    );
    await controller.start();
    await expect(channel.emit(event())).resolves.toMatchObject({ kind: 'rejected' });
    expect(forgeHost.send).not.toHaveBeenCalled();
    await controller.stop();

    await store.setBinding({
      channel: 'fake',
      chatId: 'chat-raw-id',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    const queued: RemoteRequestRecord = {
      id: 'queued',
      dedupKey: remoteDedupKey('fake', 'chat-raw-id', 'old'),
      channel: 'fake',
      chatId: 'chat-raw-id',
      providerMessageId: 'old',
      conversationId: 'c1',
      text: 'old',
      receivedAt: 100,
      admittedAt: 1,
      state: 'queued',
      updatedAt: Date.now(),
    };
    await store.enqueue(queued);
    const busyHost = host({
      status: () => ({
        activeConversationId: 'visible',
        conversations: [],
        requestChains: [
          { conversationId: 'c1', userIntentEpoch: 1, stage: 'running', managed: true },
        ],
        streamingConversationIds: [],
        modelDemandConversationIds: [],
      }),
    });
    const overflow = new RemoteController(
      channel,
      store,
      new RemoteAuth(secrets as unknown as vscode.SecretStorage),
      busyHost,
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 1,
        maxMessageChars: 100,
        rateLimitPerMinute: 30,
      }),
    );
    await overflow.start();
    await expect(channel.emit(event({ providerMessageId: 'new' }))).resolves.toMatchObject({
      kind: 'rejected',
      reason: 'remote queue is full',
    });
    await overflow.stop();
  });

  it('prunes expired terminal requests but retains active work', async () => {
    const { store } = await newStore();
    await store.enqueue({
      id: 'old-terminal',
      dedupKey: 'old-terminal',
      channel: 'fake',
      chatId: 'chat',
      providerMessageId: 'old-terminal',
      conversationId: 'c1',
      text: 'old',
      receivedAt: 1,
      state: 'completed',
      updatedAt: 1,
    });
    await store.enqueue({
      id: 'old-queued',
      dedupKey: 'old-queued',
      channel: 'fake',
      chatId: 'chat',
      providerMessageId: 'old-queued',
      conversationId: 'c1',
      text: 'old',
      receivedAt: 1,
      state: 'queued',
      updatedAt: 1,
    });
    expect(store.getRequest('old-terminal')).toBeUndefined();
    expect(store.getRequest('old-queued')).toBeDefined();
  });

  it('atomically claims only one request across competing transport drains', async () => {
    const { store } = await newStore();
    const first: RemoteRequestRecord = {
      id: 'first',
      dedupKey: 'first',
      channel: 'telegram',
      chatId: 'telegram-chat',
      providerMessageId: 'first',
      conversationId: 'shared',
      text: 'first',
      receivedAt: 100,
      admittedAt: 1,
      state: 'queued',
      updatedAt: Date.now(),
    };
    await store.enqueue(first);
    await store.enqueue({
      ...first,
      id: 'second',
      dedupKey: 'second',
      channel: 'fake',
      chatId: 'fake-chat',
      providerMessageId: 'second',
      text: 'second',
      receivedAt: 1,
      admittedAt: 2,
    });
    const claims = await Promise.all([
      store.claimNext('shared', 'telegram'),
      store.claimNext('shared', 'fake'),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claims.find(Boolean)?.id).toBe('first');
    expect(store.queued('shared').map((item) => item.id)).toEqual(['second']);
  });

  it('requeues durable work that loses a last-millisecond local admission race', async () => {
    const { store } = await newStore();
    await store.setBinding({
      channel: 'fake',
      chatId: 'chat-raw-id',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.fake.ownerId', 'owner-raw-id');
    const channel = new FakeRemoteChannel();
    const send = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'failed', error: CONVERSATION_BUSY_ERROR })
      .mockResolvedValueOnce({ kind: 'completed', finalText: 'done' });
    const controller = new RemoteController(
      channel,
      store,
      new RemoteAuth(secrets as unknown as vscode.SecretStorage),
      host({ send }),
      testRemoteControllerOptions({
        workspaceId: 'workspace',
        queueLimit: 5,
        maxMessageChars: 100,
        rateLimitPerMinute: 30,
      }),
    );
    await controller.start();
    const accepted = await channel.emit(event());
    expect(accepted.kind).toBe('accepted');
    const requestId = accepted.kind === 'accepted' ? accepted.requestId : '';
    await vi.waitFor(() => expect(store.getRequest(requestId)?.state).toBe('completed'), {
      timeout: 1_000,
    });
    expect(send).toHaveBeenCalledTimes(2);
    await controller.stop();
  });

  it('abandons a notification after bounded channel-scoped delivery attempts', async () => {
    const { store } = await newStore();
    await store.enqueue({
      id: 'request',
      dedupKey: 'request',
      channel: 'fake',
      chatId: 'chat',
      providerMessageId: 'message',
      conversationId: 'c1',
      text: 'prompt',
      receivedAt: 1,
      state: 'queued',
      updatedAt: Date.now(),
    });
    await store.setBinding({
      channel: 'fake',
      chatId: 'chat',
      workspaceId: 'ws',
      conversationId: 'c1',
    });
    await store.finish('request', 'completed', { notification: 'answer' });
    const channel = new FakeRemoteChannel();
    vi.spyOn(channel, 'send').mockRejectedValue(new Error('offline'));
    const delivery = new RemoteOutboxDelivery({
      channel,
      store,
      maxMessageChars: 100,
      signal: new AbortController().signal,
      retryDelayMs: 0,
    });
    delivery.start();
    // 10 attempts at retryDelay 0 still do store I/O per attempt; the 1 s
    // waitFor default expired under load (audit 2026-09-26 F1). The per-test
    // timeout must sit above the waitFor budget, or the 5 s test default
    // aborts first (Codex review).
    await vi.waitFor(() => expect(store.outboxHealth().abandoned).toBe(1), { timeout: 15_000 });
    await delivery.stop();
    expect(channel.send).toHaveBeenCalledTimes(10);
  }, 20_000);

  it('leaves a locked outbox item pending without retrying until explicitly kicked', async () => {
    const { store } = await newStore();
    await store.enqueue({
      id: 'locked-request',
      dedupKey: 'locked-request',
      channel: 'fake',
      chatId: 'chat',
      providerMessageId: 'message',
      conversationId: 'c1',
      text: 'prompt',
      receivedAt: 1,
      state: 'queued',
      updatedAt: 1,
    });
    await store.setBinding({
      channel: 'fake',
      chatId: 'chat',
      workspaceId: 'ws',
      conversationId: 'c1',
    });
    await store.finish('locked-request', 'completed', { notification: 'answer' });
    const channel = new FakeRemoteChannel();
    let unlocked = false;
    const delivery = new RemoteOutboxDelivery({
      channel,
      store,
      maxMessageChars: 100,
      signal: new AbortController().signal,
      retryDelayMs: 1,
      canDeliver: () => unlocked,
    });
    vi.useFakeTimers();
    try {
      delivery.start();
      await vi.advanceTimersByTimeAsync(100);
      expect(channel.sent).toHaveLength(0);
      expect(store.pendingOutbox()[0]).toMatchObject({ attempts: 0, state: 'pending' });
      unlocked = true;
      delivery.kick();
      await vi.waitFor(() => expect(channel.sent.at(-1)?.text).toBe('answer'));
    } finally {
      await delivery.stop();
      vi.useRealTimers();
    }
  });

  it('detects fencing loss and never removes the replacement lease', async () => {
    const { directory } = await newStore();
    const lost = vi.fn();
    const lease = await RemoteTransportLease.acquire({
      directory,
      key: 'telegram-account',
      workspaceId: 'w1',
      instanceId: 'one',
      heartbeatMs: 20,
      onLost: lost,
    });
    const leasePath = path.join(directory, 'telegram-account.lease.json');
    const replacement = JSON.parse(await fs.readFile(leasePath, 'utf8'));
    replacement.token = randomUUID();
    replacement.instanceId = 'two';
    await fs.writeFile(leasePath, JSON.stringify(replacement), 'utf8');
    // A loaded full CI can delay the 20 ms heartbeat well past half a second;
    // the wait returns as soon as the loss is seen.
    await vi.waitFor(() => expect(lost).toHaveBeenCalled(), { timeout: 8_000 });
    await lease.release();
    expect(JSON.parse(await fs.readFile(leasePath, 'utf8')).token).toBe(replacement.token);
  }, 15_000);

  it('rewrites the lease in place instead of zero-filling it on heartbeat', async () => {
    const { directory } = await newStore();
    const lost = vi.fn();
    const lease = await RemoteTransportLease.acquire({
      directory,
      key: 'telegram',
      workspaceId: 'w1',
      instanceId: 'one',
      heartbeatMs: 10,
      onLost: lost,
    });
    const leasePath = path.join(directory, 'telegram.lease.json');
    const first = JSON.parse(await fs.readFile(leasePath, 'utf8'));
    // Several heartbeats must each land at offset 0. Appending past a truncated
    // length would zero-fill the gap and every later parse would fail.
    await vi.waitFor(
      async () =>
        expect(JSON.parse(await fs.readFile(leasePath, 'utf8')).heartbeatAt).toBeGreaterThan(
          first.heartbeatAt,
        ),
      { timeout: 500 },
    );
    const raw = await fs.readFile(leasePath);
    expect(raw.includes(0)).toBe(false);
    expect(JSON.parse(raw.toString('utf8')).token).toBe(first.token);
    expect(await lease.verify()).toBe(true);
    expect(lost).not.toHaveBeenCalled();
    await lease.release();
  });

  it('reclaims a corrupt lease file instead of wedging acquisition', async () => {
    const { directory } = await newStore();
    await fs.mkdir(directory, { recursive: true });
    const leasePath = path.join(directory, 'telegram.lease.json');
    await fs.writeFile(leasePath, Buffer.alloc(283));
    // Left by a crash mid-write: unreadable and older than the stale window.
    await fs.utimes(leasePath, new Date(0), new Date(0));
    const lease = await RemoteTransportLease.acquire({
      directory,
      key: 'telegram',
      workspaceId: 'w1',
      instanceId: 'one',
      heartbeatMs: 10_000,
      onLost: vi.fn(),
    });
    expect(await lease.verify()).toBe(true);
    await lease.release();
  });
});

describe('remote runtime lifecycle', () => {
  it('wires transport ephemeral kinds to the controller cleanup scheduler', async () => {
    const { directory } = await newStore();
    class HandlerChannel extends FakeRemoteChannel {
      ephemeralHandler:
        | ((chatId: string, messageIds: string[], kind: EphemeralKind) => void)
        | undefined;

      setEphemeralMessageHandler(
        handler: ((chatId: string, messageIds: string[], kind: EphemeralKind) => void) | undefined,
      ): void {
        this.ephemeralHandler = handler;
      }
    }
    const channel = new HandlerChannel('telegram');
    const armAfter = vi.spyOn(CommandCleanupScheduler.prototype, 'armAfter');
    const armEphemeral = vi.spyOn(CommandCleanupScheduler.prototype, 'armEphemeral');
    const runtime = new RemoteRuntime({
      configTrust: GLOBAL_CONFIG_TRUST,
      storageDirectory: directory,
      workspaceId: 'workspace',
      host: host(),
      secrets: new MemorySecrets() as unknown as vscode.SecretStorage,
      channelFactories: { telegram: () => channel },
      notifyLocal: vi.fn(),
    });
    try {
      await runtime.applyConfig(
        ForgeConfigSchema.parse({
          models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
          remote: { enabled: true, telegram: { enabled: true } },
        }),
      );
      expect(channel.ephemeralHandler).toBeTypeOf('function');
      channel.ephemeralHandler?.('chat', ['queued-id'], 'queued');
      channel.ephemeralHandler?.('chat', ['transient-id'], 'transient');
      expect(armAfter).toHaveBeenCalledWith('chat', ['queued-id'], 10);
      expect(armEphemeral).toHaveBeenCalledWith('chat', ['transient-id']);
    } finally {
      await runtime.dispose();
      armAfter.mockRestore();
      armEphemeral.mockRestore();
    }
  });

  /**
   * Every lifecycle operation runs on one tail, so a config change cannot stop
   * and restart a transport while an earlier operation is still inside it. The
   * long operation here is a `channel.start()` that resolves only when the test
   * lets it — the shape a slow provider handshake has in production.
   */
  it('serializes configuration changes behind a slow transport start', async () => {
    const { directory } = await newStore();
    let finishStart!: () => void;
    const stop = vi.fn(async () => {});
    const start = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishStart = resolve;
        }),
    );
    const channel: RemoteChannel = {
      name: 'telegram',
      onEvent: () => ({ dispose: stop }),
      start,
      send: async () => {},
      retractPrompt: async () => {},
      handleHelpAction: async () => ({ kind: 'handled' }),
    };
    const runtime = new RemoteRuntime({
      configTrust: GLOBAL_CONFIG_TRUST,
      storageDirectory: directory,
      workspaceId: 'workspace',
      host: host(),
      secrets: new MemorySecrets() as unknown as vscode.SecretStorage,
      channelFactories: { telegram: () => channel },
      notifyLocal: vi.fn(),
    });
    const config = ForgeConfigSchema.parse({
      models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
      remote: { enabled: true, telegram: { enabled: true } },
    });
    const starting = runtime.applyConfig(config);
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    const changing = runtime.applyConfig({
      ...config,
      remote: { ...config.remote!, enabled: false },
    });
    let changeSettled = false;
    void changing.then(
      () => (changeSettled = true),
      () => (changeSettled = true),
    );
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(changeSettled).toBe(false);
      expect(stop).not.toHaveBeenCalled();
    } finally {
      finishStart();
      await Promise.all([starting, changing]);
      await runtime.dispose();
    }
    expect(stop).toHaveBeenCalledOnce();
  });

  it('subscribes to compaction before channel startup', async () => {
    const { directory } = await newStore();
    const persisted = new RemoteRequestStore(path.join(directory, 'remote-state-v2.json'));
    await persisted.load();
    await persisted.setBinding({
      channel: 'telegram',
      chatId: 'chat-a',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    let compactionListener: ((event: CompactionEvent) => void) | undefined;
    const sent: Array<{ chatId: string; text: string }> = [];
    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.telegram.ownerId', 'owner');
    const channel: RemoteChannel = {
      name: 'telegram',
      onEvent: () => ({ dispose: () => undefined }),
      async start() {
        // A failed compaction is delivered immediately (not aggregated), so
        // this proves the subscription was live before channel.start() resolved
        // — the same guarantee the old "compacting…" started message asserted.
        compactionListener?.({
          conversationId: 'c1',
          phase: 'finished',
          outcome: 'failed',
          trigger: 'auto',
        });
      },
      async send(chatId, text) {
        sent.push({ chatId, text });
      },
      async retractPrompt() {
        // Not used by this lifecycle test.
      },
      async handleHelpAction() {
        return { kind: 'handled' };
      },
    };
    const runtime = new RemoteRuntime({
      configTrust: GLOBAL_CONFIG_TRUST,
      storageDirectory: directory,
      workspaceId: 'workspace',
      host: host({
        onCompactionEvent: (listener) => {
          compactionListener = listener;
          return { dispose: () => (compactionListener = undefined) };
        },
      }),
      secrets: secrets as unknown as vscode.SecretStorage,
      channelFactories: { telegram: () => channel },
      notifyLocal: vi.fn(),
    });
    const enabled = ForgeConfigSchema.parse({
      models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
      remote: { enabled: true, telegram: { enabled: true } },
    });

    await runtime.applyConfig(enabled);
    await vi.waitFor(() =>
      expect(sent).toContainEqual({ chatId: 'chat-a', text: 'Forge: compaction failed.' }),
    );
    await runtime.dispose();
  });

  it('announces arrival after a workspace switch and says the session locked', async () => {
    const { directory } = await newStore();
    const seed = new RemoteRequestStore(path.join(directory, 'remote-state-v2.json'));
    await seed.load();
    await seed.beginWorkspaceHandoff({
      channel: 'telegram',
      chatId: 'chat-a',
      sourceWorkspaceId: 'other-workspace',
      targetWorkspaceId: 'workspace',
      targetAlias: 'qwen-testing',
    });
    const secrets = new MemorySecrets();
    secrets.values.set('forge.remote.telegram.ownerId', 'owner');
    // Enrolled TOTP is what makes the arriving window locked: sessions are
    // memory-only, so the reload the switch performs always drops them.
    secrets.values.set(
      'forge.remote.telegram.totp',
      JSON.stringify({ secret: 'A'.repeat(32), ownerId: 'owner', enrolledAt: 1 }),
    );
    const channel = new FakeRemoteChannel();
    const runtime = new RemoteRuntime({
      configTrust: GLOBAL_CONFIG_TRUST,
      storageDirectory: directory,
      workspaceId: 'workspace',
      host: host(),
      secrets: secrets as unknown as vscode.SecretStorage,
      channelFactories: { telegram: () => channel },
      notifyLocal: vi.fn(),
    });

    await runtime.applyConfig(
      ForgeConfigSchema.parse({
        models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
        remote: { enabled: true, telegram: { enabled: true } },
      }),
    );

    const arrival = channel.sent.find((message) => message.text.startsWith('Forge: now in'));
    expect(arrival?.chatId).toBe('chat-a');
    expect(arrival?.text).toContain('qwen-testing');
    expect(arrival?.text).toContain('6-digit code');
    await runtime.dispose();
  });

  it('keeps channel subscriptions on ordinary config reload and fully disposes', async () => {
    const { directory } = await newStore();
    const channels: FakeRemoteChannel[] = [];
    const runtime = new RemoteRuntime({
      configTrust: GLOBAL_CONFIG_TRUST,
      storageDirectory: directory,
      workspaceId: 'workspace',
      host: host(),
      secrets: new MemorySecrets() as unknown as vscode.SecretStorage,
      channelFactories: {
        telegram: () => {
          const channel = new FakeRemoteChannel();
          channels.push(channel);
          return channel;
        },
      },
      notifyLocal: vi.fn(),
    });
    const enabled = ForgeConfigSchema.parse({
      models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
      remote: { enabled: true, telegram: { enabled: true } },
    });
    await runtime.applyConfig(enabled);
    expect(runtime.activeTransports()).toEqual(['telegram']);
    await expect(runtime.validationStatus(enabled)).resolves.toMatchObject({
      enabled: true,
      transports: [
        {
          name: 'telegram',
          configured: true,
          active: true,
          leaseOwned: true,
          ownerPaired: false,
          providerOk: true,
        },
      ],
    });
    await runtime.applyConfig(enabled);
    expect(channels).toHaveLength(1);
    await expect(channels[0]!.emit(event())).resolves.toMatchObject({ kind: 'rejected' });
    await runtime.dispose();
    expect(runtime.activeTransports()).toEqual([]);
    await expect(channels[0]!.emit(event())).resolves.toMatchObject({ kind: 'retry' });
  });

  it('keeps transports for non-transport changes and voice output toggles', async () => {
    const { directory } = await newStore();
    const create = vi.fn(() => new FakeRemoteChannel());
    const runtime = new RemoteRuntime({
      configTrust: GLOBAL_CONFIG_TRUST,
      storageDirectory: directory,
      workspaceId: 'workspace',
      host: host(),
      secrets: new MemorySecrets() as unknown as vscode.SecretStorage,
      channelFactories: { telegram: create },
      notifyLocal: vi.fn(),
    });
    const config = ForgeConfigSchema.parse({
      models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
      remote: { enabled: true, telegram: { enabled: true } },
      voice: { enabled: false, output: { enabled: false } },
    });
    try {
      await runtime.applyConfig(config);
      await runtime.applyConfig({ ...config, log_level: 'debug' });
      await runtime.applyConfig({
        ...config,
        voice: { ...config.voice!, output: { ...config.voice!.output, enabled: true } },
      });
      expect(create).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  });

  /** A runtime holding one telegram transport that serves a bound chat, already
   *  started, plus the two knobs a reload test needs: whether that chat is
   *  streaming, and how many channels have really been built. */
  async function streamingTelegramRuntime() {
    const { directory } = await newStore();
    const seed = new RemoteRequestStore(path.join(directory, 'remote-state-v2.json'));
    await seed.load();
    await seed.setBinding({
      channel: 'telegram',
      chatId: 'chat-a',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    const channels: FakeRemoteChannel[] = [];
    let streaming: string[] = [];
    const forgeHost = host({
      status: () => ({
        activeConversationId: 'visible',
        conversations: [],
        requestChains: [],
        streamingConversationIds: streaming,
        modelDemandConversationIds: [],
      }),
    });
    const runtime = new RemoteRuntime({
      configTrust: GLOBAL_CONFIG_TRUST,
      storageDirectory: directory,
      workspaceId: 'workspace',
      host: forgeHost,
      secrets: new MemorySecrets() as unknown as vscode.SecretStorage,
      channelFactories: {
        telegram: () => {
          const channel = new FakeRemoteChannel();
          channels.push(channel);
          return channel;
        },
      },
      notifyLocal: vi.fn(),
    });
    await runtime.applyConfig(remoteConfig({ enabled: true, telegram: { enabled: true } }));
    expect(channels).toHaveLength(1);
    return {
      runtime,
      channels,
      forgeHost,
      setStreaming: (ids: string[]) => {
        streaming = ids;
      },
      streamingChats: () => streaming,
    };
  }

  /**
   * A config change that needs the transports rebuilt used to cancel whatever
   * phone turn was running: the owner got "Forge: request interrupted by a config
   * reload. Send your request again to continue." with the work already done lost.
   * The restart now waits for the turn and then applies the latest config.
   */
  it('waits for a running remote turn before a reload rebuilds the transports', async () => {
    const { runtime, channels, forgeHost, setStreaming } = await streamingTelegramRuntime();

    // The phone is mid-answer on c1, and a new voice block cannot be absorbed by
    // the runners already built, so this reload cannot update in place.
    setStreaming(['c1']);
    const reload = runtime.applyConfig(
      remoteConfig({ enabled: true, telegram: { enabled: true } }, NEEDS_REBUILD),
    );

    // Well inside the deferral's poll window: the turn is untouched and so are
    // the transports it is running on.
    // absence: the claim is that the deferred reload has NOT rebuilt anything,
    // and an absence has no event to await — this window is the bound.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(channels).toHaveLength(1);
    expect(runtime.activeTransports()).toEqual(['telegram']);
    expect(forgeHost.cancel).not.toHaveBeenCalled();

    // The turn ends, and the deferred restart goes ahead by itself.
    setStreaming([]);
    await reload;
    expect(channels).toHaveLength(2);
    expect(forgeHost.cancel).not.toHaveBeenCalled();
    await runtime.dispose();
  });

  /**
   * The deferral must not become a queue the owner cannot get ahead of. Turning
   * remote off, or replacing a provider token, arrives as a newer ask while the
   * first reload is still waiting on a phone turn, and both must take effect now,
   * not when that turn happens to end.
   */
  it('ends a deferred reload at once when a newer config turns remote off', async () => {
    const { runtime, channels, setStreaming, streamingChats } = await streamingTelegramRuntime();
    setStreaming(['c1']);
    const deferred = runtime.applyConfig(
      remoteConfig({ enabled: true, telegram: { enabled: true } }, NEEDS_REBUILD),
    );
    // absence: the reload must still be waiting (transport still up), and an
    // absence has no event to await — this window is the bound.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runtime.activeTransports()).toEqual(['telegram']);

    // `remote.enabled: false` is a newer ask, and what it asks for is the phone
    // stopping: the waiting reload gives up, and this one stops the transport
    // while the turn is still streaming.
    await runtime.applyConfig(remoteConfig({ enabled: false }));

    expect(runtime.activeTransports()).toEqual([]);
    expect(streamingChats()).toEqual(['c1']); // never allowed to end
    expect(channels).toHaveLength(1); // the given-up reload started nothing
    await expect(deferred).resolves.toBeUndefined();
    await runtime.dispose();
  });

  /**
   * A later ask has to end the wait even when it carries the very same config
   * object. `refreshTransport` is handed the result of `getConfig()`, and
   * `getConfig()` is
   * the window's one current config object until a file reload replaces it, so
   * "a newer ask" cannot be recognised by comparing configs at all.
   */
  it('ends a deferred reload when a later ask passes the same config object', async () => {
    const { runtime, channels, setStreaming, streamingChats } = await streamingTelegramRuntime();
    setStreaming(['c1']);
    const cfg = remoteConfig({ enabled: true, telegram: { enabled: true } }, NEEDS_REBUILD);
    const deferred = runtime.applyConfig(cfg);
    // absence: same as the case above — the wait is still holding, and nothing
    // has been rebuilt yet.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runtime.activeTransports()).toEqual(['telegram']);

    // The same object, asked for again: the first wait gives up, and this ask
    // becomes the one holding the chain.
    const second = runtime.applyConfig(cfg);
    await expect(deferred).resolves.toBeUndefined();
    expect(streamingChats()).toEqual(['c1']); // the turn was never allowed to end

    // The ask left holding the chain still waits for the phone, and then does the
    // restart the given-up reload skipped: the telegram transport stops and
    // starts again, which is what builds the second fake channel.
    expect(channels).toHaveLength(1);
    setStreaming([]);
    await second;
    expect(channels).toHaveLength(2);
    expect(runtime.activeTransports()).toEqual(['telegram']);
    await runtime.dispose();
  });

  /**
   * Two asks that arrive while the chain is held must not be ranked by which
   * `replace()` happens to run first. A config file that settles twice in a row is
   * ordinary here — `src/config/fileSettle.ts` exists because of mid-flush double
   * reads — so a burst of asks behind a waiting reload is the normal shape, and the
   * last one has to win whatever order the work runs in.
   */
  it('lets a later ask end an earlier wait even when its replace has not started', async () => {
    const { runtime, setStreaming, streamingChats } = await streamingTelegramRuntime();
    setStreaming(['c1']);
    // Something else holds the chain: a reload that needs a restart, waiting on
    // the phone.
    const holder = runtime.applyConfig(
      remoteConfig({ enabled: true, telegram: { enabled: true } }, NEEDS_REBUILD),
    );
    // absence: the holder is still waiting on the phone, and nothing has been
    // rebuilt; an absence has no event to await.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runtime.activeTransports()).toEqual(['telegram']);

    // Two more asks arrive back to back, neither awaited. The first needs a
    // restart too; the second turns remote off, and that is the one the owner
    // means now.
    const second = runtime.applyConfig(
      remoteConfig({ enabled: true, telegram: { enabled: true } }, NEEDS_REBUILD),
    );
    const last = runtime.applyConfig(remoteConfig({ enabled: false }));

    // All three settle while the phone is still streaming: every waiting ask gives
    // up to the one behind it, and the disable stops the transport at once.
    await Promise.all([holder, second, last]);
    expect(runtime.activeTransports()).toEqual([]);
    expect(streamingChats()).toEqual(['c1']);
    await runtime.dispose();
  });

  it('ends a deferred reload at once when a provider token is refreshed', async () => {
    const { runtime, channels, setStreaming, streamingChats } = await streamingTelegramRuntime();
    setStreaming(['c1']);
    // One object, asked for twice — which is what production does:
    // `forge.remote.setTelegramToken` hands `refreshTransport` the result of `getConfig()`,
    // and `getConfig()` is the window's one current config object until a file
    // reload replaces it, so it is the very object the waiting `replace()` holds.
    const cfg = remoteConfig({ enabled: true, telegram: { enabled: true } }, NEEDS_REBUILD);
    const deferred = runtime.applyConfig(cfg);
    // absence: one channel still, the waiting reload has not rebuilt yet.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(channels).toHaveLength(1);

    // A replaced token is invisible to a config diff, so it arrives as its own
    // ask; it must rebuild the provider now rather than behind the waiting reload.
    await runtime.refreshTransport('telegram', cfg);

    expect(channels).toHaveLength(2); // stopped and started again while the turn ran
    expect(runtime.activeTransports()).toEqual(['telegram']);
    expect(streamingChats()).toEqual(['c1']);
    await expect(deferred).resolves.toBeUndefined();
    expect(channels).toHaveLength(2); // and the given-up reload restarted nothing
    await runtime.dispose();
  });

  it('still stops the transports at once when remote is turned off mid-turn', async () => {
    const { directory } = await newStore();
    const seed = new RemoteRequestStore(path.join(directory, 'remote-state-v2.json'));
    await seed.load();
    await seed.setBinding({
      channel: 'telegram',
      chatId: 'chat-a',
      workspaceId: 'workspace',
      conversationId: 'c1',
    });
    const channels: FakeRemoteChannel[] = [];
    const forgeHost = host({
      status: () => ({
        activeConversationId: 'visible',
        conversations: [],
        requestChains: [],
        streamingConversationIds: ['c1'],
        modelDemandConversationIds: [],
      }),
    });
    const runtime = new RemoteRuntime({
      configTrust: GLOBAL_CONFIG_TRUST,
      storageDirectory: directory,
      workspaceId: 'workspace',
      host: forgeHost,
      secrets: new MemorySecrets() as unknown as vscode.SecretStorage,
      channelFactories: {
        telegram: () => {
          const channel = new FakeRemoteChannel();
          channels.push(channel);
          return channel;
        },
      },
      notifyLocal: vi.fn(),
    });
    const model = [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }];
    await runtime.applyConfig(
      ForgeConfigSchema.parse({
        models: model,
        remote: { enabled: true, telegram: { enabled: true } },
      }),
    );

    // `remote.enabled: false` is not "the same transports with new settings": the
    // owner asked for the phone to stop, and it stops while the turn runs.
    await runtime.applyConfig(
      ForgeConfigSchema.parse({ models: model, remote: { enabled: false } }),
    );

    expect(runtime.activeTransports()).toEqual([]);
    expect(channels).toHaveLength(1);
    await expect(channels[0]!.emit(event())).resolves.toMatchObject({ kind: 'retry' });
    await runtime.dispose();
  });

  it('rebuilds the voice runtime when resident model placement changes', async () => {
    const { directory } = await newStore();
    const channels: FakeRemoteChannel[] = [];
    const runtime = new RemoteRuntime({
      configTrust: GLOBAL_CONFIG_TRUST,
      storageDirectory: directory,
      workspaceId: 'workspace',
      host: host(),
      secrets: new MemorySecrets() as unknown as vscode.SecretStorage,
      channelFactories: {
        telegram: () => {
          const channel = new FakeRemoteChannel();
          channels.push(channel);
          return channel;
        },
      },
      notifyLocal: vi.fn(),
    });
    const configured = (device: number) =>
      ForgeConfigSchema.parse({
        models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
        remote: { enabled: true, telegram: { enabled: true } },
        voice: {
          enabled: true,
          whisper_model: 'C:/models/large-v3.bin',
          compute: { device },
          server: { enabled: true, binary: 'C:/tools/whisper-server.exe' },
        },
      });

    await runtime.applyConfig(configured(0));
    await runtime.applyConfig(configured(1));

    expect(channels).toHaveLength(2);
    await expect(channels[0]!.emit(event())).resolves.toMatchObject({ kind: 'retry' });
    await expect(channels[1]!.emit(event())).resolves.toMatchObject({ kind: 'rejected' });
    await runtime.dispose();
  });

  /**
   * `refreshTransport` is the out-of-band credential path: a replaced bot token
   * is invisible to a config diff, so it arrives as its own ask. It must stop
   * and start that transport, retire the instance it stopped (an event from it
   * re-queues rather than being answered), and leave the new one serving.
   */
  it('recreates the requested transport after its credential changes', async () => {
    const { directory } = await newStore();
    const telegramChannels: FakeRemoteChannel[] = [];
    const runtime = new RemoteRuntime({
      configTrust: GLOBAL_CONFIG_TRUST,
      storageDirectory: directory,
      workspaceId: 'workspace',
      host: host(),
      secrets: new MemorySecrets() as unknown as vscode.SecretStorage,
      channelFactories: {
        telegram: () => {
          const channel = new FakeRemoteChannel();
          telegramChannels.push(channel);
          return channel;
        },
      },
      notifyLocal: vi.fn(),
    });
    const enabled = ForgeConfigSchema.parse({
      models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
      remote: { enabled: true, telegram: { enabled: true } },
    });

    await runtime.applyConfig(enabled);
    await runtime.refreshTransport('telegram', enabled);

    expect(telegramChannels).toHaveLength(2);
    await expect(telegramChannels[0]!.emit(event())).resolves.toMatchObject({ kind: 'retry' });
    await expect(telegramChannels[1]!.emit(event())).resolves.toMatchObject({ kind: 'rejected' });
    await runtime.dispose();
  });
});

describe('ephemeral outbox delivery', () => {
  // The arm callback is the whole contract: exactly once per delivered
  // ephemeral item, with every chunk id, and never able to influence delivery
  // state.
  async function rig(ephemeral: boolean) {
    const { store } = await newStore();
    await store.notifyOutbox(
      'fake',
      'chat',
      'Forge: all models unloaded.',
      ephemeral ? { ephemeral: true } : undefined,
    );
    const recordId = store.pendingOutbox('fake')[0]!.id;
    const channel = new FakeRemoteChannel();
    const armEphemeral = vi.fn();
    const onError = vi.fn();
    const delivery = new RemoteOutboxDelivery({
      channel,
      store,
      maxMessageChars: 100,
      signal: new AbortController().signal,
      retryDelayMs: 1_000,
      onError,
      armEphemeral,
    });
    return { store, channel, armEphemeral, onError, delivery, recordId };
  }

  it('arms deletion with every chunk id after a successful send', async () => {
    const { channel, armEphemeral, delivery } = await rig(true);
    vi.spyOn(channel, 'send').mockResolvedValue(['chunk-1', 'chunk-2']);
    delivery.start();
    await vi.waitFor(() =>
      expect(armEphemeral).toHaveBeenCalledWith('chat', ['chunk-1', 'chunk-2']),
    );
    await delivery.stop();
  });

  it('does not arm deletion for a non-ephemeral item', async () => {
    const { store, armEphemeral, delivery, recordId } = await rig(false);
    const markOutbox = vi.spyOn(store, 'markOutbox');
    delivery.start();
    // The arm decision is made right after the delivered mark; observing that
    // mark is what makes the negative assertion below safe.
    await vi.waitFor(() => expect(markOutbox).toHaveBeenCalledWith(recordId, 'delivered'));
    expect(armEphemeral).not.toHaveBeenCalled();
    await delivery.stop();
  });

  it('does not arm deletion when the send fails, and requeues the item', async () => {
    const { store, channel, armEphemeral, delivery, recordId } = await rig(true);
    vi.spyOn(channel, 'send').mockRejectedValue(new Error('offline'));
    delivery.start();
    await vi.waitFor(
      () =>
        expect(store.pendingOutbox('fake').find((item) => item.id === recordId)).toMatchObject({
          state: 'pending',
          attempts: 1,
        }),
      { timeout: 10_000 },
    );
    expect(armEphemeral).not.toHaveBeenCalled();
    await delivery.stop();
  });

  it('arms with an empty id list when the transport cannot address the message', async () => {
    const { channel, armEphemeral, onError, delivery } = await rig(true);
    vi.spyOn(channel as RemoteChannel, 'send').mockResolvedValue(undefined);
    delivery.start();
    await vi.waitFor(() => expect(armEphemeral).toHaveBeenCalledWith('chat', []));
    expect(onError).not.toHaveBeenCalled();
    await delivery.stop();
  });

  it('reports a throwing armEphemeral without requeueing the delivered item', async () => {
    const { store, armEphemeral, onError, delivery, recordId } = await rig(true);
    armEphemeral.mockImplementation(() => {
      throw new Error('boom');
    });
    delivery.start();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    await delivery.stop();
    expect(onError.mock.calls[0]?.[0]).toContain('ephemeral notification cleanup failed');
    // The item stays delivered: a cleanup failure never requeues it.
    expect(store.pendingOutbox('fake').find((item) => item.id === recordId)).toBeUndefined();
  });

  it('survives a restart: a pending ephemeral record is delivered and armed after reload', async () => {
    const { store, directory } = await newStore();
    await store.notifyOutbox('fake', 'chat', 'Forge: all models unloaded.', {
      ephemeral: true,
    });
    // Simulate a crash before delivery: the record is on disk, nothing ran.
    const reloaded = new RemoteRequestStore(path.join(directory, 'state.json'));
    await reloaded.load();
    const channel = new FakeRemoteChannel();
    vi.spyOn(channel, 'send').mockResolvedValue(['chunk-1']);
    const armEphemeral = vi.fn();
    const delivery = new RemoteOutboxDelivery({
      channel,
      store: reloaded,
      maxMessageChars: 100,
      signal: new AbortController().signal,
      retryDelayMs: 1_000,
      onError: vi.fn(),
      armEphemeral,
    });
    delivery.start();
    await vi.waitFor(() => expect(armEphemeral).toHaveBeenCalledWith('chat', ['chunk-1']));
    await delivery.stop();
  });

  it('a throwing onError cannot reject delivery or requeue the delivered item', async () => {
    const { store, armEphemeral, onError, delivery, recordId } = await rig(true);
    armEphemeral.mockImplementation(() => {
      throw new Error('boom');
    });
    onError.mockImplementation(() => {
      throw new Error('reporter broken');
    });
    delivery.start();
    await vi.waitFor(() =>
      expect(store.pendingOutbox('fake').find((item) => item.id === recordId)).toBeUndefined(),
    );
    // stop() must resolve: the broken reporter did not escape deliver().
    await expect(delivery.stop()).resolves.toBeUndefined();
  });

  it('arms once when the delivered mark fails and the item is delivered twice', async () => {
    const { store, channel, armEphemeral, delivery } = await rig(true);
    vi.spyOn(channel, 'send').mockResolvedValue(['chunk-1']);
    // The first 'delivered' mark fails (e.g. disk full mid-write); the retry
    // re-sends (at-least-once) and the second mark succeeds.
    const originalMarkOutbox = store.markOutbox.bind(store);
    let deliveredMarks = 0;
    vi.spyOn(store, 'markOutbox').mockImplementation(async (id, state) => {
      if (state === 'delivered') {
        deliveredMarks++;
        if (deliveredMarks === 1) throw new Error('disk full');
      }
      return originalMarkOutbox(id, state);
    });
    delivery.start();
    await vi.waitFor(() => expect(armEphemeral).toHaveBeenCalledOnce(), 5_000);
    await delivery.stop();
    expect(channel.send).toHaveBeenCalledTimes(2);
    expect(armEphemeral).toHaveBeenCalledTimes(1);
    expect(armEphemeral).toHaveBeenCalledWith('chat', ['chunk-1']);
  });
});
