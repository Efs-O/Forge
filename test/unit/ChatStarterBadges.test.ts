/**
 * Who started a chat, saved with the chat (plan `CHAT_STARTER_BADGES_PLAN.md`).
 *
 * Three things are pinned here: the three Telegram create sites pass the
 * `originChannel` stamp, nothing else does (a resumed hand-off chat, a `/chat`
 * pick, a binding that already exists, the fake test transport), and the
 * facade chain carries the option through to the conversation record.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeRemoteChannel } from '../support/FakeRemoteChannel';
import { handleRemoteCommand } from '../../src/remote/RemoteCommandHandler';
import {
  admitRemotePrompt,
  type RemotePromptAdmissionDeps,
} from '../../src/remote/RemotePromptAdmission';
import { resumeWorkspaceHandoffs } from '../../src/remote/RemoteWorkspaceHandoff';
import { RemoteRequestStore } from '../../src/remote/RemoteRequestStore';
import type { RemoteInboundEvent } from '../../src/remote/types';
import { SidebarHostFacade, type ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';
import { createSidebarHostFacade } from '../../src/sidebar/sidebarFacadeWiring';
import type { SidebarFacadeDeps } from '../../src/sidebar/sidebarFacadeWiring';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const directory of tempDirs.splice(0)) {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function textEvent(
  overrides: Partial<Extract<RemoteInboundEvent, { kind: 'text' }>> = {},
): Extract<RemoteInboundEvent, { kind: 'text' }> {
  return {
    channel: 'telegram',
    kind: 'text',
    providerMessageId: 'message-1',
    senderId: 'owner',
    chatId: 'chat',
    chatType: 'private',
    receivedAt: 1,
    text: 'hello',
    ...overrides,
  };
}

async function loadedStore(): Promise<RemoteRequestStore> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-badges-'));
  tempDirs.push(directory);
  const store = new RemoteRequestStore(path.join(directory, 'state.json'));
  await store.load();
  return store;
}

describe('/new from Telegram', () => {
  it('stamps the created chat with the Telegram origin', async () => {
    const store = await loadedStore();
    const createConversation = vi.fn(async () => ({ id: 'conversation-1' }));
    const context = {
      channel: new FakeRemoteChannel(),
      store,
      host: { createConversation } as unknown as ForgeHostFacade,
      workspaceId: 'ws',
      signal: new AbortController().signal,
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
      modelEntries: [],
      workspaceAliases: {},
    };

    await handleRemoteCommand(textEvent({ text: '/new' }), context, 'new-1');

    expect(createConversation).toHaveBeenCalledWith({ activate: false, originChannel: 'telegram' });
  });

  it('a create from the fake test transport carries no stamp', async () => {
    const store = await loadedStore();
    const createConversation = vi.fn(async () => ({ id: 'conversation-1' }));
    const context = {
      channel: new FakeRemoteChannel(),
      store,
      host: { createConversation } as unknown as ForgeHostFacade,
      workspaceId: 'ws',
      signal: new AbortController().signal,
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
      modelEntries: [],
      workspaceAliases: {},
    };

    await handleRemoteCommand(textEvent({ channel: 'fake', text: '/new' }), context, 'new-1');

    expect(createConversation).toHaveBeenCalledWith({ activate: false });
  });
});

describe('/chat picking an existing conversation', () => {
  it('restores instead of creating, so nothing is stamped', async () => {
    const store = await loadedStore();
    const createConversation = vi.fn(async () => ({ id: 'conversation-2' }));
    const restoreConversation = vi.fn(async (id: string) => ({
      id,
      title: 'Picked chat',
      activeModel: null,
      archived: false,
    }));
    const context = {
      channel: new FakeRemoteChannel(),
      store,
      host: {
        createConversation,
        restoreConversation,
        status: () => ({
          conversations: [{ id: 'conversation-1', title: 'Picked chat', updatedAt: 5 }],
          requestChains: [],
          streamingConversationIds: [],
        }),
      } as unknown as ForgeHostFacade,
      workspaceId: 'ws',
      signal: new AbortController().signal,
      inactivityTimeoutMinutes: 30,
      rateLimitPerMinute: 30,
      modelEntries: [],
      workspaceAliases: {},
    };

    await handleRemoteCommand(textEvent({ text: '/chat Picked chat' }), context, 'chat-1');

    expect(createConversation).not.toHaveBeenCalled();
    expect(restoreConversation).toHaveBeenCalledWith('conversation-1', { activate: false });
  });
});

describe('the first message with no binding', () => {
  it('stamps the opened chat when Telegram starts it', async () => {
    const store = await loadedStore();
    const createConversation = vi.fn(async () => ({ id: 'conversation-3' }));
    const deps = {
      channel: new FakeRemoteChannel(),
      store,
      host: { createConversation, queueIntent: vi.fn() },
      options: {
        workspaceId: 'ws',
        queueLimit: 5,
        attachmentsEnabled: false,
        acceptPdfAttachments: false,
      },
      isBusy: () => false,
      kickDrain: () => undefined,
    } as unknown as RemotePromptAdmissionDeps;

    await admitRemotePrompt(textEvent(), 'hello', 'dedup-1', deps);

    expect(createConversation).toHaveBeenCalledWith({ activate: false, originChannel: 'telegram' });
  });

  it('reuses an existing binding without stamping it', async () => {
    const store = await loadedStore();
    await store.setBinding({
      channel: 'telegram',
      chatId: 'chat',
      workspaceId: 'ws',
      conversationId: 'conversation-4',
    });
    const createConversation = vi.fn(async () => ({ id: 'conversation-5' }));
    const deps = {
      channel: new FakeRemoteChannel(),
      store,
      host: { createConversation, queueIntent: vi.fn() },
      options: {
        workspaceId: 'ws',
        queueLimit: 5,
        attachmentsEnabled: false,
        acceptPdfAttachments: false,
      },
      isBusy: () => false,
      kickDrain: () => undefined,
    } as unknown as RemotePromptAdmissionDeps;

    await admitRemotePrompt(textEvent(), 'hello', 'dedup-2', deps);

    expect(createConversation).not.toHaveBeenCalled();
  });
});

describe('a workspace hand-off arrival', () => {
  async function handoffStore(channel: 'telegram' | 'fake'): Promise<RemoteRequestStore> {
    const store = await loadedStore();
    await store.beginWorkspaceHandoff({
      channel,
      chatId: 'chat',
      sourceWorkspaceId: 'source',
      targetWorkspaceId: 'target',
      targetAlias: 'qwen',
    });
    return store;
  }

  function arrivalHost(conversations: Array<{ id: string; title: string; updatedAt: number }>) {
    const restoreConversation = vi.fn(async (id: string) => {
      const found = conversations.find((item) => item.id === id);
      if (!found) throw new Error('Forge: conversation could not be restored.');
      return { ...found, activeModel: null, archived: false };
    });
    const createConversation = vi.fn(async () => ({
      id: 'created',
      title: 'Untitled chat',
      activeModel: null,
      archived: false,
    }));
    const host = {
      status: () => ({
        conversations,
        requestChains: [],
        streamingConversationIds: [],
        pendingApproval: undefined,
      }),
      restoreConversation,
      createConversation,
    };
    return { host: host as unknown as ForgeHostFacade, restoreConversation, createConversation };
  }

  it('stamps a chat created for a Telegram arrival', async () => {
    const store = await handoffStore('telegram');
    const { host, createConversation } = arrivalHost([]);

    await resumeWorkspaceHandoffs(store, 'target', host);

    expect(createConversation).toHaveBeenCalledWith({ activate: false, originChannel: 'telegram' });
  });

  it('carries no stamp for the fake transport', async () => {
    const store = await handoffStore('fake');
    const { host, createConversation } = arrivalHost([]);

    await resumeWorkspaceHandoffs(store, 'target', host);

    expect(createConversation).toHaveBeenCalledWith({ activate: false });
  });

  it('does not stamp the existing chat the resume path reuses', async () => {
    const store = await handoffStore('telegram');
    const { host, restoreConversation, createConversation } = arrivalHost([
      { id: 'newest', title: 'Game build', updatedAt: 99 },
    ]);

    await resumeWorkspaceHandoffs(store, 'target', host);

    expect(restoreConversation).toHaveBeenCalledWith('newest', { activate: false });
    expect(createConversation).not.toHaveBeenCalled();
  });
});

describe('the facade chain carries the stamp to the chat record', () => {
  it('forwards originChannel to the creator', async () => {
    const conversation = {
      id: 'c1',
      title: 'Untitled chat',
      createdAt: 1,
      updatedAt: 2,
      messages: [],
    } as ConversationRuntime;
    const createConversation = vi.fn(() => conversation);
    const facade = new SidebarHostFacade({
      createConversation,
      capBlockers: () => [],
      getSessionActiveMs: () => 0,
    } as unknown as ConstructorParameters<typeof SidebarHostFacade>[0]);

    await facade.createConversation({ activate: false, originChannel: 'telegram' });

    expect(createConversation).toHaveBeenCalledWith({ activate: false, originChannel: 'telegram' });
  });

  it('the wiring stamps it on the record and persists the chat', async () => {
    const conversation = {
      id: 'c1',
      title: 'Untitled chat',
      createdAt: 1,
      updatedAt: 2,
      messages: [],
    } as ConversationRuntime;
    const persistSession = vi.fn();
    const postSessionSync = vi.fn();
    const deps = {
      runtime: {
        agentLoop: {
          getSessionActiveMs: () => 0,
          getClankerMode: () => false,
          setClankerMode: () => undefined,
          getStreamingIds: () => new Set<string>(),
          getModelDemandIds: () => new Set<string>(),
        },
        slashHandler: {},
        tabs: { create: () => conversation },
        send: { send: vi.fn() },
        requestChains: { status: () => [], markCancelling: () => undefined },
        budget: { resolvedSnapshot: () => ({ used: 0, max: 1 }) },
      },
      getSidebar: () => ({
        activeConversationId: 'c1',
        conversations: [conversation],
        history: [],
      }),
      pool: {},
      questions: {},
      notifications: {},
      persistConversation: vi.fn(),
      interrupt: async () => undefined,
      unloadModels: async () => undefined,
      restartModel: async () => undefined,
      workspaceRoot: undefined,
      getConfig: () => ({ approvals: { clanker_new_chats: false } }),
      persistSession,
      postSessionSync,
      postConversationNotice: vi.fn(),
      askAgent: vi.fn(),
    } as unknown as SidebarFacadeDeps;
    const facade = createSidebarHostFacade(deps);

    await facade.createConversation({ activate: false, originChannel: 'telegram' });

    expect(conversation.origin_channel).toBe('telegram');
    expect(persistSession).toHaveBeenCalled();
    expect(postSessionSync).toHaveBeenCalled();
  });

  it('a chat opened without the option is left unstamped', async () => {
    const conversation = {
      id: 'c2',
      title: 'Untitled chat',
      createdAt: 1,
      updatedAt: 2,
      messages: [],
    } as ConversationRuntime;
    const deps = {
      runtime: {
        agentLoop: {
          getSessionActiveMs: () => 0,
          getClankerMode: () => false,
          setClankerMode: () => undefined,
          getStreamingIds: () => new Set<string>(),
          getModelDemandIds: () => new Set<string>(),
        },
        slashHandler: {},
        tabs: { create: () => conversation },
        send: { send: vi.fn() },
        requestChains: { status: () => [], markCancelling: () => undefined },
        budget: { resolvedSnapshot: () => ({ used: 0, max: 1 }) },
      },
      getSidebar: () => ({
        activeConversationId: 'c2',
        conversations: [conversation],
        history: [],
      }),
      pool: {},
      questions: {},
      notifications: {},
      persistConversation: vi.fn(),
      interrupt: async () => undefined,
      unloadModels: async () => undefined,
      restartModel: async () => undefined,
      workspaceRoot: undefined,
      getConfig: () => ({ approvals: { clanker_new_chats: false } }),
      persistSession: vi.fn(),
      postSessionSync: vi.fn(),
      postConversationNotice: vi.fn(),
      askAgent: vi.fn(),
    } as unknown as SidebarFacadeDeps;
    const facade = createSidebarHostFacade(deps);

    await facade.createConversation({ activate: false });

    expect(conversation.origin_channel).toBeUndefined();
  });
});
