import type { BusTurnEnd } from '../bus/agentInboxPrompt';
import type { ExchangeLogPaths } from '../state/exchangeLog';
import type { HostActivity, HostAgentRouting } from '../../sidebar/hostFacadeRoles';
import type { AgentSenderMetadata } from './chatAgentLinks';
import type { AskAgentRuntime } from './askAgentService';
import type { PendingAgentReply, PendingAgentReplies } from './pendingAgentReplies';
import type { ReplyCohorts } from './replyCohorts';
import { recoverReplyCohorts, settleCohort } from './agentReplyCohortPhases';
import { errorMessage } from '../../util/describeError';
import type { SenderWakeHook } from './senderWakeRequest';

/** One claimed inbound reply, as the inbox hands it over. */
export interface SettlementTurn {
  pendingReplyId?: string;
  targetConversationId?: string;
  sender?: AgentSenderMetadata;
}

/** The exchanges a batch settles together: one chat, one sender kind, one
 *  sender session. Never merged on answer text. */
function settlementGroupKey(record: PendingAgentReply): string {
  return JSON.stringify([
    record.workspace,
    record.conversationId,
    record.sender.kind,
    record.sender.sessionId,
  ]);
}

function groupSettlementRecords(records: readonly PendingAgentReply[]): PendingAgentReply[][] {
  const groups = new Map<string, PendingAgentReply[]>();
  for (const record of records) {
    const key = settlementGroupKey(record);
    const group = groups.get(key);
    if (group) group.push(record);
    else groups.set(key, [record]);
  }
  // Directory order is not creation order, and the ids a sender reads back
  // should not depend on it: each group is ordered by when its message arrived.
  for (const group of groups.values())
    group.sort(
      (a, b) => a.createdAt - b.createdAt || a.exchangeId.localeCompare(b.exchangeId, 'en'),
    );
  return [...groups.values()];
}

export interface AgentReplyBatchDeps extends SenderWakeHook {
  root: string;
  /** The exchange log and its lock, built once by the owner of this batch. */
  logPaths: ExchangeLogPaths;
  workspaceRoot: string;
  pending: PendingAgentReplies;
  cohorts: ReplyCohorts;
  runtime: AskAgentRuntime;
  getFacade(): HostAgentRouting & HostActivity;
  isOwnerAlive?: ((pid: number) => boolean) | undefined;
  showWarning(message: string): void;
  /** The existing single-exchange path; never a persistence-error fallback. */
  settleOne(turn: SettlementTurn, end: BusTurnEnd): Promise<void>;
  /** Arm the chat's `background-job` reply route for a settled exchange whose
   *  chat still has a job running; true when armed, so the answer this group
   *  delivers can promise the later one. Owned by `agentReplyLifecycle`. */
  armBackgroundReply?(record: PendingAgentReply, end: BusTurnEnd): boolean;
}

/**
 * Bounded multi-reply settlement: group the claimed exchanges, give each group
 * one durable cohort and one live send, and let a single exchange keep the
 * single-exchange contract.
 *
 * Split out of one 279-line factory (clone-ready plan function wave). The
 * member's durable state is `agentReplyCohortMembers`, the live send is
 * `agentReplyCohortDelivery`, and the phase machine that carries a cohort to
 * gone is `agentReplyCohortPhases`. What is left here is the grouping and the
 * choice of path, which is what a reader needs to follow the batch.
 */
export function makeAgentReplyBatch(deps: AgentReplyBatchDeps) {
  function turnFromRecord(record: PendingAgentReply): SettlementTurn {
    return {
      pendingReplyId: record.exchangeId,
      targetConversationId: record.conversationId,
      sender: record.sender,
    };
  }

  function chatTitleFor(conversationId: string): string {
    const title = deps
      .getFacade()
      .status()
      .conversations.find((item) => item.id === conversationId)?.title;
    if (!title)
      throw new Error(`Chat ${conversationId} disappeared before its replies could be settled.`);
    return title;
  }

  /** A failed inventory leaves the exact logical settlement with its caller. */
  function readRecords(turns: readonly SettlementTurn[]): Map<string, PendingAgentReply> {
    const ids = new Set(
      turns.map((turn) => turn.pendingReplyId).filter((id): id is string => Boolean(id)),
    );
    if (ids.size === 0) return new Map();
    return new Map(
      deps.pending
        .list()
        .filter((record) => ids.has(record.exchangeId))
        .map((record) => [record.exchangeId, record]),
    );
  }

  async function settleGroup(records: PendingAgentReply[], end: BusTurnEnd): Promise<void> {
    const chatTitle = chatTitleFor(records[0].conversationId);
    // Armed before the live attempt: a job that finishes during the delivery
    // must already find the route. Newest member = the exchange the sender waits on.
    const armed = deps.armBackgroundReply?.(records[records.length - 1], end) ?? false;
    // Before this succeeds the caller must retain the original logical outcome.
    const cohort = deps.cohorts.create({ members: records, chatTitle, end });
    try {
      await settleCohort(cohort, armed, deps);
    } catch (error) {
      deps.showWarning(
        `Forge could not finish the reply cohort ${cohort.cohortId}; it remains durable: ${errorMessage(error)}`,
      );
    }
  }

  async function settle(turns: readonly SettlementTurn[], end: BusTurnEnd): Promise<void> {
    const records = readRecords(turns);
    // A previous attempt may have persisted some groups before another group's
    // create failed. Those groups already have their original authoritative end.
    for (const cohort of deps.cohorts.list())
      for (const member of cohort.members) records.delete(member.exchangeId);
    const groups = groupSettlementRecords([...records.values()]);
    for (const turn of turns) {
      if (turn.pendingReplyId && records.has(turn.pendingReplyId)) continue;
      if (turn.pendingReplyId) continue; // Already settled by an earlier retry.
      // Nothing of its own left to batch: a turn with no pending record goes
      // through the individual path, which is what settled it before batches.
      try {
        await deps.settleOne(turn, end);
      } catch (error) {
        deps.showWarning(
          `Forge could not settle reply ${turn.pendingReplyId ?? '(no id)'}: ${errorMessage(error)}`,
        );
      }
    }
    // One group whose chat vanished, or whose snapshot could not be written,
    // must not skip the groups behind it: each is its own settlement, and the
    // ones that landed are already durable cohorts the retry skips. The caller
    // still sees a throw, so it re-queues the whole turn.
    const failedGroups: string[] = [];
    for (const group of groups) {
      if (group.length === 1) {
        // One exchange already has one authoritative record — its own pending
        // file — so it keeps the single-exchange contract.
        try {
          await deps.settleOne(turnFromRecord(group[0]), end);
        } catch (error) {
          deps.showWarning(
            `Forge could not settle reply ${group[0].exchangeId}: ${errorMessage(error)}`,
          );
        }
        continue;
      }
      try {
        await settleGroup(group, end);
      } catch (error) {
        failedGroups.push(
          `${group.map((record) => record.exchangeId).join(', ')}: ${errorMessage(error)}`,
        );
      }
    }
    if (failedGroups.length > 0)
      throw new Error(`Forge could not settle every reply group: ${failedGroups.join('; ')}`);
  }

  return {
    settle,
    recoverCohorts: (): Promise<string[]> =>
      recoverReplyCohorts({
        workspaceRoot: deps.workspaceRoot,
        cohorts: deps.cohorts,
        isOwnerAlive: deps.isOwnerAlive,
        showWarning: deps.showWarning,
        settleCohort: (cohort, armed) => settleCohort(cohort, armed, deps),
      }),
  };
}
