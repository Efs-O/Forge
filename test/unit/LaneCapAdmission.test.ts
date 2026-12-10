import { describe, expect, it, vi } from 'vitest';

import type { AgentSender } from '../../src/agentMesh/links/chatAgentLinks';
import type {
  InboundAgentSelection,
  InboundChatRoomCheck,
} from '../../src/agentMesh/links/inboundAgentRouting';
import type { BusPaths } from '../../src/agentMesh/bus/agentBus';
import type { InboxMessageOptions } from '../../src/agentMesh/bus/agentInbox';
import type { AgentRoutesDeps } from '../../src/backend/agentRoutesDeps';
import { admitInboundMessage } from '../../src/backend/agentInboundAdmission';
import { AgentRouteHttpError } from '../../src/backend/agentRouteFields';
import { capacityBlockers, type AgentBusCapacityHosts } from '../../src/vscode/agentBusCapacity';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';
import type { ForgeConfig } from '../../src/config/types';
import type { SharedModelSlots } from '../../src/backend/strataStatus';

/** The bus side of the per-model-server running-chat cap: the answer the route
 *  gives (409 with the exact sentence, nothing opened and nothing queued), and
 *  the pre-flight that produces it. */
const config = {
  active_model: 'df2',
  llama_server: { n_parallel: 4 },
  models: [
    {
      name: 'df2',
      provider: 'openai-compatible',
      endpoint: 'http://127.0.0.1:8091/v1',
      model: 'flash.gguf',
      unload_path: '/unload',
      n_parallel: 2,
    },
    {
      name: 'coder3060',
      provider: 'openai-compatible',
      endpoint: 'http://127.0.0.1:8094/v1',
      model: 'coder.gguf',
      unload_path: '/unload',
      n_parallel: 1,
    },
  ],
} as unknown as ForgeConfig;

const DF2_ORIGIN = 'http://127.0.0.1:8091';
const refusal =
  `The model server for df2 (${DF2_ORIGIN}) is already running 2 chats, ` +
  'as many as it serves at once (2): ' +
  '"Bug hunt" (aaaaaaaa), "Lane 1" (bbbbbbbb). ' +
  'Nothing was opened or queued; send again when one of them finishes.';

const runningIds = ['aaaaaaaa-1111-4111-8111-111111111111', 'bbbbbbbb-2222-4222-8222-222222222222'];

function capacityHosts(options: { blockers?: string[] } = {}): AgentBusCapacityHosts & {
  chatCapBlockers: ReturnType<typeof vi.fn>;
} {
  const chatCapBlockers = vi.fn(() => options.blockers ?? []);
  const facade = {
    chatCapBlockers,
    status: () => ({
      activeConversationId: 'aaaaaaaa-1111-4111-8111-111111111111',
      conversations: [
        {
          id: runningIds[0],
          title: 'Bug hunt',
          activeModel: 'df2',
          archived: false,
          updatedAt: 1,
        },
        {
          id: runningIds[1],
          title: 'Lane 1',
          activeModel: 'df2',
          archived: false,
          updatedAt: 2,
        },
        { id: 'idle-chat', title: 'Idle', activeModel: 'df2', archived: false, updatedAt: 3 },
        {
          id: 'coder-chat',
          title: 'Idle on the other engine',
          activeModel: 'coder3060',
          archived: false,
          updatedAt: 4,
        },
      ],
      requestChains: [],
      streamingConversationIds: runningIds,
      modelDemandConversationIds: runningIds,
    }),
  } as unknown as ForgeHostFacade;
  return {
    getFacade: () => facade,
    getConfig: () => config,
    readSlots: async (): Promise<SharedModelSlots | undefined> => undefined,
    chatCapBlockers,
  };
}

describe('the capacity pre-flight the bus asks', () => {
  it('refuses a third --new on a server that serves two, with the exact sentence', async () => {
    expect(
      await capacityBlockers(capacityHosts(), {
        activate: true,
        newChat: true,
        model: 'df2',
      }),
    ).toEqual([refusal]);
  });

  it('leaves room for a --new on another engine', async () => {
    expect(
      await capacityBlockers(capacityHosts(), {
        activate: true,
        newChat: true,
        model: 'coder3060',
      }),
    ).toEqual([]);
  });

  it('refuses a message to an idle chat at the cap', async () => {
    expect(await capacityBlockers(capacityHosts(), { targetConversationId: 'idle-chat' })).toEqual([
      refusal,
    ]);
  });

  it('lets a message to a chat that is already running through', async () => {
    expect(
      await capacityBlockers(capacityHosts(), { targetConversationId: runningIds[0] }),
    ).toEqual([]);
  });

  it('charges a --model switch to the server it names, not to the chat it pins', async () => {
    // df2 is full (2/2). The chat is idle and pinned to coder3060, but
    // `--model df2` switches it to df2 before the turn starts, so this is the
    // third chat on a full server and must be refused.
    expect(
      await capacityBlockers(capacityHosts(), {
        targetConversationId: 'coder-chat',
        model: 'df2',
      }),
    ).toEqual([refusal]);
  });

  it('leaves room for a --model switch onto a server that has it', async () => {
    // The other half: the chat pins df2 (full), but `--model coder3060` moves it
    // to an engine with room, so refusing here would be wrong.
    expect(
      await capacityBlockers(capacityHosts(), {
        targetConversationId: 'idle-chat',
        model: 'coder3060',
      }),
    ).toEqual([]);
  });

  it('says the tab-cap sentence, and asks the tab cap only for a --new', async () => {
    const hosts = capacityHosts({ blockers: ['7 running a turn'] });
    expect(await capacityBlockers(hosts, { activate: true, newChat: true })).toEqual([
      'Forge cannot open a new chat — 7 running a turn. Close or archive a chat in that window, then send again. This message was not queued.',
    ]);
    expect(hosts.chatCapBlockers).toHaveBeenCalledWith({ activate: true });
    hosts.chatCapBlockers.mockClear();
    await capacityBlockers(hosts, { targetConversationId: 'idle-chat' });
    expect(hosts.chatCapBlockers).not.toHaveBeenCalled();
  });
});

const sender: AgentSender = { kind: 'claude', sessionId: '00000000-0000-4000-8000-000000000001' };
const routed = {
  conversationId: 'idle-chat',
  title: 'an idle chat',
  sender: { ...sender, title: 'Claude session aaf2' },
  link: {
    ...sender,
    cwd: '/workspace',
    title: 'Claude session aaf2',
    linkedAt: 1,
    lastUsedAt: 1,
    origin: 'first-inbound' as const,
  },
};

/** The routing as the real `resolveInboundAgentTarget` behaves: it asks the room
 *  check for the chat it has settled on, before it creates, restores, links or
 *  persists anything. `InboundAgentRouting.test.ts` proves that order against
 *  the real routing; this file proves the refusal reaches the sender as a 409. */
function fixture(conversationId = 'idle-chat') {
  const accept = vi.fn(() => undefined);
  const resolveInboundAgent = vi.fn(
    async (
      _sender: AgentSender,
      selection: InboundAgentSelection,
      requireRoom?: InboundChatRoomCheck,
    ) => {
      await requireRoom?.(selection.newChat ? { newChat: true } : { conversationId });
      return { ...routed, conversationId };
    },
  );
  const chatCapBlockers = vi.fn(async () => [refusal]);
  const deps = {
    paths: () => ({ root: '/bus' }) as BusPaths,
    inbox: { accept, cancel: () => 0, release: () => true },
    workspaceRoot: '/workspace',
    pendingReplies: { create: () => ({ exchangeId: 'exchange-1' }) },
    resolveInboundAgent,
    armBusChat: vi.fn(),
    dropRecoveryReplyRoute: vi.fn(),
    chatCapBlockers,
  } as unknown as AgentRoutesDeps;
  return { deps, resolveInboundAgent, accept, chatCapBlockers };
}

function admit(deps: AgentRoutesDeps, messageOptions: InboxMessageOptions) {
  return admitInboundMessage({ from: 'claude', sender, messageOptions, deps });
}

describe('the running-chat cap on the bus', () => {
  it('refuses --new at the cap with 409 and the exact text, before opening a chat', async () => {
    const state = fixture();
    const admitted = admit(state.deps, { newChat: true, from: 'claude' });
    await expect(admitted).rejects.toBeInstanceOf(AgentRouteHttpError);
    await expect(admitted).rejects.toMatchObject({ status: 409, message: refusal });
    // Nothing was queued, and the routing was asked before it committed: the
    // real routing refuses there without creating, restoring or linking
    // (`InboundAgentRouting.test.ts`), which is what makes the sentence true.
    expect(state.accept).not.toHaveBeenCalled();
    expect(state.chatCapBlockers).toHaveBeenCalledWith({ activate: true, newChat: true });
  });

  it('forwards --model with a targeted chat on the unlinked path as well', async () => {
    const chatCapBlockers = vi.fn(async () => []);
    const deps = {
      paths: () => ({ root: '/bus' }) as BusPaths,
      inbox: { accept: () => undefined, cancel: () => 0, release: () => true },
      workspaceRoot: '/workspace',
      resolveChatTarget: () => ({
        ok: true as const,
        conversationId: 'coder-chat',
        title: 'Idle on the other engine',
      }),
      chatCapBlockers,
    } as unknown as AgentRoutesDeps;
    await admitInboundMessage({
      from: 'codex',
      messageOptions: { from: 'codex', model: 'df2' },
      deps,
    });
    expect(chatCapBlockers).toHaveBeenCalledWith({
      targetConversationId: 'coder-chat',
      model: 'df2',
    });
  });

  it('hands the routing the room check, so the refusal lands before it commits to a chat', async () => {
    const state = fixture();
    await expect(admit(state.deps, { from: 'claude' })).rejects.toMatchObject({
      status: 409,
      message: refusal,
    });
    expect(state.resolveInboundAgent).toHaveBeenCalledTimes(1);
    expect(state.chatCapBlockers).toHaveBeenCalledWith({ targetConversationId: 'idle-chat' });
    expect(state.accept).not.toHaveBeenCalled();
  });

  it('forwards --model with the target, so the switch is charged the server it names', async () => {
    const state = fixture('coder-chat');
    state.chatCapBlockers.mockImplementation(async () => []);
    await expect(admit(state.deps, { from: 'claude', model: 'df2' })).resolves.toMatchObject({
      target: { conversationId: 'coder-chat' },
    });
    expect(state.chatCapBlockers).toHaveBeenCalledWith({
      targetConversationId: 'coder-chat',
      model: 'df2',
    });
  });

  it('refuses a message to an idle chat at the cap', async () => {
    const state = fixture();
    await expect(admit(state.deps, { from: 'claude' })).rejects.toMatchObject({
      status: 409,
      message: refusal,
    });
    expect(state.accept).not.toHaveBeenCalled();
  });

  it('lets a message to an already running chat through', async () => {
    const state = fixture(runningIds[0]);
    state.chatCapBlockers.mockImplementation(async () => []);
    await expect(admit(state.deps, { from: 'claude' })).resolves.toMatchObject({
      target: { conversationId: runningIds[0] },
    });
  });

  it('admits --new while the server leaves room', async () => {
    const state = fixture();
    state.chatCapBlockers.mockImplementation(async () => []);
    await expect(admit(state.deps, { newChat: true, from: 'claude' })).resolves.toMatchObject({
      target: { conversationId: 'idle-chat' },
    });
  });
});
