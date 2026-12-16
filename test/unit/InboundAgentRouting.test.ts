import { describe, expect, it, vi } from 'vitest';
import {
  chatsForSession,
  findBySession,
  link,
  rebuildIndex,
  unlink,
  type AgentLink,
  type AgentSender,
} from '../../src/agentMesh/links/chatAgentLinks';
import {
  formatAlsoLinkedNotice,
  formatTakeoverNotice,
  resolveInboundAgentTarget,
  type InboundChatChoice,
  type InboundChatRoomCheck,
} from '../../src/agentMesh/links/inboundAgentRouting';
import type {
  ConversationRuntime,
  SidebarRuntime,
} from '../../src/sidebar/conversation/sessionTypes';

function chat(id: string, title = id): ConversationRuntime {
  return { id, title, createdAt: 1, updatedAt: 1, messages: [] };
}

function linkValue(sessionId: string, title = 'Source session'): AgentLink {
  return {
    kind: 'claude',
    sessionId,
    cwd: '/workspace',
    title,
    linkedAt: 1,
    lastUsedAt: 1,
    origin: 'user-set',
  };
}

const sender: AgentSender = {
  kind: 'claude',
  sessionId: '00000000-0000-4000-8000-000000000051',
};

const otherSender: AgentSender = {
  kind: 'claude',
  sessionId: '00000000-0000-4000-8000-000000000052',
};

function state(active: ConversationRuntime, others: ConversationRuntime[] = []): SidebarRuntime {
  return { activeConversationId: active.id, conversations: [active, ...others], history: [] };
}

/** The dependency set every route needs; `persist` is counted so a test can
 *  say whether the link the route made was actually saved. `requireRoom` is the
 *  chat-cap check the bus passes: it runs before the route touches anything. */
function route(
  sidebar: SidebarRuntime,
  selection: { conversationId?: string; newChat?: boolean },
  chats: { create?: ConversationRuntime; restore?: ConversationRuntime } = {},
  persist?: () => void,
  requireRoom?: InboundChatRoomCheck,
) {
  return resolveInboundAgentTarget(
    {
      sidebar,
      sender,
      selection,
      workspaceRoot: '/workspace',
      createChat: () => chats.create,
      restoreChat: () => chats.restore,
      persist: persist ?? (() => {}),
    },
    requireRoom,
  );
}

describe('inbound session routing', () => {
  it('names an untitled destination as a new chat in the second-chat notice', () => {
    expect(
      formatAlsoLinkedNotice('claude', linkValue(sender.sessionId), 'Untitled chat'),
    ).toContain('started a new chat as well');
    expect(formatAlsoLinkedNotice('claude', linkValue(sender.sessionId), 'Review notes')).toContain(
      'started chat "Review notes" as well',
    );
  });

  it('links an unclaimed sender to the active chat with first-inbound origin', async () => {
    const active = chat('active', 'Active chat');
    const sidebar = state(active);
    rebuildIndex([]);
    const target = await route(sidebar, {});
    expect(target.conversationId).toBe('active');
    expect(target.link.origin).toBe('first-inbound');
    expect(findBySession(sender.sessionId)).toBe('active');
  });

  it('after --new the session reaches its older chat with --to, and both keep their links', async () => {
    // The clause AC 16 opens with: `say --new` used to move the link, so the
    // older chat could never be reached again by the session that started it.
    rebuildIndex([]);
    const older = chat('old', 'Old chat');
    const added = chat('new', 'New chat');
    link(older, linkValue(sender.sessionId));
    const sidebar = state(older, [added]);

    let persisted = 0;
    const second = await route(sidebar, { newChat: true }, { create: added }, () => {
      persisted += 1;
    });
    expect(second.conversationId).toBe('new');
    expect(second.alsoLinkedFrom).toEqual({ conversationId: 'old', title: 'Old chat' });
    expect(chatsForSession(sender.sessionId).sort()).toEqual(['new', 'old']);
    expect(findBySession(sender.sessionId)).toBe('new'); // newest use wins
    expect(older.agentLinks?.claude?.sessionId).toBe(sender.sessionId); // still linked
    expect(persisted).toBe(1);

    const back = await route(sidebar, { conversationId: 'old' });
    expect(back.conversationId).toBe('old');
    expect(findBySession(sender.sessionId)).toBe('old'); // `--to` makes it current again
    expect(added.agentLinks?.claude?.sessionId).toBe(sender.sessionId); // and the new one stays
  });

  it('names a chat that is not open in this window exactly', async () => {
    rebuildIndex([]);
    await expect(route(state(chat('local')), { conversationId: 'elsewhere' })).rejects.toThrow(
      'Forge chat "elsewhere" is not open in this window. If it is open in another Forge window, send from a session linked there.',
    );
  });

  it('takes over a --to chat that links a different session, and frees the old one', async () => {
    // The refusal is gone (plan A1): `--to` replaces the link instead of
    // refusing. Revert the takeover in `src/agentMesh/links/inboundAgentRouting.ts`
    // and this test fails.
    rebuildIndex([]);
    const mine = chat('mine', 'My chat');
    const theirs = chat('theirs', 'Their chat');
    link(mine, linkValue(sender.sessionId));
    link(theirs, linkValue(otherSender.sessionId, 'Other session'));

    const target = await route(state(mine, [theirs]), { conversationId: 'theirs' });
    expect(target.conversationId).toBe('theirs');
    expect(theirs.agentLinks?.claude?.sessionId).toBe(sender.sessionId); // the chat is mine now
    // The old link rides out on the target, so admission can show the takeover notice.
    expect(target.replacedLink).toMatchObject({
      sessionId: otherSender.sessionId,
      title: 'Other session',
    });
    // And the takeover freed the old session's index entry for this chat.
    expect(chatsForSession(otherSender.sessionId)).toEqual([]);
    expect(findBySession(sender.sessionId)).toBe('theirs');
  });

  it('words the takeover notice with the new title and the old session id', () => {
    const old = linkValue('abcdef12-3456-4890-abcd-ef1234567890', 'Other session');
    expect(
      formatTakeoverNotice('claude', { ...linkValue(sender.sessionId), title: 'Their chat' }, old),
    ).toBe('Claude session "Their chat" now talks with this chat; it replaced session abcdef12.');
  });

  it('titles an inbound link with the chat title when the chat is titled', async () => {
    // No kind prefix: `who` prints `<kind> · <title>` and the chip shows the kind.
    rebuildIndex([]);
    const free = chat('free', 'Release plan');
    const target = await route(state(free), {});
    expect(target.link.title).toBe('Release plan');
    expect(target.sender.title).toBe('Release plan');
  });

  it('keeps the session naming for an untitled chat', async () => {
    rebuildIndex([]);
    const untitled = chat('fresh', 'Untitled chat');
    const target = await route(state(untitled), {});
    expect(target.link.title).toBe(`Claude session ${sender.sessionId.slice(0, 8)}`);
  });

  it('--to an open chat that holds no link links it and makes it current', async () => {
    rebuildIndex([]);
    const mine = chat('mine', 'My chat');
    const free = chat('free', 'Free chat');
    link(mine, linkValue(sender.sessionId));
    const sidebar = state(mine, [free]);

    let persisted = 0;
    const target = await route(sidebar, { conversationId: 'free' }, {}, () => {
      persisted += 1;
    });
    expect(target.conversationId).toBe('free');
    expect(free.agentLinks?.claude?.sessionId).toBe(sender.sessionId);
    expect(findBySession(sender.sessionId)).toBe('free');
    expect(chatsForSession(sender.sessionId).sort()).toEqual(['free', 'mine']);
    expect(persisted).toBe(1);
  });

  it('say without --to goes to the chat the session last addressed', async () => {
    const older = {
      ...chat('older', 'Older chat'),
      agentLinks: { claude: { ...linkValue(sender.sessionId), lastUsedAt: 10 } },
    };
    const newer = {
      ...chat('newer', 'Newer chat'),
      agentLinks: { claude: { ...linkValue(sender.sessionId), lastUsedAt: 20 } },
    };
    rebuildIndex([newer, older]);

    expect(await route(state(older, [newer]), {})).toMatchObject({
      conversationId: 'newer',
      title: 'Newer chat',
    });
  });

  it('a window that does not hold the current chat routes to its own newest chat', async () => {
    // The session index is process-wide, so the chat a session last addressed
    // can belong to another window. This window must still answer for its own.
    const elsewhere = {
      ...chat('elsewhere', 'Another window'),
      agentLinks: { claude: { ...linkValue(sender.sessionId), lastUsedAt: 99 } },
    };
    const mine = {
      ...chat('mine', 'My chat'),
      agentLinks: { claude: { ...linkValue(sender.sessionId), lastUsedAt: 10 } },
    };
    rebuildIndex([elsewhere, mine]);

    const target = await route(state(mine), {});
    expect(target.conversationId).toBe('mine');
    expect(findBySession(sender.sessionId)).toBe('elsewhere'); // still the current chat
  });

  it('routes a stale index entry through the active chat instead of throwing', async () => {
    // Plan A2: the session's chats all live outside this window (or were
    // dropped). The stale entry no longer throws "linked chat … is unavailable";
    // the message falls through to the active-chat routing and takes that chat.
    rebuildIndex([
      {
        id: 'elsewhere',
        title: 'Another window',
        agentLinks: { claude: linkValue(sender.sessionId) },
      },
    ]);
    const active = chat('local', 'Local chat');
    const target = await route(state(active), {});
    expect(target.conversationId).toBe('local');
    expect(active.agentLinks?.claude?.sessionId).toBe(sender.sessionId);
  });

  it('falls back to the session naming for an empty or whitespace-only chat title', async () => {
    // `isUntitled('')` is false, so a blank title would fail the link schema's
    // min(1) without the trim guard: it must fall back to the session naming.
    rebuildIndex([]);
    const blank = chat('blank', '');
    const first = await route(state(blank), {});
    expect(first.link.title).toBe(`Claude session ${sender.sessionId.slice(0, 8)}`);
    rebuildIndex([]);
    const spaces = chat('spaces', '   ');
    const second = await route(state(spaces), {});
    expect(second.link.title).toBe(`Claude session ${sender.sessionId.slice(0, 8)}`);
  });

  it('routes a takeover during the room check as a first message, open owner', async () => {
    // The link matched at entry — `findSessionChatIn` proved it — and S2 takes
    // the owner chat over while the room check is in flight. The post-await
    // re-check must fall through to the first-message routing instead of landing
    // the message in S2's chat with a stale link. Fails with the re-check
    // reverted: the message would run in "My chat" under S2's link.
    const mine = {
      ...chat('mine', 'My chat'),
      agentLinks: { claude: linkValue(sender.sessionId) },
    };
    rebuildIndex([mine]);
    const active = chat('active', 'Active chat');
    const sidebar: SidebarRuntime = {
      activeConversationId: 'active',
      conversations: [mine, active],
      history: [],
    };
    const restoreChat = vi.fn(() => chat('restored', 'Restored'));
    const target = await resolveInboundAgentTarget(
      {
        sidebar,
        sender,
        selection: {},
        workspaceRoot: '/workspace',
        createChat: () => undefined,
        restoreChat,
        persist: () => undefined,
      },
      async () => {
        link(mine, linkValue(otherSender.sessionId, 'Other session'));
      },
    );
    expect(target.conversationId).toBe('active'); // routed as a first message, not into S2's chat
    expect(active.agentLinks?.claude?.sessionId).toBe(sender.sessionId);
    expect(mine.agentLinks?.claude?.sessionId).toBe(otherSender.sessionId); // S2 kept the takeover
    expect(restoreChat).not.toHaveBeenCalled();
  });

  it('routes a takeover during the room check as a first message without restoring a stray tab', async () => {
    // Same race with the owner chat archived: the link is re-checked after the
    // room check and BEFORE the restore, so no stray tab reopens. Fails with
    // the re-check reverted: the old code restored and routed into S2's chat.
    const archived = {
      ...chat('archived', 'Archived chat'),
      agentLinks: { claude: linkValue(sender.sessionId) },
    };
    rebuildIndex([archived]);
    const active = chat('active', 'Active chat');
    const sidebar: SidebarRuntime = {
      activeConversationId: 'active',
      conversations: [active],
      history: [archived],
    };
    const restoreChat = vi.fn(() => chat('archived-restored', 'Restored archived'));
    const asked: InboundChatChoice[] = [];
    const target = await resolveInboundAgentTarget(
      {
        sidebar,
        sender,
        selection: {},
        workspaceRoot: '/workspace',
        createChat: () => undefined,
        restoreChat,
        persist: () => undefined,
      },
      async (choice) => {
        asked.push(choice);
        link(archived, linkValue(otherSender.sessionId, 'Other session'));
      },
    );
    expect(target.conversationId).toBe('active');
    expect(restoreChat).not.toHaveBeenCalled(); // no stray tab for the taken-over chat
    expect(active.agentLinks?.claude?.sessionId).toBe(sender.sessionId);
    expect(asked).toEqual([{ conversationId: 'archived' }, { conversationId: 'active' }]);
  });
});

describe('the race across `await requireRoom`', () => {
  /** Deps for one routing call with the given room check. */
  function withRoom(
    sidebar: SidebarRuntime,
    selection: { conversationId?: string },
    requireRoom: InboundChatRoomCheck | undefined,
    restoreChat = () => undefined,
  ) {
    return resolveInboundAgentTarget(
      {
        sidebar,
        sender,
        selection,
        workspaceRoot: '/workspace',
        createChat: () => undefined,
        restoreChat,
        persist: () => undefined,
      },
      requireRoom,
    );
  }

  it('takes over the link the chat holds when the check resumes, not the stale one', async () => {
    // Scenario A: the chat links S1 at entry, and S2 takes it over while S1's
    // room check is in flight. S1 must end on its own link, with S2's as
    // `replacedLink`. A stale read would touch S2's link back and say nothing.
    rebuildIndex([]);
    const mine = chat('mine', 'My chat');
    const target = chat('target', 'Target chat');
    link(mine, linkValue(sender.sessionId));
    link(target, linkValue(sender.sessionId));
    const sidebar = state(mine, [target]);

    const result = await withRoom(sidebar, { conversationId: 'target' }, async () => {
      link(target, linkValue(otherSender.sessionId, 'Other session'));
    });
    expect(result.conversationId).toBe('target');
    expect(result.link.sessionId).toBe(sender.sessionId); // S1's link, not S2's touched back
    expect(result.replacedLink?.sessionId).toBe(otherSender.sessionId); // and the notice names S2
    expect(chatsForSession(otherSender.sessionId)).toEqual([]); // S2's index entry freed
  });

  it('links the chat when it is unlinked while the room check is in flight', async () => {
    // Scenario B: a stale read made `touch` throw on a chat unlinked mid-await.
    rebuildIndex([]);
    const mine = chat('mine', 'My chat');
    const target = chat('target', 'Target chat');
    link(mine, linkValue(sender.sessionId));
    link(target, linkValue(sender.sessionId));
    const sidebar = state(mine, [target]);

    const result = await withRoom(sidebar, { conversationId: 'target' }, async () => {
      unlink(target, 'claude');
    });
    expect(result.conversationId).toBe('target');
    expect(result.link.sessionId).toBe(sender.sessionId);
    expect(result.replacedLink).toBeUndefined();
  });

  it('names the link a concurrent first message put on the chat as replacedLink', async () => {
    // Scenario C: both sessions --to an unlinked chat; S2's link commits while
    // S1's room check is in flight, and S1 must not silently overwrite it.
    rebuildIndex([]);
    const mine = chat('mine', 'My chat');
    const target = chat('target', 'Target chat');
    link(mine, linkValue(sender.sessionId));
    const sidebar = state(mine, [target]);

    const result = await withRoom(sidebar, { conversationId: 'target' }, async () => {
      link(target, linkValue(otherSender.sessionId, 'Other session'));
    });
    expect(result.conversationId).toBe('target');
    expect(result.link.sessionId).toBe(sender.sessionId);
    expect(result.replacedLink?.sessionId).toBe(otherSender.sessionId);
  });

  it('names the link a concurrent session put on the active chat as replacedLink', async () => {
    // The first-message path has the same race: another session links the
    // active chat while the room check is in flight, and that link must ride
    // out as `replacedLink` instead of being silently overwritten.
    rebuildIndex([]);
    const active = chat('active', 'Active chat');
    const result = await withRoom(state(active), {}, async () => {
      link(active, linkValue(otherSender.sessionId, 'Other session'));
    });
    expect(result.conversationId).toBe('active');
    expect(result.link.sessionId).toBe(sender.sessionId);
    expect(result.replacedLink?.sessionId).toBe(otherSender.sessionId);
  });
});

/** Every side effect the routing can take, counted, so a test can say NONE of
 *  them ran. */
function sideEffects() {
  return {
    createChat: vi.fn(() => chat('fresh', 'Fresh chat')),
    restoreChat: vi.fn((id: string) => chat(id, `Restored ${id}`)),
    persist: vi.fn(),
  };
}

/** A room check that records what it was asked and refuses, the way the bus
 *  does when the model server already runs as many chats as it serves. */
function refusing(asked: InboundChatChoice[]): InboundChatRoomCheck {
  return async (chat) => {
    asked.push(chat);
    throw new Error(
      'The model server for df2 (http://127.0.0.1:8091) is already running 2 chats, ' +
        'as many as it serves at once (2). Nothing was opened or queued; ' +
        'send again when one of them finishes.',
    );
  };
}

describe('the running-chat room check the routing is asked before it commits', () => {
  /** The invariant the bus refusal depends on: when the room check refuses, the
   *  routing has not created, restored, linked or persisted anything, so
   *  "Nothing was opened or queued" is true. */
  function expectNothingTouched(side: ReturnType<typeof sideEffects>): void {
    expect(side.createChat).not.toHaveBeenCalled();
    expect(side.restoreChat).not.toHaveBeenCalled();
    expect(side.persist).not.toHaveBeenCalled();
  }

  it('refuses a session that would need a chat of its own, before opening one', async () => {
    // The blocking scenario: df2 is at 2/2, the active chat already links Claude
    // session A, and Claude session B sends without `--new`. The routing's last
    // branch opens a chat here — it must ask first.
    rebuildIndex([]);
    const active = chat('active', 'Active chat');
    link(active, linkValue(otherSender.sessionId, 'Session A'));
    const side = sideEffects();
    const asked: InboundChatChoice[] = [];
    await expect(
      resolveInboundAgentTarget(
        {
          sidebar: state(active),
          sender,
          selection: {},
          workspaceRoot: '/workspace',
          ...side,
        },
        refusing(asked),
      ),
    ).rejects.toThrow('Nothing was opened or queued');
    expect(asked).toEqual([{ newChat: true }]);
    expectNothingTouched(side);
    expect(chatsForSession(sender.sessionId)).toEqual([]); // and never linked
  });

  it('refuses a --new before opening the chat', async () => {
    rebuildIndex([]);
    const side = sideEffects();
    const asked: InboundChatChoice[] = [];
    await expect(
      resolveInboundAgentTarget(
        {
          sidebar: state(chat('active', 'Active chat')),
          sender,
          selection: { newChat: true },
          workspaceRoot: '/workspace',
          ...side,
        },
        refusing(asked),
      ),
    ).rejects.toThrow('Nothing was opened or queued');
    expect(asked).toEqual([{ newChat: true }]);
    expectNothingTouched(side);
  });

  it('refuses before restoring an archived chat a --to asked for', async () => {
    rebuildIndex([]);
    const archived = chat('archived', 'Archived chat');
    const side = sideEffects();
    const asked: InboundChatChoice[] = [];
    const sidebar: SidebarRuntime = {
      activeConversationId: 'active',
      conversations: [chat('active', 'Active chat')],
      history: [archived],
    };
    await expect(
      resolveInboundAgentTarget(
        {
          sidebar,
          sender,
          selection: { conversationId: 'archived' },
          workspaceRoot: '/workspace',
          ...side,
        },
        refusing(asked),
      ),
    ).rejects.toThrow('Nothing was opened or queued');
    expect(asked).toEqual([{ conversationId: 'archived' }]);
    expectNothingTouched(side);
  });

  it('refuses before restoring the chat the session last addressed', async () => {
    const archived = {
      ...chat('archived', 'Archived chat'),
      agentLinks: { claude: linkValue(sender.sessionId) },
    };
    rebuildIndex([archived]);
    const side = sideEffects();
    const asked: InboundChatChoice[] = [];
    const sidebar: SidebarRuntime = {
      activeConversationId: 'active',
      conversations: [chat('active', 'Active chat')],
      history: [archived],
    };
    await expect(
      resolveInboundAgentTarget(
        { sidebar, sender, selection: {}, workspaceRoot: '/workspace', ...side },
        refusing(asked),
      ),
    ).rejects.toThrow('Nothing was opened or queued');
    expect(asked).toEqual([{ conversationId: 'archived' }]);
    expectNothingTouched(side);
  });

  it('refuses before linking an unclaimed sender to the active chat', async () => {
    rebuildIndex([]);
    const active = chat('active', 'Active chat');
    const side = sideEffects();
    const asked: InboundChatChoice[] = [];
    await expect(
      resolveInboundAgentTarget(
        { sidebar: state(active), sender, selection: {}, workspaceRoot: '/workspace', ...side },
        refusing(asked),
      ),
    ).rejects.toThrow('Nothing was opened or queued');
    expect(asked).toEqual([{ conversationId: 'active' }]);
    expectNothingTouched(side);
    expect(active.agentLinks).toBeUndefined(); // the link was never written
  });

  it('asks for the chat a running session is already addressing, and proceeds when it says yes', async () => {
    // The allowed case: the session's own chat, which is mid-turn. The routing
    // still asks (the refusal is the caller's call), and when the check passes
    // the message lands in that chat.
    const mine = {
      ...chat('mine', 'My chat'),
      agentLinks: { claude: linkValue(sender.sessionId) },
    };
    rebuildIndex([mine]);
    const seen: InboundChatChoice[] = [];
    const target = await resolveInboundAgentTarget(
      {
        sidebar: state(mine),
        sender,
        selection: {},
        workspaceRoot: '/workspace',
        createChat: () => undefined,
        restoreChat: () => undefined,
        persist: () => undefined,
      },
      async (chat) => {
        seen.push(chat);
      },
    );
    expect(seen).toEqual([{ conversationId: 'mine' }]);
    expect(target.conversationId).toBe('mine');
  });
});
