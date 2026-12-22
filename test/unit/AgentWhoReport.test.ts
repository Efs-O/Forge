/**
 * `buildWhoReport` — the rows behind `forge.sh who`. A chat the owner starts
 * by hand holds no agent link, and the report used to emit rows only for
 * linked kinds, so such a chat was missing from the list entirely: on
 * 2026-12-18 a supervisor read an idle-only `who` and concluded no chat was
 * running while two owner-started lanes were mid-turn. These tests pin the
 * unlinked row, the linked rows it must not duplicate, the archived skip, and
 * the tab-delimited text projection `forge.sh` prints.
 */
import { describe, expect, it } from 'vitest';
import { formatWhoText } from '../../src/backend/agentWhoText';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';
import { buildWhoReport } from '../../src/vscode/agentWhoReport';

interface FakeChat {
  id: string;
  title: string;
  archived?: boolean;
}

/** The window as `who` reads it: the conversations with their streaming ids,
 *  the agent links each chat holds, and which chats have an approval card open.
 *  Nothing else exists in this fake — `buildWhoReport` makes only those reads. */
function fakeFacade(
  chats: FakeChat[],
  streaming: string[],
  links: Record<string, Record<string, { title: string }>>,
  approvals: string[] = [],
): ForgeHostFacade {
  return {
    status: () => ({
      conversations: chats.map((chat) => ({ updatedAt: 1, activeModel: 'alpha', ...chat })),
      streamingConversationIds: streaming,
      requestChains: [],
      modelDemandConversationIds: [],
    }),
    getAgentLink: (conversationId: string, kind: string) => links[conversationId]?.[kind],
    pendingApprovalForConversation: (conversationId: string) =>
      approvals.includes(conversationId)
        ? { id: `confirm-${conversationId}`, toolName: 'shell', detail: '', dangerous: false }
        : undefined,
  } as unknown as ForgeHostFacade;
}

describe('buildWhoReport lists unlinked chats', () => {
  it('emits an unlinked running row beside the linked idle row', () => {
    const rows = buildWhoReport(
      fakeFacade(
        [
          { id: 'chat-linked', title: 'Owner chat' },
          { id: 'chat-lane', title: 'Lane started by hand' },
        ],
        ['chat-lane'],
        { 'chat-linked': { claude: { title: 'Claude' } } },
      ),
    );
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.attachment === 'unlinked')).toEqual({
      session: 'forge · Lane started by hand',
      attachment: 'unlinked',
      activity: 'running',
      detail: 'Lane started by hand',
    });
    expect(rows.find((row) => row.attachment === 'linked')).toMatchObject({
      session: 'claude · Claude',
      activity: 'idle',
    });
  });

  it('shows approval for a chat an owner card blocks, ahead of running', () => {
    // Incident 2026-12-21 (chat 1ad7d183): the activity column read only the turn
    // and the ask, so two cards waited five minutes and timed out while `who`
    // showed the chat as running and a supervisor left it alone.
    const rows = buildWhoReport(
      fakeFacade([{ id: 'chat-blocked', title: 'Blocked lane' }], ['chat-blocked'], {}, [
        'chat-blocked',
      ]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ activity: 'approval' });
  });

  it('keeps one linked row per kind and adds no unlinked row beside them', () => {
    const rows = buildWhoReport(
      fakeFacade([{ id: 'chat-dual', title: 'Dual chat' }], [], {
        'chat-dual': { claude: { title: 'Claude' }, codex: { title: 'Codex' } },
      }),
    );
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => [row.session, row.attachment])).toEqual([
      ['claude · Claude', 'linked'],
      ['codex · Codex', 'linked'],
    ]);
  });

  it('projects the unlinked row to one tab-delimited line', () => {
    const text = formatWhoText(
      buildWhoReport(fakeFacade([{ id: 'chat-lane', title: 'Lane' }], ['chat-lane'], {})),
    );
    expect(text.split('\n')).toHaveLength(1);
    expect(text.split('\t')).toHaveLength(4);
    expect(text).toBe('forge · Lane\tunlinked\trunning\tLane');
  });

  it('leaves archived chats out of both kinds of row', () => {
    const rows = buildWhoReport(
      fakeFacade(
        [
          { id: 'chat-archived-linked', title: 'Closed linked', archived: true },
          { id: 'chat-archived-unlinked', title: 'Closed unlinked', archived: true },
          { id: 'chat-open', title: 'Open lane' },
        ],
        [],
        { 'chat-archived-linked': { claude: { title: 'Claude' } } },
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      session: 'forge · Open lane',
      attachment: 'unlinked',
      activity: 'idle',
    });
  });
});
