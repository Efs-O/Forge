/**
 * What a window does with linked-agent replies it did not finish itself:
 * `recoverPendingReplies` settles the exchanges whose owning process is gone
 * (after the durable cohorts have claimed theirs), and
 * `announceWaitingVerdicts` hands over, once, the answers that were retained
 * for a session that is only now here.
 *
 * Split out of `makeAgentReplyLifecycle` (clone-ready plan function wave); the
 * lifecycle still owns the batch and the single-turn settle path, and passes
 * them in by name.
 */
import type { BusTurnEnd } from '../bus/agentInbox';
import { processIsAlive } from '../bus/windowEndpoints';
import { waitingVerdictNoticeSentence, waitingVerdictsForSession } from '../state/verdictArtifact';
import type {
  HostActivity,
  HostAgentRouting,
  HostConversations,
} from '../../sidebar/hostFacadeRoles';
import type { PendingAgentReplies } from './pendingAgentReplies';
import type { AskAgentRuntime } from './askAgentService';
import { deliverAgentReply } from './askAgentService';
import { agentDisplayName, agentKindSchema } from './chatAgentLinks';
import type { AgentAnsweredTurn } from './agentTurnReplyEvents';
import { getLogger } from '../../util/logger';
import { errorMessage } from '../../util/describeError';

const log = getLogger();

/** The host this window shows the recovered chats in. */
type Facade = HostConversations & HostAgentRouting & HostActivity;

/** What restart recovery needs: the pending registry, the window it recovers
 *  for, the cohort owner that answers first, and the settled-turn path. */
export type RecoveryParts = {
  workspaceRoot: string;
  pending: PendingAgentReplies;
  getFacade(): Facade;
  isOwnerAlive?: ((pid: number) => boolean) | undefined;
  showWarning(message: string): void;
  /** Finish the cohorts whose owning window is gone, and report every exchange
   *  a cohort owns, so ordinary recovery cannot rewrite a cohort member. */
  recoverCohorts(): Promise<string[]>;
  /** The single-exchange settle path, for the record this loop just finished. */
  settleFinishedTurn(turn: AgentAnsweredTurn, end: BusTurnEnd): Promise<void>;
};

/** Settle every pending exchange this workspace owns and no live process is
 *  answering. Cohorts go first, and their members are excluded from this loop
 *  even when a cohort could not be finished here: rewriting a cohort member as
 *  "Forge restarted before answering" would throw away the answer its
 *  snapshot already holds. */
export async function recoverPendingReplies(parts: RecoveryParts): Promise<void> {
  let cohortOwned: Set<string>;
  try {
    cohortOwned = new Set(await parts.recoverCohorts());
  } catch (error) {
    // Ownership could not be established; leave pending outcomes intact. The
    // stop stays, but it is not silent: a quiet return reads as "nothing to
    // recover", and the owner deserves to know the pass was skipped.
    parts.showWarning(
      `Forge could not establish which replies the durable cohorts own, so pending replies are left untouched and will be retried at the next start-up: ${errorMessage(error)}`,
    );
    return;
  }
  for (const record of parts.pending.list().sort((a, b) => a.createdAt - b.createdAt)) {
    if (record.workspace !== parts.workspaceRoot) continue;
    if (cohortOwned.has(record.exchangeId)) continue;
    try {
      const facade = parts.getFacade();
      const known = facade.status().conversations.some((item) => item.id === record.conversationId);
      if (!known) throw new Error(`Chat "${record.conversationId}" is not known in this window.`);
      if (parts.pending.expired(record)) {
        facade.showConversationNotice(
          record.conversationId,
          `Pending reply for ${agentDisplayName(record.sender.kind)} session "${record.sender.title}" expired after 24 hours.`,
        );
        parts.pending.remove(record.exchangeId);
        continue;
      }
      if ((parts.isOwnerAlive ?? processIsAlive)(record.ownerPid)) continue;
      await facade.restoreConversation(record.conversationId, { activate: false });
      const recovered =
        record.state === 'finished'
          ? record
          : parts.pending.markFinished(record.exchangeId, {
              kind: 'failed',
              text: 'Forge restarted before answering.',
            });
      if (record.state !== 'finished') {
        const route = {
          exchangeId: record.exchangeId,
          sender: record.sender,
          conversationId: record.conversationId,
          workspace: record.workspace,
          createdAt: record.createdAt,
          ...(record.collect ? { collect: true } : {}),
        };
        facade.setRecoveryReplyRoute(record.conversationId, route);
        if (!record.collect)
          facade.showConversationNotice(
            record.conversationId,
            `Forge restarted before answering. The next message you send in this chat will send its answer back to the ${agentDisplayName(record.sender.kind)} session "${record.sender.title}".`,
          );
      }
      await parts.settleFinishedTurn(
        {
          pendingReplyId: recovered.exchangeId,
          targetConversationId: recovered.conversationId,
          sender: recovered.sender,
        },
        {
          kind: recovered.outcome?.kind ?? 'failed',
          ...(record.state !== 'finished' ? { error: 'Forge restarted before answering' } : {}),
          ...(recovered.outcome?.text ? { finalText: recovered.outcome.text } : {}),
        },
      );
    } catch (error) {
      parts.showWarning(
        `Forge could not recover pending reply ${record.exchangeId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/** Announce retained answers once at startup, only to the session matching the
 *  exchange's linked chat. Attempt once; the route announces the same answer
 *  when a future call arrives if startup delivery fails. */
export async function announceWaitingVerdicts(parts: {
  root: string;
  runtime: AskAgentRuntime;
  getFacade(): Facade;
}): Promise<void> {
  const waiting = waitingVerdictsForSession(
    parts.root,
    undefined,
    Date.now(),
    (conversationId) =>
      parts
        .getFacade()
        .status()
        .conversations.find((item) => item.id === conversationId)?.title,
  );
  for (const verdict of waiting) {
    const kind = agentKindSchema.safeParse(verdict.from.toLowerCase());
    // No chat recorded, or a sender alias that is not one of the three agent
    // kinds: either way this window has nothing to hand the answer to.
    if (!kind.success || verdict.conversationId === undefined) continue;
    try {
      const facade = parts.getFacade();
      const link = facade.getAgentLink(verdict.conversationId, kind.data);
      if (link?.sessionId !== verdict.senderSessionId) continue;
      await deliverAgentReply(
        parts.runtime,
        kind.data,
        link,
        waitingVerdictNoticeSentence(verdict),
        new AbortController().signal,
      );
    } catch (error) {
      log.warn(
        `[agent-bus] start-up notice for ${verdict.exchangeId} was not delivered: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
