import * as path from 'path';
import type { BusTurnEnd } from '../bus/agentInbox';
import { EXCHANGES_LOG_NAME, appendEvent, type ExchangeLogPaths } from '../state/exchangeLog';
import type {
  HostActivity,
  HostAgentRouting,
  HostConversations,
} from '../../sidebar/hostFacadeRoles';
import type { PendingAgentReply, PendingAgentReplies } from './pendingAgentReplies';
import { backgroundJobReplyRoute } from './pendingAgentReplies';
import type { AskAgentRuntime } from './askAgentService';
import { makeAgentReplyBatch, type SettlementTurn } from './agentReplyBatch';
import { ReplyCohorts } from './replyCohorts';
import {
  agentTurnStarted,
  agentTurnFinished,
  agentTurnCancelled,
  type AgentTurnEvent,
  type AgentAnsweredTurn,
} from './agentTurnReplyEvents';
import { settleRecoveryReply } from './recoveryReplySettlement';
import { recoverPendingReplies, announceWaitingVerdicts } from './pendingReplyRecovery';

/** The exchange log and its lock, beside the bus folder `root` names. */
function busLogPaths(root: string): ExchangeLogPaths {
  return {
    log: path.join(root, EXCHANGES_LOG_NAME),
    lock: path.join(root, 'exchanges.lock'),
  };
}

export async function recordAcceptedInboundReply(
  root: string,
  record: PendingAgentReply,
): Promise<void> {
  await appendEvent(busLogPaths(root), {
    eventId: record.exchangeId,
    ts: record.createdAt,
    exchangeId: record.exchangeId,
    workspace: record.workspace,
    conversation: record.conversationId,
    from: record.sender.kind,
    senderSessionId: record.sender.sessionId,
    type: 'message',
    state: 'accepted',
  });
}

/**
 * The inbound side of the agent bus: what each turn event does with the reply
 * it owes its sender, plus the two start-up passes that finish work a previous
 * window left behind.
 *
 * Each behaviour lives with the code that owns it — the turn events in
 * `agentTurnReplyEvents`, the recovery-route answer in
 * `recoveryReplySettlement`, the start-up passes in `pendingReplyRecovery`, the
 * multi-exchange cohorts in `agentReplyBatch`. This is the composition point:
 * it builds the exchange log paths once, owns the background-job arming the
 * single and batch paths share, and wires each part to only what it acts on.
 */
export function makeAgentReplyLifecycle(options: {
  root: string;
  workspaceRoot: string;
  pending: PendingAgentReplies;
  runtime: AskAgentRuntime;
  getFacade(): HostConversations & HostAgentRouting & HostActivity;
  isOwnerAlive?: (pid: number) => boolean;
  showWarning: (message: string) => void;
  /** True when one of this chat's background jobs is still running. Injected,
   *  because the manager is a singleton in `src/tools` and `src/agentMesh/links`
   *  imports none. Absent means "never", which is how every existing caller runs. */
  hasRunningBackgroundJobs?: (conversationId: string) => boolean;
}) {
  const logPaths = busLogPaths(options.root);
  const jobsRunning = (conversationId: string): boolean =>
    options.hasRunningBackgroundJobs?.(conversationId) ?? false;
  /** A bus turn that settled `completed` while the chat still has a job running
   *  promises that job's answer too, so the chat keeps a `background-job` route
   *  for the turn its exit notice wakes; a cancelled or failed turn promises
   *  nothing and arms nothing. Returns whether it armed, so the caller can end
   *  the reply it sends with the sentence that promises the later answer. */
  const armBackgroundReply = (record: PendingAgentReply, end: BusTurnEnd): boolean => {
    if (end.kind !== 'completed' || !jobsRunning(record.conversationId)) return false;
    options
      .getFacade()
      .setRecoveryReplyRoute(record.conversationId, backgroundJobReplyRoute(record));
    return true;
  };
  const handlers = {
    onConversationTurnFinished: async (conversationId: string, end: BusTurnEnd): Promise<void> =>
      settleRecoveryReply(conversationId, end, {
        root: options.root,
        logPaths,
        pending: options.pending,
        runtime: options.runtime,
        getFacade: options.getFacade,
        jobsRunning,
      }),
    onAgentTurnStarted: (turn: AgentTurnEvent): void =>
      agentTurnStarted(turn, { pending: options.pending, getFacade: options.getFacade }),
    onAgentTurnFinished: async (turn: AgentAnsweredTurn, end: BusTurnEnd): Promise<void> =>
      agentTurnFinished(turn, end, {
        root: options.root,
        logPaths,
        pending: options.pending,
        runtime: options.runtime,
        getFacade: options.getFacade,
        armBackgroundReply,
      }),
    onAgentTurnCancelled: async (turn: AgentAnsweredTurn): Promise<void> =>
      agentTurnCancelled(turn, {
        logPaths,
        workspaceRoot: options.workspaceRoot,
        pending: options.pending,
        showWarning: options.showWarning,
      }),
  };
  const batch = makeAgentReplyBatch({
    root: options.root,
    logPaths,
    workspaceRoot: options.workspaceRoot,
    pending: options.pending,
    cohorts: new ReplyCohorts(options.root),
    runtime: options.runtime,
    getFacade: options.getFacade,
    isOwnerAlive: options.isOwnerAlive,
    showWarning: options.showWarning,
    settleOne: async (turn, end) => {
      await handlers.onAgentTurnFinished(turn, end);
    },
    armBackgroundReply,
  });
  return {
    ...handlers,
    /** Settle claimed exchanges by exact workspace, chat, sender kind, and sender session.
     * Persist a replayable cohort and every member's verdict before one live send; singleton groups remain valid.
     */
    onAgentTurnsFinished: async (
      turns: readonly SettlementTurn[],
      end: BusTurnEnd,
    ): Promise<void> => {
      await batch.settle(turns, end);
    },
    recover: async (): Promise<void> =>
      recoverPendingReplies({
        workspaceRoot: options.workspaceRoot,
        pending: options.pending,
        getFacade: options.getFacade,
        isOwnerAlive: options.isOwnerAlive,
        showWarning: options.showWarning,
        recoverCohorts: () => batch.recoverCohorts(),
        settleFinishedTurn: handlers.onAgentTurnFinished,
      }),
    announceWaitingVerdicts: async (): Promise<void> =>
      announceWaitingVerdicts({
        root: options.root,
        runtime: options.runtime,
        getFacade: options.getFacade,
      }),
  };
}
