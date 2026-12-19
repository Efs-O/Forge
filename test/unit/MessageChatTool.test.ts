import { describe, expect, it, vi } from 'vitest';
import type { ForgeConversationSummary, ForgeHostStatus } from '../../src/sidebar/ForgeHostFacade';
import type { ChatMessageDelivery } from '../../src/sidebar/backgroundExitNotice';
import { makeMessageChatTool, type MessageChatSidebar } from '../../src/tools/messageChatTool';
import type { ToolHandlerContext } from '../../src/tools/ToolRegistry';
import type { ForgeConfig } from '../../src/config/types';
import { unattendedConversations } from '../../src/chat/unattendedConversations';
import { notifyConversationSettled } from '../../src/chat/workerChatWake';
import {
  testConversationRuntime,
  testConversationSummary,
  testHostStatus,
  testMessageChatHostFacade,
} from '../support/hostFacadeFixtures';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function conversation(
  id: string,
  title: string,
  activeModel: string | null = 'strata-flash',
  archived = false,
): ForgeConversationSummary {
  return testConversationSummary({
    id,
    title,
    activeModel,
    archived,
  });
}

function hostStatus(
  options: {
    activeConversationId?: string;
    running?: string[];
    archived?: boolean;
  } = {},
): ForgeHostStatus {
  return testHostStatus({
    activeConversationId: options.activeConversationId ?? 'sender',
    conversations: [
      conversation('sender', 'Sender'),
      conversation('running', 'Bug hunt'),
      conversation('idle', 'Release notes', null),
      ...(options.archived ? [conversation('archived', 'Old notes', null, true)] : []),
    ],
    requestChains: [],
    streamingConversationIds: options.running ?? [],
    // A streaming chat has model demand unless it is parked on a question, and
    // the running-chat cap counts demand, not streaming.
    modelDemandConversationIds: options.running ?? [],
  });
}

type DeliverMock = ReturnType<
  typeof vi.fn<
    (
      text: string,
      id: string,
      steer?: boolean,
      unattended?: { job?: { jobId: string; jobName: string } },
    ) => Promise<ChatMessageDelivery>
  >
>;

/** Mirrors the router: a busy (streaming or reserved) chat takes a tell, an idle one a turn. */
function makeSidebar(status: ForgeHostStatus) {
  const emitHostActivity = vi.fn();
  const createConversation = vi.fn(async () => conversation('new-chat', 'Untitled chat'));
  const setConversationModel = vi.fn(async (_id: string, _model: string | null) => {});
  const applyAutoTitle = vi.fn(() => false);
  const recentExchanges = vi.fn((_id: string, _limit: number) => []);
  const deliverChatMessage: DeliverMock = vi.fn((_text: string, id: string, _steer?: boolean) =>
    Promise.resolve<ChatMessageDelivery>(
      status.streamingConversationIds.includes(id) ||
        status.requestChains.some((chain) => chain.conversationId === id)
        ? { kind: 'tell' }
        : { kind: 'turn' },
    ),
  );
  return {
    getHostFacade: () =>
      testMessageChatHostFacade({
        status: () => status,
        emitHostActivity,
        chatCapBlockers: vi.fn(() => []),
        createConversation,
        setConversationModel,
        applyAutoTitle,
        recentExchanges,
        clankerMode: () => false,
      }),
    emitHostActivity,
    createConversation,
    setConversationModel,
    applyAutoTitle,
    recentExchanges,
    deliverChatMessage,
  } satisfies MessageChatSidebar & {
    deliverChatMessage: DeliverMock;
    emitHostActivity: typeof emitHostActivity;
    createConversation: typeof createConversation;
    setConversationModel: typeof setConversationModel;
    applyAutoTitle: typeof applyAutoTitle;
    recentExchanges: typeof recentExchanges;
  };
}

function context(conversationId = 'sender'): ToolHandlerContext {
  return { beforeMutate: vi.fn(), conversationId };
}

function makeTool(status = hostStatus(), now?: () => number) {
  const sidebar = makeSidebar(status);
  const tool = makeMessageChatTool({ getSidebar: () => sidebar, ...(now ? { now } : {}) });
  return { tool, sidebar };
}

describe('message_chat tool contract and handler', () => {
  it('routes a board wake to localSend for a chat in this window', async () => {
    const { tool, sidebar } = makeTool();
    await tool.boardWake('idle', 'New board post.', 'sender');
    expect(sidebar.deliverChatMessage).toHaveBeenCalledTimes(1);
    expect(sidebar.deliverChatMessage.mock.calls[0]?.[0]).toContain('New board post.');
    expect(sidebar.deliverChatMessage.mock.calls[0]?.[1]).toBe('idle');
  });

  it('keeps the closed-chat hint and accepts the turn abort signal on board wakes', async () => {
    const { tool, sidebar } = makeTool(hostStatus({ archived: true }));
    const controller = new AbortController();
    const result = await tool.boardWake('archived', 'Wake text', 'sender', controller.signal);
    expect(result).toContain('That chat is closed; `view` can still read it.');
    expect(sidebar.deliverChatMessage).not.toHaveBeenCalled();
  });

  it('is advertised with the bus off, because in-window chat work needs no bus', () => {
    // 2026-12-01 (AGENT_HANDOFF_SIMPLIFY_PLAN.md A3/A4): `list`, `view`, `send`,
    // `steer` and `new` all reach a chat in THIS window, and none of them touches
    // the bus. Only a `window` name or another window's chat id does, and those
    // keep their own bus refusal (`messageChatPeers.ts:351`, pinned below).
    const sidebar = makeSidebar(hostStatus());
    const noConfig = makeMessageChatTool({ getSidebar: () => sidebar });
    expect(noConfig.advertise?.()).toBe(true);
    const off = makeMessageChatTool({
      getSidebar: () => sidebar,
      getConfig: () => ({ agent_bus: { enabled: false } }) as ForgeConfig,
    });
    expect(off.advertise?.()).toBe(true);
    const on = makeMessageChatTool({
      getSidebar: () => sidebar,
      getConfig: () => ({ agent_bus: { enabled: true } }) as ForgeConfig,
    });
    expect(on.advertise?.()).toBe(true);
  });

  it('passes its job mark to local send and new deliveries', async () => {
    const sidebar = makeSidebar(hostStatus());
    const tool = makeMessageChatTool({
      getSidebar: () => sidebar,
      getConfig: () => ({ permissions: { chats: { new_chat: true } } }) as ForgeConfig,
    });
    const marker = unattendedConversations.mark('sender', {
      jobId: 'nightly-job',
      jobName: 'Nightly review',
    });
    try {
      await tool.handler({ action: 'send', to: 'idle', message: 'Review this.' }, context());
      expect(sidebar.deliverChatMessage.mock.calls[0]?.[3]).toEqual({
        job: { jobId: 'nightly-job', jobName: 'Nightly review' },
      });

      // C3: an unattended `new` now waits for the worker's first turn, so the fake
      // settles the chat it opened. The answer text is not what this case is about.
      sidebar.deliverChatMessage.mockImplementation(async (_text: string, id: string) => {
        if (id === 'new-chat')
          void notifyConversationSettled('new-chat', { kind: 'completed', finalText: 'done' });
        return { kind: 'turn' } as ChatMessageDelivery;
      });
      await tool.handler({ action: 'new', message: 'Start here.' }, context());
      expect(sidebar.deliverChatMessage.mock.calls[1]?.[3]).toEqual({
        job: { jobId: 'nightly-job', jobName: 'Nightly review' },
      });
    } finally {
      marker.dispose();
    }
  });

  it('advertises the exact strict schema and rejects extra keys', async () => {
    const { tool } = makeTool();
    expect(tool.definition.function.parameters).toEqual({
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'send', 'view'],
          description:
            'What to do: list | send | view. It defaults to `send` when a `message` is given; `new` and `steer` must be said.',
        },
        to: {
          type: 'string',
          maxLength: 200,
          description:
            'Another chat only: its chat id, its #N tab number from list, or words from its title — never this chat. A chat in another window takes its id or a unique prefix of 8 or more characters. A closed chat must be read with action: view.',
        },
        message: {
          type: 'string',
          minLength: 1,
          maxLength: 16000,
          description:
            "Write it as you would to a coworker: first person, call the other chat 'you', no formalities, no reports about yourself in the third person. At most 16,000 characters; send a longer message in parts.",
        },
      },
      required: [],
      additionalProperties: false,
    });
    const props = tool.definition.function.parameters['properties'];
    if (!isRecord(props) || !isRecord(props['to'])) throw new Error('expected to property');
    const toDescription = props['to']['description'];
    expect(toDescription).toContain('chat id');
    expect(toDescription).toContain('#N tab number from list');
    expect(toDescription).toContain('words from its title');
    expect(toDescription).toContain('never this chat');
    expect(toDescription).toContain('closed chat must be read with action: view');
    expect((tool.definition.function as { description: string }).description).toContain(
      '`list`: show every chat in every window, open ones first.',
    );
    // `action` is no longer required, and the description says what replaces it,
    // so the model is not asked to guess why a message-only call worked.
    expect((tool.definition.function as { description: string }).description).toContain(
      '`action` defaults to `send` when a `message` is given',
    );
    await expect(tool.handler({ action: 'list', extra: true }, context())).rejects.toThrow();
  });

  it('refuses an oversize message by counting its parts, not by saying shorten it', async () => {
    const { tool, sidebar } = makeTool(hostStatus({ running: ['running'] }));
    const message = 'x'.repeat(16_500);
    await expect(
      tool.handler({ action: 'send', to: 'running', message }, context()),
    ).rejects.toThrow(
      'message_chat message is 16500 characters; the limit is 16000. Send it as 2 messages.',
    );
    // Refused before anything was routed, so a refused retry costs nothing.
    expect(sidebar.deliverChatMessage).not.toHaveBeenCalled();
  });

  it('accepts a message the old 4,000 cap refused', async () => {
    const { tool, sidebar } = makeTool(hostStatus({ running: ['running'] }));
    const message = 'x'.repeat(15_000);
    expect(message.length).toBeGreaterThan(4000);
    const result = String(
      await tool.handler({ action: 'send', to: 'running', message }, context()),
    );
    expect(result).toContain('Queued for #2 "Bug hunt" (running)');
    expect(sidebar.deliverChatMessage).toHaveBeenCalledTimes(1);
  });

  it('a message with no action is delivered as send, and the result says so', async () => {
    const { tool, sidebar } = makeTool(hostStatus({ running: ['running'] }));
    const result = String(await tool.handler({ to: '#2', message: 'Lane 5 here.' }, context()));
    expect(sidebar.deliverChatMessage).toHaveBeenCalledTimes(1);
    expect(sidebar.createConversation).not.toHaveBeenCalled();
    expect(result).toContain('Queued for #2 "Bug hunt" (running)');
    expect(result).toContain('No `action` was given, so `send` was used.');
  });

  it('a message with no action still counts against the send caps', async () => {
    // The inference must not be a way to send more than the tool allows: an
    // inferred send is recorded in the window exactly as an explicit one, so the
    // sixth idle wake is the last one and the seventh is refused.
    const { tool } = makeTool();
    const results: string[] = [];
    for (let index = 0; index < 21; index += 1) {
      results.push(
        String(await tool.handler({ to: 'idle', message: `wake ${index + 1}` }, context())),
      );
    }
    expect(results.slice(0, 20).every((result) => result.includes('a turn started there'))).toBe(
      true,
    );
    expect(results[20]).toContain('20-idle-chat-wake-per-30-min limit');
    expect(results[20]).toContain('No `action` was given, so `send` was used.');
  });

  it('a call with neither action nor message is refused, naming the actions', async () => {
    const { tool, sidebar } = makeTool();
    // Thrown, as the missing-`action` ZodError was before: `ToolDispatch` prefixes
    // `Error:` and counts the failure, so the streak that can strip a model's
    // tools still sees this call as one.
    let refusal = '';
    try {
      await tool.handler({}, context());
    } catch (error) {
      refusal = (error as Error).message;
    }
    expect(refusal).toContain('message_chat needs `action`');
    // `new` and `steer` are both in the list on a fresh config: `chats.new_chat`
    // and `chats.steer` default true (`CLI_CI_HOLD_RULE_PLAN.md` item 6 — a hold
    // before a heavy gate has to be able to stop the running turn).
    expect(refusal).toContain('(one of: list, send, view, new, steer)');
    expect(sidebar.deliverChatMessage).not.toHaveBeenCalled();
    expect(sidebar.createConversation).not.toHaveBeenCalled();
  });

  it('never infers new or steer, even when both are enabled', async () => {
    const status = hostStatus({ running: ['running'] });
    const sidebar = makeSidebar(status);
    const config = {
      permissions: { chats: { new_chat: true, steer: true } },
    } as ForgeConfig;
    const tool = makeMessageChatTool({ getSidebar: () => sidebar, getConfig: () => config });
    // The advertised enum now offers four actions; a bare message still goes to
    // the send path, because `new` would create a chat and `steer` would
    // interrupt one, and neither is what a message-only call asked for.
    const described = tool.describe!();
    const advertisedActions = (
      described.function.parameters.properties as { action: { enum: string[] } }
    ).action.enum;
    expect(advertisedActions).toEqual(['list', 'send', 'view', 'new', 'steer']);
    const result = String(await tool.handler({ to: '#2', message: 'Lane 5 here.' }, context()));
    expect(sidebar.createConversation).not.toHaveBeenCalled();
    expect(sidebar.deliverChatMessage).toHaveBeenCalledTimes(1);
    expect(result).toContain('Queued for #2');
    expect(result).toContain('No `action` was given, so `send` was used.');
    // An explicit `new` is still `new`: the inference did not swallow the action
    // that creates a chat, and its result does not claim it was inferred.
    const created = String(await tool.handler({ action: 'new', message: 'hi' }, context()));
    expect(sidebar.createConversation).toHaveBeenCalledTimes(1);
    expect(created).not.toContain('No `action` was given');
  });

  it('refuses a field that belongs to another action, whichever one was asked for', async () => {
    const { tool } = makeTool();
    // `window` says which window a `new` should open its chat in. Every other
    // action aims at a chat that already exists, and a chat is addressed by its
    // id wherever it lives — so a `window` there is a second answer to a
    // question `to` has already answered, and a model that meant one and typed
    // the other would silently act on this window instead.
    for (const action of ['send', 'view', 'list']) {
      await expect(
        tool.handler({ action, message: 'x', to: '#2', window: 'repo-b' }, context()),
      ).rejects.toThrow('window is only for new');
    }
    await expect(tool.handler({ action: 'list', model: 'alpha' }, context())).rejects.toThrow(
      'model is only for new',
    );
  });

  it('lists open chats in tab order, marks the caller and rejects ignored fields', async () => {
    const { tool } = makeTool(hostStatus({ archived: true }));
    const result = await tool.handler({ action: 'list' }, context());
    if (typeof result !== 'string') throw new Error('expected string result');
    expect(result).toContain('Chats in this window (you are #1):');
    expect(result).toContain('#1 · Sender · idle · strata-flash · id sender ← you');
    expect(result).toContain('#2 · Bug hunt · idle · strata-flash · id running');
    expect(result).toContain('#3 · Release notes · idle · id idle');
    expect(result).not.toContain('Old notes');
    expect(result.indexOf('#1 · Sender')).toBeLessThan(result.indexOf('#2 · Bug hunt'));
    const refused = await tool.handler({ action: 'list', message: 'ignored' }, context());
    expect(refused).toContain('does not take `to` or `message`');
    expect(refused).toContain('send:');
    const targetRefused = await tool.handler({ action: 'list', to: '#2' }, context());
    expect(targetRefused).toContain('does not take `to` or `message`');
  });

  it('keeps tab numbers tied to send targets across a full list', async () => {
    const status: ForgeHostStatus = testHostStatus({
      activeConversationId: 'chat-11',
      conversations: Array.from({ length: 11 }, (_unused, index) =>
        conversation(`chat-${index + 1}`, `Chat ${index + 1}`),
      ),
      requestChains: [],
      streamingConversationIds: [],
    });
    const sidebar = makeSidebar(status);
    const tool = makeMessageChatTool({ getSidebar: () => sidebar });

    const listed = String(await tool.handler({ action: 'list' }, context('chat-11')));
    expect(listed).toContain('Chats in this window (you are #11):');
    expect(listed).toContain('#9 · Chat 9 · idle · strata-flash · id chat-9');
    expect(listed).toContain('#11 · Chat 11 · idle · strata-flash · id chat-11 ← you');
    expect(listed).not.toContain('not shown');

    await tool.handler(
      { action: 'send', to: '#9', message: 'Reach chat nine.' },
      context('chat-11'),
    );
    expect(sidebar.deliverChatMessage.mock.calls[0]?.[1]).toBe('chat-9');
  });

  it('keeps `list` byte-identical when there is nobody else to talk to', async () => {
    const { tool } = makeTool();
    const plain = await tool.handler({ action: 'list' }, context());
    // Bus off here: the peer branch never runs.
    expect(plain).not.toContain('Other windows');
    // Bus on, no peers: the same bytes, because an empty section is no section.
    const noPeers = await makeMessageChatTool({
      getSidebar: () => makeSidebar(hostStatus()),
      getPeerContext: () => ({ busRoot: 'x', windowId: 'self', workspaceRoot: 'N:/repo' }),
      discoverPeers: async () => ({ peers: [], unreachable: [] }),
    }).handler({ action: 'list' }, context());
    expect(noPeers).toBe(plain);
  });

  /** One peer window on a port nothing serves, holding two chats (one running,
   *  one closed), plus a window that was listed but is not reachable. A send to
   *  one of its chats reaches for that port and comes back refused. */
  function makeToolWithPeers() {
    const sidebar = makeSidebar(hostStatus());
    const tool = makeMessageChatTool({
      getSidebar: () => sidebar,
      getPeerContext: () => ({ busRoot: 'x', windowId: 'self', workspaceRoot: 'N:/repo' }),
      discoverPeers: async () => ({
        peers: [
          {
            windowId: 'peer-1',
            url: 'http://127.0.0.1:1',
            token: 't',
            workspace: 'N:/other',
            models: ['alpha'],
            chats: [
              {
                id: 'ffff1111-2222-4333-8444-555566667777',
                title: 'Worker',
                running: true,
                closed: false,
                awaitingApproval: false,
                modelDemand: true,
              },
              {
                id: 'peer-chat-2',
                title: 'Old run',
                running: false,
                closed: true,
                awaitingApproval: false,
                modelDemand: false,
              },
            ],
          },
        ],
        unreachable: [{ windowId: 'peer-2', url: 'http://127.0.0.1:2', reason: 'not serving' }],
      }),
    });
    return { tool, sidebar };
  }

  it("lists another window's chats and says how to address them", async () => {
    const { tool } = makeToolWithPeers();
    const list = String(await tool.handler({ action: 'list' }, context()));
    expect(list).toContain('Other windows:');
    expect(list).toContain('other (N:/other) — 2 chat(s):');
    expect(list).toContain('Worker · running · id ffff1111-2222-4333-8444-555566667777');
    expect(list).toContain('Old run · closed · id peer-chat-2');
    expect(list).toContain('Not reachable: peer-2 (not serving)');
    expect(list).toContain('`#N` is this window only');
  });

  it('hands a full chat id to the window that holds it, and reports what that window said', async () => {
    const { tool, sidebar } = makeToolWithPeers();
    const refused = String(
      await tool.handler(
        { action: 'send', to: 'ffff1111-2222-4333-8444-555566667777', message: 'hi' },
        context(),
      ),
    );
    // No longer the local "no chat matches" refusal: the send went to the window
    // that holds the chat, and that window is not serving on this port.
    expect(refused).not.toContain('No open chat matches');
    expect(refused).toContain('"Worker" in N:/other did not accept the message');
    expect(refused).toContain('Nothing was queued and no counter was used');
    // And the local sidebar was never asked to route it.
    expect(sidebar.deliverChatMessage).not.toHaveBeenCalled();
  });

  it('names the switch that would let this window ask, when the bus is off here', async () => {
    const tool = makeMessageChatTool({
      getSidebar: () => makeSidebar(hostStatus()),
      getPeerContext: () => undefined,
    });
    const refused = String(
      await tool.handler(
        { action: 'send', to: 'ffff1111-2222-4333-8444-555566667777', message: 'hi' },
        context(),
      ),
    );
    expect(refused).toContain('No open chat matches');
    expect(refused).toContain('agent_bus.enabled: true');
  });

  it('includes the malformed id explanation in the complete listed refusal', async () => {
    const { tool } = makeTool();
    await expect(
      tool.handler(
        { action: 'send', to: '5883b8-6b42-4e7f-b77d-175aae1256ff', message: 'hi' },
        context(),
      ),
    ).resolves.toBe(
      'Error: No open chat matches "5883b8-6b42-4e7f-b77d-175aae1256ff": it looks like a chat id but is not one (a chat id is 8-4-4-4-12 hex digits, like 588357b8-6b42-4e7f-b77d-175aae1256ff). Copy the id exactly from the list below, or use the tab number (#N).\n' +
        'No other Forge window can be reached from here: set `agent_bus.enabled: true` in .forge/config.yaml of both windows, or run this chat in the window that holds the chat.\n\n' +
        'Chats in this window (you are #1):\n' +
        '#1 · Sender · idle · strata-flash · id sender ← you\n' +
        '#2 · Bug hunt · idle · strata-flash · id running\n' +
        '#3 · Release notes · idle · id idle\n' +
        'send: {"action":"send","to":"#2","message":"…"} — or omit "to" to reach the only other running chat.',
    );
  });

  it('reads a closed chat with `view` and marks the read closed', async () => {
    const { tool, sidebar } = makeTool(hostStatus({ archived: true }));
    const view = await tool.handler({ action: 'view', to: 'Old notes' }, context());
    expect(view).toContain('View of "Old notes" (id archived, closed):');
    expect(view).toContain('No answers in this chat yet.');
    expect(sidebar.recentExchanges).toHaveBeenCalledWith('archived', 11);
    expect(sidebar.deliverChatMessage).not.toHaveBeenCalled();
    // Reading a closed chat does not reopen it or wake it.
    expect(sidebar.createConversation).not.toHaveBeenCalled();
  });

  it('tells a sender a closed chat is still readable, and never delivers to it', async () => {
    const { tool, sidebar } = makeTool(hostStatus({ archived: true }));
    const result = await tool.handler(
      { action: 'send', to: 'archived', message: 'Report back.' },
      context(),
    );
    expect(result).toContain('No open chat matches');
    expect(result).toContain('That chat is closed; `view` can still read it.');
    expect(sidebar.deliverChatMessage).not.toHaveBeenCalled();
    expect(sidebar.emitHostActivity).not.toHaveBeenCalled();
  });

  it('routes a running-chat message visibly through the router with the sender header', async () => {
    const { tool, sidebar } = makeTool(hostStatus({ running: ['running'] }));
    const result = await tool.handler(
      { action: 'send', to: '#2', message: 'The parser test is ready.' },
      context(),
    );
    expect(sidebar.deliverChatMessage).toHaveBeenCalledTimes(1);
    const [delivered, targetId] = sidebar.deliverChatMessage.mock.calls[0] as [string, string];
    expect(targetId).toBe('running');
    expect(delivered).toBe(
      '📨 Message from Sender (id sender):\n' +
        'The parser test is ready.\n\n' +
        '(Reply with message_chat to "sender" if you need to; no need to just acknowledge.)',
    );
    expect(result).toBe(
      'Queued for #2 "Bug hunt" (running): not processed yet; it will be read at a tool round or in a follow-up turn.',
    );
  });

  it('routes an idle target by id without changing the active chat', async () => {
    const status = hostStatus();
    const { tool, sidebar } = makeTool(status);
    const result = await tool.handler(
      { action: 'send', to: 'idle', message: 'Please review the release notes.' },
      context(),
    );
    expect(sidebar.deliverChatMessage).toHaveBeenCalledWith(
      expect.stringContaining('📨 Message from Sender (id sender):'),
      'idle',
    );
    expect(status.activeConversationId).toBe('sender');
    expect(result).toBe('Delivered to #3 "Release notes" (idle): a turn started there.');
  });

  it('emits target and sender prompt activity for a tell with the clipped message body', async () => {
    const { tool, sidebar } = makeTool(hostStatus({ running: ['running'] }));
    const body = 'x'.repeat(501);
    await tool.handler({ action: 'send', to: '#2', message: body }, context());
    expect(sidebar.emitHostActivity.mock.calls).toEqual([
      [
        {
          kind: 'prompt',
          conversationId: 'running',
          text: `📨 Sender → this chat\n${'x'.repeat(499)}…`,
        },
      ],
      [
        {
          kind: 'prompt',
          conversationId: 'sender',
          text: `📤 this chat → Bug hunt  (busy · queued, not processed yet)\n${'x'.repeat(499)}…`,
        },
      ],
    ]);
  });

  it('uses the delivery outcome in the sender activity line', async () => {
    const { tool, sidebar } = makeTool();
    sidebar.deliverChatMessage.mockResolvedValue({ kind: 'turn' });
    await tool.handler({ action: 'send', to: 'idle', message: 'Please review.' }, context());
    expect(sidebar.emitHostActivity.mock.calls).toEqual([
      [{ kind: 'prompt', conversationId: 'idle', text: '📨 Sender → this chat\nPlease review.' }],
      [
        {
          kind: 'prompt',
          conversationId: 'sender',
          text: '📤 this chat → Release notes  (idle · started a turn)\nPlease review.',
        },
      ],
    ]);
  });

  it('uses plain quotes in model-facing result titles and mirror lines', async () => {
    const status = hostStatus({ running: ['running'] });
    status.conversations[0]!.title = 'Sender "one"';
    status.conversations[1]!.title = 'Bug "hunt"';
    const { tool, sidebar } = makeTool(status);
    const result = await tool.handler(
      { action: 'send', to: 'running', message: 'Use plain quotes.' },
      context(),
    );
    const [delivered] = sidebar.deliverChatMessage.mock.calls[0]!;

    expect(result).toBe(
      'Queued for #2 "Bug \'hunt\'" (running): not processed yet; it will be read at a tool round or in a follow-up turn.',
    );
    expect(sidebar.emitHostActivity.mock.calls).toEqual([
      [
        {
          kind: 'prompt',
          conversationId: 'running',
          text: '📨 Sender "one" → this chat\nUse plain quotes.',
        },
      ],
      [
        {
          kind: 'prompt',
          conversationId: 'sender',
          text: '📤 this chat → Bug "hunt"  (busy · queued, not processed yet)\nUse plain quotes.',
        },
      ],
    ]);
    const emittedText = sidebar.emitHostActivity.mock.calls.map((call) => call[0].text);
    expect([result, delivered, ...emittedText].some((text) => text.includes('\\"'))).toBe(false);
  });

  it('does not emit activity for a refused delivery', async () => {
    const { tool, sidebar } = makeTool();
    sidebar.deliverChatMessage.mockResolvedValue({ kind: 'refused', error: 'not available' });
    await tool.handler({ action: 'send', to: 'idle', message: 'hello' }, context());
    expect(sidebar.emitHostActivity).not.toHaveBeenCalled();
  });

  it('emits activity for an unconfirmed delivery timeout', async () => {
    vi.useFakeTimers();
    try {
      const { tool, sidebar } = makeTool();
      sidebar.deliverChatMessage.mockReturnValue(new Promise<ChatMessageDelivery>(() => {}));
      const pending = tool.handler(
        { action: 'send', to: 'idle', message: 'Please review.' },
        context(),
      );
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(pending).resolves.toContain('had not started after 20 s');
      expect(sidebar.emitHostActivity.mock.calls).toEqual([
        [{ kind: 'prompt', conversationId: 'idle', text: '📨 Sender → this chat\nPlease review.' }],
        [
          {
            kind: 'prompt',
            conversationId: 'sender',
            text: '📤 this chat → Release notes  (not confirmed yet)\nPlease review.',
          },
        ],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still returns successful delivery text when host activity is absent or throws', async () => {
    const absentSidebar = makeSidebar(hostStatus({ running: ['running'] }));
    absentSidebar.getHostFacade = () =>
      testMessageChatHostFacade({ status: () => hostStatus({ running: ['running'] }) });
    const absentTool = makeMessageChatTool({ getSidebar: () => absentSidebar });
    await expect(
      absentTool.handler({ action: 'send', to: 'running', message: 'hello' }, context()),
    ).resolves.toBe(
      'Queued for #2 "Bug hunt" (running): not processed yet; it will be read at a tool round or in a follow-up turn.',
    );

    const throwing = makeSidebar(hostStatus({ running: ['running'] }));
    throwing.emitHostActivity.mockImplementation(() => {
      throw new Error('activity listener failed');
    });
    const throwingTool = makeMessageChatTool({ getSidebar: () => throwing });
    await expect(
      throwingTool.handler({ action: 'send', to: 'running', message: 'hello' }, context()),
    ).resolves.toBe(
      'Queued for #2 "Bug hunt" (running): not processed yet; it will be read at a tool round or in a follow-up turn.',
    );
  });

  it('treats a reserved target as running and still routes through the shared prompt router', async () => {
    const status = hostStatus();
    status.requestChains = [
      { conversationId: 'running', userIntentEpoch: 1, stage: 'reserved', managed: false },
    ];
    const { tool, sidebar } = makeTool(status);
    const result = await tool.handler(
      { action: 'send', to: 'Bug hunt', message: 'The build is ready.' },
      context(),
    );
    expect(sidebar.deliverChatMessage).toHaveBeenCalledWith(expect.any(String), 'running');
    expect(result).toContain(
      '(running): not processed yet; it will be read at a tool round or in a follow-up turn.',
    );
  });

  it('returns actionable list lines for missing message and unresolved references', async () => {
    const { tool } = makeTool();
    const missing = await tool.handler({ action: 'send' }, context());
    expect(missing).toContain('Pass `message` with the text to deliver.');
    expect(missing).toContain('Chats in this window');
    const unresolved = await tool.handler(
      { action: 'send', to: 'missing chat', message: 'hello' },
      context(),
    );
    expect(unresolved).toContain('No open chat matches');
    expect(unresolved).toContain('#2 · Bug hunt');
    expect(unresolved).toContain('#3 · Release notes');
    expect(unresolved).toContain('#1 · Sender');
    expect(unresolved).toMatch(/send: .*only other running chat\.$/u);
  });

  it('refuses the 31st send in a 30-minute window with the next-allowed time', async () => {
    const at = Date.parse('2026-10-24T10:00:00.000Z');
    const { tool, sidebar } = makeTool(hostStatus({ running: ['running'] }), () => at);
    for (let index = 0; index < 30; index += 1) {
      await tool.handler({ action: 'send', to: 'running', message: `message ${index}` }, context());
    }
    const result = await tool.handler(
      { action: 'send', to: 'running', message: 'one too many' },
      context(),
    );
    expect(result).toContain('30-send-per-30-min limit');
    expect(result).toContain('next send is allowed at 2026-10-24T10:30:00.000Z');
    expect(sidebar.deliverChatMessage).toHaveBeenCalledTimes(30);
  });

  it('expires sends at the rolling thirty-minute boundary and keeps caps per sending chat', async () => {
    let at = Date.parse('2026-10-24T10:00:00.000Z');
    const { tool, sidebar } = makeTool(hostStatus({ running: ['running'] }), () => at);
    for (let index = 0; index < 30; index += 1) {
      await tool.handler({ action: 'send', to: 'running', message: `message ${index}` }, context());
    }
    at += 30 * 60 * 1000;
    const afterWindow = await tool.handler(
      { action: 'send', to: 'running', message: 'window expired' },
      context(),
    );
    expect(afterWindow).toContain('Queued for #2');
    const otherSender = await tool.handler(
      { action: 'send', to: 'sender', message: 'independent sender cap' },
      context('running'),
    );
    expect(otherSender).toContain('Delivered to #1');
    expect(sidebar.deliverChatMessage).toHaveBeenCalledTimes(32);
  });

  it('refuses the twenty-first idle wake in a 30-minute window with the next-allowed time', async () => {
    const at = Date.parse('2026-10-24T10:00:00.000Z');
    const { tool, sidebar } = makeTool(hostStatus(), () => at);
    for (let index = 0; index < 20; index += 1) {
      await tool.handler({ action: 'send', to: 'idle', message: `wake ${index}` }, context());
    }
    const result = await tool.handler(
      { action: 'send', to: 'idle', message: 'twenty-first wake' },
      context(),
    );
    expect(result).toContain('20-idle-chat-wake-per-30-min limit');
    expect(result).toContain('next idle wake is allowed at 2026-10-24T10:30:00.000Z');
    expect(sidebar.deliverChatMessage).toHaveBeenCalledTimes(20);
  });

  it('reports a refused delivery as an error and does not count it against the caps', async () => {
    const at = Date.parse('2026-10-24T10:00:00.000Z');
    const { tool, sidebar } = makeTool(hostStatus(), () => at);
    sidebar.deliverChatMessage.mockResolvedValue({
      kind: 'refused',
      error: 'Forge: no active model selected. Pick a model before sending.',
    });
    for (let index = 0; index < 7; index += 1) {
      const refused = await tool.handler(
        { action: 'send', to: 'idle', message: `try ${index}` },
        context(),
      );
      expect(refused).toContain(
        '#3 "Release notes" did not accept the message: Forge: no active model',
      );
      expect(refused).toContain('Nothing was delivered');
      expect(refused).toContain('#2 · Bug hunt');
    }
    sidebar.deliverChatMessage.mockResolvedValue({ kind: 'turn' });
    const result = await tool.handler({ action: 'send', to: 'idle', message: 'now' }, context());
    expect(result).toBe('Delivered to #3 "Release notes" (idle): a turn started there.');
  });

  it('reports the actual delivery: a chat that went busy after the check gets a tell', async () => {
    const { tool, sidebar } = makeTool(hostStatus());
    sidebar.deliverChatMessage.mockResolvedValue({ kind: 'tell' });
    const result = await tool.handler({ action: 'send', to: 'idle', message: 'hi' }, context());
    expect(result).toBe(
      'Queued for #3 "Release notes" (running): not processed yet; it will be read at a tool round or in a follow-up turn.',
    );
  });

  it('stops waiting for admission after 20 s and says the send is unconfirmed', async () => {
    vi.useFakeTimers();
    try {
      const { tool, sidebar } = makeTool(hostStatus());
      sidebar.deliverChatMessage.mockReturnValue(new Promise<ChatMessageDelivery>(() => {}));
      const pending = tool.handler({ action: 'send', to: 'idle', message: 'hi' }, context());
      await vi.advanceTimersByTimeAsync(20_000);
      const result = await pending;
      expect(result).toContain(
        'its turn had not started after 20 s; it may still start. Do not resend',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops waiting when the sending turn is aborted', async () => {
    const { tool, sidebar } = makeTool(hostStatus());
    sidebar.deliverChatMessage.mockReturnValue(new Promise<ChatMessageDelivery>(() => {}));
    const controller = new AbortController();
    const pending = tool.handler(
      { action: 'send', to: 'idle', message: 'hi' },
      { ...context(), abortSignal: controller.signal },
    );
    controller.abort();
    await expect(pending).resolves.toContain('this turn was stopped; it may still start');
  });

  it('uses delegate permission with automatic approval so sends never prompt per call', () => {
    const { tool } = makeTool();
    expect(tool.permission).toBe('delegate');
    expect(tool.autoApprove).toBe(true);
  });

  it('returns an error instead of throwing when the sidebar is unavailable', async () => {
    const tool = makeMessageChatTool({ getSidebar: () => undefined });
    await expect(tool.handler({ action: 'list' }, context())).resolves.toContain(
      'Open it and retry',
    );
  });
});

describe('message_chat and the per-model-server running-chat cap', () => {
  /** The sender chat and `running` both run on `strata-flash`, whose entry says
   *  the engine serves two chats at once, so a third one is refused. */
  const capConfig = {
    active_model: 'strata-flash',
    llama_server: { n_parallel: 4 },
    permissions: { chats: { new_chat: true, steer: true } },
    models: [
      {
        name: 'strata-flash',
        provider: 'openai-compatible',
        endpoint: 'http://127.0.0.1:8091/v1',
        n_parallel: 2,
      },
      {
        name: 'other-engine',
        provider: 'openai-compatible',
        endpoint: 'http://127.0.0.1:8094/v1',
        n_parallel: 2,
      },
    ],
  } as ForgeConfig;

  const capRefusal =
    'Error: The model server for strata-flash (http://127.0.0.1:8091) is already running 2 chats, ' +
    'as many as it serves at once (2): "Sender" (sender), "Bug hunt" (running). ' +
    'Nothing was opened or queued; send again when one of them finishes.';

  function capped(running = ['sender', 'running']) {
    const sidebar = makeSidebar(hostStatus({ running }));
    const tool = makeMessageChatTool({ getSidebar: () => sidebar, getConfig: () => capConfig });
    return { tool, sidebar };
  }

  it('refuses new at the cap and opens no chat', async () => {
    const { tool, sidebar } = capped();
    const result = await tool.handler({ action: 'new', message: 'Start here.' }, context());
    expect(result).toBe(capRefusal);
    expect(sidebar.createConversation).not.toHaveBeenCalled();
  });

  it('refuses a send to an idle chat at the cap and delivers nothing', async () => {
    const { tool, sidebar } = capped();
    const result = String(
      await tool.handler({ action: 'send', to: 'idle', message: 'Review this.' }, context()),
    );
    expect(result).toBe(capRefusal);
    expect(sidebar.deliverChatMessage).not.toHaveBeenCalled();
  });

  it('refuses a steer to an idle chat at the cap and interrupts nothing', async () => {
    const { tool, sidebar } = capped();
    const result = String(
      await tool.handler({ action: 'steer', to: 'idle', message: 'Stop and do this.' }, context()),
    );
    expect(result).toBe(capRefusal);
    expect(sidebar.deliverChatMessage).not.toHaveBeenCalled();
  });

  it('still delivers a send to a chat that is already running', async () => {
    const { tool, sidebar } = capped();
    await tool.handler({ action: 'send', to: 'running', message: 'One more thing.' }, context());
    expect(sidebar.deliverChatMessage).toHaveBeenCalledOnce();
  });

  it('opens a new chat while the server has a slot free', async () => {
    const { tool, sidebar } = capped(['sender']);
    await tool.handler({ action: 'new', message: 'Start here.' }, context());
    expect(sidebar.createConversation).toHaveBeenCalledOnce();
  });
});

describe('message_chat omitted to when steered or started by an agent session', () => {
  function makeAgentSteeredTool(
    messages: ReturnType<typeof testConversationRuntime>['messages'],
    status = hostStatus({ running: ['sender'] }),
  ) {
    const sidebar = makeSidebar(status);
    const facade = sidebar.getHostFacade();
    const conv = testConversationRuntime({ id: 'sender', title: 'Sender', messages });
    const patchedFacade = { ...facade, getConversation: () => conv };
    const patchedSidebar = { ...sidebar, getHostFacade: () => patchedFacade };
    const tool = makeMessageChatTool({ getSidebar: () => patchedSidebar });
    return { tool, sidebar };
  }

  it('answers a hold reply with no `to` with the agent-session note instead of failing', async () => {
    const { tool, sidebar } = makeAgentSteeredTool([
      {
        role: 'user',
        content: 'STOP what you are doing NOW.',
        agentSender: {
          kind: 'claude',
          sessionId: '3aad0619-0324-4420-b7e8-83fc0033cfb6',
          title: 'Claude',
        },
      },
    ]);
    const result = String(await tool.handler({ message: 'On hold' }, context()));
    expect(result).toContain(
      'This hold came from Claude (an agent session); no reply is needed, go straight to wait-ci-free.mjs.',
    );
    expect(result).not.toContain('Error:');
    expect(result).not.toContain('pass `to`');
    expect(sidebar.deliverChatMessage).not.toHaveBeenCalled();
  });

  it('skips an internal Forge note that lands after the agent steer', async () => {
    const { tool, sidebar } = makeAgentSteeredTool([
      {
        role: 'user',
        content: 'Hold for CI.',
        agentSender: {
          kind: 'claude',
          sessionId: '3aad0619-0324-4420-b7e8-83fc0033cfb6',
          title: 'Claude',
        },
      },
      { role: 'user', content: '[Forge note] 5 minutes elapsed.', internal: true },
    ]);
    const result = String(await tool.handler({ message: 'On hold' }, context()));
    expect(result).toContain(
      'This hold came from Claude (an agent session); no reply is needed, go straight to wait-ci-free.mjs.',
    );
    expect(sidebar.deliverChatMessage).not.toHaveBeenCalled();
  });

  it('does not route an omitted-to hold reply to another running Forge chat', async () => {
    const { tool, sidebar } = makeAgentSteeredTool(
      [
        {
          role: 'user',
          content: 'Hold for CI.',
          agentSender: {
            kind: 'codex',
            sessionId: '3aad0619-0324-4420-b7e8-83fc0033cfb6',
            title: 'Codex',
          },
        },
      ],
      hostStatus({ running: ['sender', 'running'] }),
    );
    const result = String(await tool.handler({ action: 'send', message: 'On hold' }, context()));
    expect(result).toBe(
      'This hold came from Codex (an agent session); no reply is needed, go straight to wait-ci-free.mjs.',
    );
    expect(sidebar.deliverChatMessage).not.toHaveBeenCalled();
  });

  it('explains non-hold omitted-to sends when the turn came from an agent session', async () => {
    const { tool, sidebar } = makeAgentSteeredTool([
      {
        role: 'user',
        content: 'Do the task.',
        agentSender: {
          kind: 'antigravity',
          sessionId: '3aad0619-0324-4420-b7e8-83fc0033cfb6',
          title: 'Antigravity',
        },
      },
    ]);
    const result = String(await tool.handler({ action: 'send', message: 'Finished.' }, context()));
    expect(result).toContain('This turn came from Antigravity (an agent session)');
    expect(result).toContain('message_chat` reaches Forge chats only');
    expect(sidebar.deliverChatMessage).not.toHaveBeenCalled();
  });

  it('still delivers normally when `to` is explicitly passed', async () => {
    const { tool, sidebar } = makeAgentSteeredTool([
      {
        role: 'user',
        content: 'Hold for CI.',
        agentSender: {
          kind: 'claude',
          sessionId: '3aad0619-0324-4420-b7e8-83fc0033cfb6',
          title: 'Claude',
        },
      },
    ]);
    const result = String(
      await tool.handler({ action: 'send', to: 'idle', message: 'Ping.' }, context()),
    );
    expect(result).toContain('Delivered to #3 "Release notes"');
    expect(sidebar.deliverChatMessage).toHaveBeenCalledOnce();
  });

  it('resumes normal omitted-to resolution after a non-agent user message', async () => {
    const { tool, sidebar } = makeAgentSteeredTool(
      [
        {
          role: 'user',
          content: 'Hold for CI.',
          agentSender: {
            kind: 'claude',
            sessionId: '3aad0619-0324-4420-b7e8-83fc0033cfb6',
            title: 'Claude',
          },
        },
        { role: 'assistant', content: 'Waiting.' },
        { role: 'user', content: 'Now ask the running worker.' },
      ],
      hostStatus({ running: ['sender', 'running'] }),
    );
    await tool.handler({ action: 'send', message: 'Status?' }, context());
    expect(sidebar.deliverChatMessage).toHaveBeenCalledOnce();
    expect(sidebar.deliverChatMessage.mock.calls[0]?.[1]).toBe('running');
  });
});
