/** The rows behind `forge.sh who`: one per open chat and the agent link it
 *  holds, with the activity column that tells a supervisor what each chat is
 *  doing right now. Split out of `agentRouteDeps.ts` so the route file stays
 *  under its line cap and the report has one home. */
import { isAskAgentRunning } from '../agentMesh/links/askAgentService';
import { agentKindSchema } from '../agentMesh/links/chatAgentLinks';
import type { ForgeHostFacade } from '../sidebar/ForgeHostFacade';

/** `approval` when an approval card is open on the chat: the turn is mid-flight
 *  but cannot advance until the owner answers, and `running` read as "leave it
 *  alone" while two cards waited five minutes and timed out unseen (chat
 *  1ad7d183, 2026-12-21). `running` when the chat itself is mid-turn, `busy`
 *  when it is waiting on an agent it asked, else `idle`. The column read only
 *  the ask before, so a chat an hour into its own turn showed `idle`, and a lane
 *  about to run full CI skipped holding it. */
function whoActivity(
  conversationId: string,
  streaming: ReadonlySet<string>,
  blockedOnApproval: boolean,
): string {
  if (blockedOnApproval) return 'approval';
  if (streaming.has(conversationId)) return 'running';
  return isAskAgentRunning(conversationId) ? 'busy' : 'idle';
}

/** One row per open chat: one per kind it is linked to, or a single `unlinked`
 *  row when it holds no link at all. The unlinked row exists because a lane
 *  the owner starts by hand has no agent session, and a `who` that emitted
 *  only linked rows showed it as absent: on 2026-12-18 a supervisor read an
 *  idle-only list and concluded no chat was running while two owner-started
 *  lanes were mid-turn. `status().conversations` carries archived chats, and
 *  `who` answers about what is open, so they get no row of either kind.
 *  Exported for `test/unit/AgentWhoReport.test.ts`, which pins both kinds. */
export function buildWhoReport(facade: ForgeHostFacade) {
  const status = facade.status();
  const streaming = new Set(status.streamingConversationIds);
  return status.conversations.flatMap((conversation) => {
    if (conversation.archived) return [];
    const activity = whoActivity(
      conversation.id,
      streaming,
      facade.pendingApprovalForConversation(conversation.id) !== undefined,
    );
    const linkedRows = agentKindSchema.options.flatMap((kind) => {
      const linked = facade.getAgentLink(conversation.id, kind);
      return linked
        ? [
            {
              session: `${kind} · ${linked.title}`,
              attachment: 'linked',
              activity,
              detail: conversation.title,
            },
          ]
        : [];
    });
    return linkedRows.length > 0
      ? linkedRows
      : [
          {
            session: `forge · ${conversation.title}`,
            attachment: 'unlinked',
            activity,
            detail: conversation.title,
          },
        ];
  });
}
