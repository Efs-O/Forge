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
import { settleRecoveryReply, type AnsweredSenders } from './recoveryReplySettlement';
import { recoverPendingReplies, announceWaitingVerdicts } from './pendingReplyRecovery';
import type { SenderWake } from './senderWakeRequest';

/** The exchange log and its lock, beside the bus folder `root` names. */
function busLogPaths(root: string): ExchangeLogPaths {
  return {
    log: path.join(root, EXCHANGES_LOG_NAME),
    lock: path.join(root, 'exchanges.lock'),
  };
}

/** Rule 2's per-turn record: the senders the normal reply path answered in the
 *  turn now finishing. Round 7 keys each record by the exchange that produced
 *  it (`pendingReplyId`), so a retire removes only the cancelled or requeued
 *  turn's own record: a same-sender follow-up withdrawn while the sender's
 *  other turn runs no longer erases that turn's record (round-6 finding 1). */
type AnsweredSenderLedger = {
  record(turn: AgentTurnEvent | SettlementTurn): void;
  retire(pendingReplyId: string): void;
  senders: AnsweredSenders;
};

function makeAnsweredSenderLedger(): AnsweredSenderLedger {
  const ledger = new Map<string, { conversationId: string; senderSessionId: string }>();
  return {
    record: (turn) => {
      if (!turn.pendingReplyId || !turn.targetConversationId || !turn.sender?.sessionId) return;
      ledger.set(turn.pendingReplyId, {
        conversationId: turn.targetConversationId,
        senderSessionId: turn.sender.sessionId,
      });
    },
    retire: (pendingReplyId) => {
      // Round 6: a turn that ends without a settle — cancelled or requeued —
      // must not leave its start behind for the next wake's rule-2 check.
      // Round 7 retires by the exchange, so only that exchange's record goes:
      // a start never recorded (a withdrawal before the turn ran) retires
      // nothing, and the same sender's other live records survive.
      ledger.delete(pendingReplyId);
    },
    senders: {
      has: (conversationId, sender) => {
        for (const row of ledger.values())
          if (row.conversationId === conversationId && row.senderSessionId === sender.sessionId)
            return true;
        return false;
      },
      clear: (conversationId) => {
        for (const [exchangeId, row] of ledger)
          if (row.conversationId === conversationId) ledger.delete(exchangeId);
      },
    },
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

/** The turn-event handlers, each wired to only what it acts on, plus the
 *  single-exchange finish the batch's per-turn settle shares with
 *  `onAgentTurnFinished`. Split out of `makeAgentReplyLifecycle` so that the
 *  composition point stays a reader-sized list of its parts. The retire on a
 *  failed end lives in the handler and not in the finish: the batch records
 *  every member first, and the conversation settle that follows reads those
 *  records (round-5 finding 1), so a batched failed end must not retire them
 *  mid-flight. Round 6 added the two ends that never settle — cancel and
 *  busy-requeue — as retire points here, so the record cannot leak into the
 *  next wake; round 7 keys those retires by the exchange, so one sender's
 *  queued cancellation cannot erase another of its running records. */
function makeTurnHandlers(deps: {
  root: string;
  logPaths: ExchangeLogPaths;
  workspaceRoot: string;
  pending: PendingAgentReplies;
  runtime: AskAgentRuntime;
  getFacade(): HostConversations & HostAgentRouting & HostActivity;
  jobsRunning(conversationId: string): boolean;
  answeredLedger: AnsweredSenderLedger;
  showWarning: (message: string) => void;
  hasPendingBackgroundExit?: ((conversationId: string) => boolean) | undefined;
  wakeSender?: SenderWake | undefined;
  armBackgroundReply(record: PendingAgentReply, end: BusTurnEnd): boolean;
}) {
  const finish = (turn: AgentAnsweredTurn, end: BusTurnEnd): Promise<void> =>
    agentTurnFinished(turn, end, {
      root: deps.root,
      logPaths: deps.logPaths,
      pending: deps.pending,
      runtime: deps.runtime,
      getFacade: deps.getFacade,
      armBackgroundReply: deps.armBackgroundReply,
      wakeSender: deps.wakeSender,
    });
  const handlers = {
    onConversationTurnFinished: async (conversationId: string, end: BusTurnEnd): Promise<void> =>
      settleRecoveryReply(conversationId, end, {
        root: deps.root,
        logPaths: deps.logPaths,
        pending: deps.pending,
        runtime: deps.runtime,
        getFacade: deps.getFacade,
        jobsRunning: deps.jobsRunning,
        answeredSenders: deps.answeredLedger.senders,
        hasPendingBackgroundExit: deps.hasPendingBackgroundExit,
        wakeSender: deps.wakeSender,
      }),
    onAgentTurnStarted: (turn: AgentTurnEvent): void => {
      deps.answeredLedger.record(turn);
      agentTurnStarted(turn, { pending: deps.pending, getFacade: deps.getFacade });
    },
    onAgentTurnFinished: async (turn: AgentAnsweredTurn, end: BusTurnEnd): Promise<void> => {
      // Round-5 finding 1: a failed single-exchange end never reaches the
      // settle that spends the record — a preflight refusal or a failed submit
      // returns before notifyConversationSettled runs — so retire it here, or
      // the leak makes the next wake turn count the route answered without
      // delivering. The batch's settleOne bypasses this: its records are what
      // the conversation settle that follows reads.
      if (end.kind === 'failed' && turn.targetConversationId)
        deps.answeredLedger.senders.clear(turn.targetConversationId);
      await finish(turn, end);
    },
    onAgentTurnCancelled: async (turn: AgentAnsweredTurn): Promise<void> => {
      // Round-6 finding 1: a cancelled turn never reaches the settle that
      // spends the record — the withdrawal fires this handler and nothing
      // else. Retire the start's record now, or the next wake turn counts the
      // route answered without delivering. Round 7 retires by the exchange, so
      // cancelling a queued message of a sender whose other turn runs erases
      // only the cancelled message's record, never the running one's. A start
      // that was never recorded (withdrawn before it ran) has nothing to retire.
      if (turn.pendingReplyId) deps.answeredLedger.retire(turn.pendingReplyId);
      await agentTurnCancelled(turn, {
        logPaths: deps.logPaths,
        workspaceRoot: deps.workspaceRoot,
        pending: deps.pending,
        showWarning: deps.showWarning,
      });
    },
    // Round-6 finding 1: the busy-requeue path hands the item back to the queue
    // with no turn event, so the start's record would sit until the retry
    // records it again — and a wake settling in between would count the route
    // answered without delivering. Retire it now; the retried start records it
    // again. The inbox reaches this handler through the lifecycle spread.
    onAgentRunRequeued: (turn: AgentTurnEvent): void => {
      if (turn.pendingReplyId) deps.answeredLedger.retire(turn.pendingReplyId);
    },
  };
  return { finish, handlers };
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
  /** True when one of this chat's running background jobs started at or before
   *  `armedAt`, the moment its background route was armed (round-5 finding 3):
   *  a route with no such job ended its job without a wake, and a new sender's
   *  arming takes it over. Absent means "never stale", the keep branch every
   *  existing caller runs. */
  hasRunningBackgroundJobBefore?: (conversationId: string, armedAt: number) => boolean;
  /** True while a background-exit notice is still queued for this chat
   *  (recovery-reply routing, rule 3), so the route survives the turn that
   *  just judged it. Absent means "none". Injected, because the inbox is a
   *  sidebar instance this file imports none of. */
  hasPendingBackgroundExit?: (conversationId: string) => boolean;
  /** Resumes a CLI sender that is no longer live with its answer. */
  wakeSender?: SenderWake;
}) {
  const logPaths = busLogPaths(options.root);
  const jobsRunning = (conversationId: string): boolean =>
    options.hasRunningBackgroundJobs?.(conversationId) ?? false;
  // Rule 2's per-turn record, built once and recorded at every delivery path.
  const answeredLedger = makeAnsweredSenderLedger();
  /** A bus turn that settled `completed` while the chat still has a job running
   *  promises that job's answer too, so the chat keeps a `background-job` route
   *  for the turn its exit notice wakes; a cancelled or failed turn promises
   *  nothing and arms nothing. Returns whether it armed, so the caller can end
   *  the reply it sends with the sentence that promises the later answer. */
  const armBackgroundReply = (record: PendingAgentReply, end: BusTurnEnd): boolean => {
    if (end.kind !== 'completed' || !jobsRunning(record.conversationId)) return false;
    const facade = options.getFacade();
    // A route already armed keeps its owner: the pending answer belongs to the
    // sender the promise was made to, and a newer sender's turn end does not
    // take it over — that sender's own reply still reaches it through the
    // normal path. Round-5 finding 3: apply rule 3's test to it — it keeps its
    // owner while a job it was armed for still runs (one that started at or
    // before the arming baseline) or an exit notice is still queued for the
    // chat; with neither, its job ended with no wake and the new sender's
    // promise takes it over. Absent injections read as "never stale" and "no
    // notice", the keep branch. Returns whether this record is the one the
    // route answers, so the caller promises the later answer only to that
    // sender.
    const existing = facade.getConversation(record.conversationId)?.recoveryReplyRoute;
    if (existing?.reason === 'background-job') {
      const armedForRunningJob =
        options.hasRunningBackgroundJobBefore?.(record.conversationId, existing.createdAt) ?? true;
      const noticeQueued = options.hasPendingBackgroundExit?.(record.conversationId) ?? false;
      if (armedForRunningJob || noticeQueued) return false;
    }
    facade.setRecoveryReplyRoute(record.conversationId, backgroundJobReplyRoute(record));
    return true;
  };
  const { handlers, finish } = makeTurnHandlers({
    root: options.root,
    logPaths,
    workspaceRoot: options.workspaceRoot,
    pending: options.pending,
    runtime: options.runtime,
    getFacade: options.getFacade,
    jobsRunning,
    answeredLedger,
    showWarning: options.showWarning,
    hasPendingBackgroundExit: options.hasPendingBackgroundExit,
    wakeSender: options.wakeSender,
    armBackgroundReply,
  });
  const batch = makeAgentReplyBatch({
    root: options.root,
    logPaths,
    workspaceRoot: options.workspaceRoot,
    pending: options.pending,
    // A cohort file this build can no longer read is quarantined aside and
    // named here, so the owner hears why one settlement stopped replaying.
    cohorts: new ReplyCohorts(options.root, Date.now, process.pid, options.showWarning),
    runtime: options.runtime,
    getFacade: options.getFacade,
    isOwnerAlive: options.isOwnerAlive,
    showWarning: options.showWarning,
    wakeSender: options.wakeSender,
    settleOne: async (turn, end) => {
      answeredLedger.record(turn);
      // Finding 1: no retire on a failed end here — the batch's records are
      // what the conversation settle that follows reads.
      await finish(turn, end);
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
