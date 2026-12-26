/**
 * The one live send a settled reply cohort gets: the grouped text, the attempt
 * on the session every member names, and what the chat is told either way.
 *
 * Split out of `makeAgentReplyBatch` (clone-ready plan function wave). The
 * batch decides when a group is worth a live send at all; this file owns the
 * send and the notice that follows it.
 */
import type { HostActivity, HostAgentRouting } from '../../sidebar/hostFacadeRoles';
import { agentDisplayName } from './chatAgentLinks';
import type { AskAgentRuntime } from './askAgentService';
import { deliverAgentReply } from './askAgentService';
import type { ReplyCohort } from './replyCohorts';
import { senderLink, withBackgroundJobPendingNotice } from './pendingAgentReplies';
import { errorMessage } from '../../util/describeError';
import { getLogger } from '../../util/logger';

const log = getLogger();

/**
 * The words a group of settled exchanges arrives with. Every member's full
 * exchange id is listed so each stays individually addressable with
 * `read-verdict`, and the answer — the same text for all of them — appears once.
 */
function groupedSettlementText(
  chatTitle: string,
  exchangeIds: readonly string[],
  end: ReplyCohort['end'],
  answer: string,
): string {
  return (
    `Forge (chat "${chatTitle}") settled ${exchangeIds.length} exchanges (${end.kind}):\n` +
    `${exchangeIds.join('\n')}\n\n${answer}`
  );
}

/** One live send for the whole group, to the session the members name. */
export async function deliverCohortGroup(
  cohort: ReplyCohort,
  answer: string,
  armed = false,
  parts: {
    runtime: AskAgentRuntime;
    getFacade(): HostAgentRouting & HostActivity;
    showWarning(message: string): void;
  },
): Promise<{ delivered: boolean; unseen?: string }> {
  const facade = parts.getFacade();
  const sender = cohort.members[0].pending.sender;
  if (cohort.members.some((member) => member.pending.collect)) return { delivered: false };
  const linked = facade.getAgentLink(cohort.conversationId, sender.kind);
  // The record's sender gets the group whatever the chat's current link names
  // (a takeover moved it); when the link matches, keep using it — it may carry
  // a newer title than the records captured at admission.
  const deliverLink =
    linked?.sessionId === sender.sessionId ? linked : senderLink(cohort.members[0].pending);
  const settled = groupedSettlementText(
    cohort.chatTitle,
    cohort.members.map((member) => member.exchangeId),
    cohort.end,
    answer,
  );
  const message = armed ? withBackgroundJobPendingNotice(settled) : settled;
  let failed = false;
  try {
    if (
      await deliverAgentReply(
        parts.runtime,
        sender.kind,
        deliverLink,
        message,
        new AbortController().signal,
      )
    ) {
      try {
        facade.emitHostActivity?.({
          conversationId: cohort.conversationId,
          text: `✓ delivered to ${agentDisplayName(sender.kind)} (${sender.title})`,
        });
      } catch (error) {
        const message = `Reply delivered; activity presentation failed: ${errorMessage(error)}`;
        log.warn(message);
        try {
          parts.showWarning(message);
        } catch {
          // Presentation only, and nothing is hidden: the warn above logged it.
        }
      }
      return { delivered: true };
    }
  } catch (error) {
    failed = true;
    facade.showConversationNotice(cohort.conversationId, `✗ ${errorMessage(error)}`);
  }
  log.warn(
    `[agent-bus] cohort ${cohort.cohortId}: ${cohort.members.length} replies not delivered live to ${sender.kind} session ${sender.sessionId}; kept for read-verdict`,
  );
  facade.showConversationNotice(
    cohort.conversationId,
    'Forge reply was not seen live; it is available with forge.sh read-verdict.',
  );
  facade.emitHostActivity?.({
    conversationId: cohort.conversationId,
    text: `Forge replies were not seen live by ${agentDisplayName(sender.kind)} (${sender.title}); ${cohort.members.length} answers are available with forge.sh read-verdict.`,
  });
  // A live session that refused the send is not woken: that is a second writer.
  return { delivered: false, ...(failed ? {} : { unseen: message }) };
}
