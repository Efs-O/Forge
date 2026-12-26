/**
 * Driving a reply cohort from whatever phase it is in to gone, and finishing
 * the cohorts whose owning window no longer exists.
 *
 * Split out of `makeAgentReplyBatch` (clone-ready plan function wave). The
 * batch groups the exchanges and decides which path settles them; this file
 * owns the phase machine, the transport row that reports the live attempt, and
 * the claim-or-skip rule that keeps two windows from finishing one cohort.
 */
import { appendEvent, type ExchangeLogPaths } from '../state/exchangeLog';
import type { HostActivity, HostAgentRouting } from '../../sidebar/hostFacadeRoles';
import type { PendingAgentReplies } from './pendingAgentReplies';
import type { AskAgentRuntime } from './askAgentService';
import type { ReplyCohort, ReplyCohorts } from './replyCohorts';
import { expandCohortMember } from './agentReplyCohortMembers';
import { deliverCohortGroup } from './agentReplyCohortDelivery';
import { turnAnswerText } from './agentTurnReplyEvents';
import { turnVerdictDetail, turnVerdictState } from '../state/deliveryState';
import { errorMessage } from '../../util/describeError';
import { forgeChatWake, type SenderWake } from './senderWakeRequest';

/** Everything the phase machine touches: the cohort store, the pending
 *  registry, the exchange log, and the transport a live attempt needs. */
export type CohortParts = {
  root: string;
  logPaths: ExchangeLogPaths;
  pending: PendingAgentReplies;
  cohorts: ReplyCohorts;
  runtime: AskAgentRuntime;
  getFacade(): HostAgentRouting & HostActivity;
  showWarning(message: string): void;
  wakeSender?: SenderWake | undefined;
};

/** Wake the sender a group could not reach, superseding every member's verdict. */
async function wakeCohortSender(
  cohort: ReplyCohort,
  message: string,
  wakeSender: SenderWake,
): Promise<void> {
  await wakeSender(
    forgeChatWake({
      asker: cohort.members[0].pending.sender,
      conversationId: cohort.conversationId,
      message,
      exchanges: cohort.members.map((member) => ({
        exchangeId: member.exchangeId,
        workspace: cohort.workspace,
        conversation: cohort.conversationId,
        from: member.pending.sender.kind,
        senderSessionId: member.pending.sender.sessionId,
      })),
    }),
  );
}

/** The transport row: what the live attempt actually did, keyed by cohort and
 *  exchange so a replay cannot write it twice, and the newest verdict is the
 *  truth a start-up notice reads. */
async function appendTransportEvent(
  cohort: ReplyCohort,
  exchangeId: string,
  delivered: boolean,
  logPaths: ExchangeLogPaths,
): Promise<void> {
  const member = cohort.members.find((item) => item.exchangeId === exchangeId);
  if (!member) throw new Error(`reply cohort ${cohort.cohortId} has no member ${exchangeId}.`);
  await appendEvent(logPaths, {
    eventId: `transport-verdict-${cohort.cohortId}-${exchangeId}`,
    ts: Date.now(),
    exchangeId,
    workspace: cohort.workspace,
    conversation: cohort.conversationId,
    from: member.pending.sender.kind,
    senderSessionId: member.pending.sender.sessionId,
    type: 'verdict',
    state: turnVerdictState(cohort.end.kind),
    detail:
      member.pending.collect && cohort.end.kind === 'completed'
        ? 'answer retained for read-verdict'
        : turnVerdictDetail(cohort.end, delivered),
  });
}

/** Every member's live-attempt outcome, in the order the machine recorded it.
 *  A disposition is set for each member on every path, so an absent one means
 *  the machine moved on without it: read that as not delivered. */
function dispositionOf(dispositions: Map<string, boolean>, exchangeId: string): boolean {
  return dispositions.get(exchangeId) ?? false;
}

/**
 * Drive one cohort from whatever phase it is in to gone. Every step is
 * idempotent, so this doubles as the crash-recovery path: expansion replays
 * without rewriting an artifact that is already there or duplicating a row, a
 * cohort that already knows its transport outcome does not send again, and the
 * cohort file is the last thing removed.
 */
export async function settleCohort(
  cohort: ReplyCohort,
  armed = false,
  parts: CohortParts,
): Promise<void> {
  const answer = turnAnswerText(cohort.chatTitle, cohort.end);
  for (const member of cohort.members)
    await expandCohortMember(cohort, member, answer, {
      pending: parts.pending,
      root: parts.root,
      logPaths: parts.logPaths,
    });
  let current = cohort;
  if (current.phase === 'expanding') current = parts.cohorts.update(current, { phase: 'expanded' });
  const dispositions = new Map<string, boolean>();
  let unseen: string | undefined;
  if (current.phase === 'delivered' || current.phase === 'cleaning') {
    for (const member of current.members) {
      if (!member.disposition)
        throw new Error(
          `reply cohort ${current.cohortId} is past its live attempt but member ${member.exchangeId} has no recorded outcome.`,
        );
      dispositions.set(member.exchangeId, member.disposition.delivered);
    }
  } else if (parts.pending.expired({ createdAt: current.createdAt })) {
    parts.showWarning(
      `Reply cohort ${current.cohortId} expired after 24 hours; its ${current.members.length} answers are kept for read-verdict without another live attempt.`,
    );
    for (const member of current.members) dispositions.set(member.exchangeId, false);
  } else {
    const sent = await deliverCohortGroup(current, answer, armed, {
      runtime: parts.runtime,
      getFacade: parts.getFacade,
      showWarning: parts.showWarning,
    });
    unseen = sent.unseen;
    for (const member of current.members) dispositions.set(member.exchangeId, sent.delivered);
  }
  if (current.phase !== 'delivered' && current.phase !== 'cleaning') {
    current = parts.cohorts.update(current, {
      phase: 'delivered',
      members: current.members.map((member) => ({
        ...member,
        disposition: { delivered: dispositionOf(dispositions, member.exchangeId) },
      })),
    });
  }
  for (const member of current.members)
    await appendTransportEvent(
      current,
      member.exchangeId,
      dispositionOf(dispositions, member.exchangeId),
      parts.logPaths,
    );
  if (current.phase !== 'cleaning') current = parts.cohorts.update(current, { phase: 'cleaning' });
  for (const member of current.members) parts.pending.remove(member.exchangeId);
  parts.cohorts.remove(current.cohortId);
  const answered = turnVerdictState(current.end.kind) === 'completed';
  if (unseen !== undefined && answered && parts.wakeSender)
    await wakeCohortSender(current, unseen, parts.wakeSender);
}

/**
 * Finish the cohorts whose owning window is gone, and report every exchange id
 * a cohort owns — including the ones left for a live owner — so ordinary
 * pending-reply recovery cannot rewrite a cohort member as "Forge restarted
 * before answering".
 */
export async function recoverReplyCohorts(parts: {
  workspaceRoot: string;
  cohorts: ReplyCohorts;
  isOwnerAlive?: ((pid: number) => boolean) | undefined;
  showWarning(message: string): void;
  settleCohort(cohort: ReplyCohort, armed?: boolean): Promise<void>;
}): Promise<string[]> {
  let cohorts: ReplyCohort[];
  try {
    cohorts = parts.cohorts.list();
  } catch (error) {
    parts.showWarning(`Forge could not read the reply cohorts: ${errorMessage(error)}`);
    throw error; // Unknown ownership must block ordinary pending recovery.
  }
  const owned: string[] = [];
  for (const cohort of cohorts) {
    if (cohort.workspace !== parts.workspaceRoot) continue;
    owned.push(...cohort.members.map((member) => member.exchangeId));
    // A settlement this machine is still running belongs to its own window.
    try {
      const claimed = parts.cohorts.claim(cohort.cohortId, parts.isOwnerAlive);
      if (!claimed) continue;
      try {
        await parts.settleCohort(claimed);
      } finally {
        parts.cohorts.releaseClaim(cohort.cohortId);
      }
    } catch (error) {
      parts.showWarning(
        `Forge could not finish reply cohort ${cohort.cohortId}: ${errorMessage(error)}. It is kept and retried at the next start-up.`,
      );
    }
  }
  return owned;
}
