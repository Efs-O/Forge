/**
 * The new-chat button and `/new` both land in `SidebarProvider.newConversation`, and
 * `docs/plans/CLANKER_NEW_CHATS_DEFAULT_PLAN.md` says every chat the OWNER opens
 * follows `approvals.clanker_new_chats` in `~/.forge/policy.yaml`. The provider is too
 * large to construct in a test, so the production method runs against a minimal `this`,
 * the way `ChatAttachmentStore.test.ts` exercises `liveConversationIds`.
 *
 * The writer it hands over is the host facade, which is also what saves the flag, so
 * the two things this test can check without a VS Code window are exactly the two that
 * matter: whether the chat was armed, and whether it said so once.
 */
import { describe, expect, it } from 'vitest';
import { NEW_CHAT_CLANKER_NOTICE } from '../../src/sidebar/chatClanker';
import { SidebarProvider } from '../../src/sidebar/SidebarProvider';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';

function providerFake(clankerNewChats: boolean, createReturnsChat = true) {
  const calls: unknown[] = [];
  const chats: ConversationRuntime[] = [];
  let nextId = 0;
  const provider = {
    tabs: {
      create: () => {
        if (!createReturnsChat) return undefined;
        const chat = {
          id: `new-${++nextId}`,
          title: 'New',
          createdAt: 1,
          updatedAt: 1,
          messages: [],
        } as ConversationRuntime;
        chats.push(chat);
        return chat;
      },
    },
    config: { approvals: { clanker_new_chats: clankerNewChats } },
    hostFacade: {
      setClankerMode: (conversationId: string, on: boolean) =>
        calls.push(['mode', conversationId, on]),
      showConversationNotice: (conversationId: string, message: string) =>
        calls.push(['notice', conversationId, message]),
    },
  };
  return { provider, calls, chats };
}

async function open(provider: unknown): Promise<void> {
  await SidebarProvider.prototype.newConversation.call(provider as SidebarProvider);
}

describe('the new-chat button follows the owner switch', () => {
  it('opens armed and shows the notice once when the switch is on', async () => {
    const { provider, calls, chats } = providerFake(true);

    await open(provider);

    expect(chats).toHaveLength(1);
    expect(calls).toEqual([
      ['mode', 'new-1', true],
      ['notice', 'new-1', NEW_CHAT_CLANKER_NOTICE],
    ]);
  });

  it('opens gated and writes nothing when the switch is off', async () => {
    const { provider, calls, chats } = providerFake(false);

    await open(provider);

    expect(chats).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  it('arms nothing when the chat cap refused the new tab', async () => {
    const { provider, calls, chats } = providerFake(true, false);

    await open(provider);

    expect(chats).toEqual([]);
    expect(calls).toEqual([]);
  });
});
