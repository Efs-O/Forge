/**
 * What each linked-agent turn event does with the reply that turn owes its
 * sender: `started` marks the exchange running and tells the chat the message
 * landed, `finished` delivers the answer live or retains it for
 * `forge.sh read-verdict`, and `cancelled` records a withdrawal the sender
 * made with `forge.sh cancel`.
 *
 * These are the three agent-turn handlers split out of
 * `makeAgentReplyLifecycle` (clone-ready plan function wave). The lifecycle
 * still owns the recovery routes, the batch and the background-job arming, and
 * hands each handler only the collaborators its event acts on.
 */
import type { BusTurnEnd } from '../bus/agentInbox';
import { appendEvent, type ExchangeLogPaths } from '../state/exchangeLog';
import { writeReplyArtifact, verdictEventId } from '../state/verdictArtifact';
import type {
  HostActivity,
  HostAgentRouting,
  HostConversations,
} from '../../sidebar/hostFacadeRoles';
import type { PendingAgentReply, PendingAgentReplies } from './pendingAgentReplies';
import { senderLink, withBackgroundJobPendingNotice } from './pendingAgentReplies';
import type { AskAgentRuntime } from './askAgentService';
import { deliverAgentReply } from './askAgentService';
import { agentDisplayName, type AgentKind } from './chatAgentLinks';
import { forgeChatWake, repliedText, type SenderWake } from './senderWakeRequest';
import { turnVerdictDetail, turnVerdictState } from '../state/deliveryState';
import { getLogger } from '../../util/logger';

const log = getLogger();

/** The host this window shows the answered chat in. */
type Facade = HostConversations & HostAgentRouting & HostActivity;

/** The answer text a turn's sender gets, whatever the batch shape; the cohort
 *  path answers with the same words, from this one home. */
export function turnAnswerText(chatTitle: string, end: BusTurnEnd): string {
  const finalText = end.finalText?.trim() ? end.finalText : undefined;
  return (
    finalText ??
    (end.kind === 'completed'
      ? `Forge (chat "${chatTitle}") finished without a final answer.`
      : `Forge ${end.kind}: ${end.error ?? 'no final answer'}`)
  );
}

/** The chat-side report for an answer that never reached its session: the log
 *  line that says where it went, the notice, and the activity row. A
 *  `collect`-mode record owes its sender no live delivery, so it says nothing. */
function reportUndeliveredReply(facade: Facade, record: PendingAgentReply): void {
  if (record.collect) return;
  // The prompt this chat answered promised the sender an automatic
  // delivery, and for a sender on another machine nothing will make one.
  // `forgeInboundPrompt` now refuses that promise in the prompt itself;
  // this is the other half — the log line that says where the answer went.
  log.warn(
    `[agent-bus] reply ${record.exchangeId} not delivered live to ${record.sender.kind} session ${record.sender.sessionId}; kept for read-verdict`,
  );
  facade.showConversationNotice(
    record.conversationId,
    'Forge reply was not seen live; it is available with forge.sh read-verdict.',
  );
  facade.emitHostActivity?.({
    conversationId: record.conversationId,
    text: `Forge reply was not seen live by ${agentDisplayName(record.sender.kind)} (${record.sender.title}); it is available with forge.sh read-verdict.`,
  });
}

/** The turn a delivered or withdrawn message belongs to. */
export interface AgentTurnEvent {
  pendingReplyId?: string;
  targetConversationId?: string;
  // The optional `sessionId` lets the lifecycle's answered-sender ledger key
  // this turn's sender (recovery-reply routing, rule 2); every real caller
  // carries one.
  sender?: { kind: AgentKind; title: string; sessionId?: string };
}

/** A turn whose answer has to reach a session, so it names that session too. */
export interface AgentAnsweredTurn extends AgentTurnEvent {
  sender?: { kind: AgentKind; sessionId: string; title: string };
}

/** The chat's notice that a delivered message arrived, and the record that
 *  marks it running so recovery cannot replay it. */
export function agentTurnStarted(
  turn: AgentTurnEvent,
  parts: { pending: PendingAgentReplies; getFacade(): Facade },
): void {
  if (!turn.pendingReplyId || !turn.sender || !turn.targetConversationId) return;
  parts.pending.markRunning(turn.pendingReplyId);
  const facade = parts.getFacade();
  const title = facade
    .status()
    .conversations.find((item) => item.id === turn.targetConversationId)?.title;
  if (!title)
    throw new Error(`Chat ${turn.targetConversationId} disappeared before its turn started.`);
  facade.showConversationNotice(
    turn.targetConversationId,
    `✓ delivered to ${agentDisplayName(turn.sender.kind)} · ${turn.sender.title}`,
  );
}

/** Settle one finished agent turn: mark its exchange answered, arm the route a
 *  still-running job will answer through, then deliver the answer live or keep
 *  it, and write the verdict row that tells a reader which happened. */
export async function agentTurnFinished(
  turn: AgentAnsweredTurn,
  end: BusTurnEnd,
  parts: {
    root: string;
    logPaths: ExchangeLogPaths;
    pending: PendingAgentReplies;
    runtime: AskAgentRuntime;
    getFacade(): Facade;
    armBackgroundReply(record: PendingAgentReply, end: BusTurnEnd): boolean;
    wakeSender?: SenderWake | undefined;
  },
): Promise<void> {
  if (!turn.pendingReplyId || !turn.sender || !turn.targetConversationId) return;
  const facade = parts.getFacade();
  const chatTitle = facade
    .status()
    .conversations.find((item) => item.id === turn.targetConversationId)?.title;
  if (!chatTitle)
    throw new Error(`Chat ${turn.targetConversationId} disappeared before its reply finished.`);
  const finalText = end.finalText?.trim() ? end.finalText : undefined;
  const missingCompletedAnswer = end.kind === 'completed' && !finalText;
  const text = turnAnswerText(chatTitle, end);
  const record = parts.pending.markFinished(turn.pendingReplyId, { kind: end.kind, text });
  // Armed before the delivery: the sentence that promises the later answer
  // goes with this reply, and a job finishing during it must find the route.
  const armed = parts.armBackgroundReply(record, end);
  const linked = facade.getAgentLink(record.conversationId, record.sender.kind);
  // The record's sender gets the answer whatever the chat's current link
  // names: a takeover moved the link, but the reply still goes back to who
  // sent the message. When the link matches, keep using it — it may carry a
  // newer title than the one the record captured at admission.
  const deliverLink = linked?.sessionId === record.sender.sessionId ? linked : senderLink(record);
  let delivered = false;
  let senderNotLive = false;
  if (!record.collect) {
    const payload = missingCompletedAnswer
      ? text
      : `Forge (chat "${chatTitle}") replied:\n\n${text}`;
    try {
      delivered = await deliverAgentReply(
        parts.runtime,
        record.sender.kind,
        deliverLink,
        armed ? withBackgroundJobPendingNotice(payload) : payload,
        new AbortController().signal,
      );
      senderNotLive = !delivered;
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      facade.showConversationNotice(record.conversationId, `✗ ${why}`);
    }
  }
  if (!delivered) {
    writeReplyArtifact(parts.root, record.exchangeId, text);
    reportUndeliveredReply(facade, record);
  } else {
    facade.emitHostActivity?.({
      conversationId: record.conversationId,
      text: `✓ delivered to ${agentDisplayName(record.sender.kind)} (${record.sender.title})`,
    });
  }
  await appendEvent(parts.logPaths, {
    eventId: verdictEventId(record.exchangeId),
    ts: Date.now(),
    exchangeId: record.exchangeId,
    workspace: record.workspace,
    conversation: record.conversationId,
    from: record.sender.kind,
    type: 'verdict',
    // Audit F8: this said `completed` whatever the turn actually did, so a
    // turn the user stopped read back as finished work. `cancelled` is the
    // state the delivery machine has for it (deliveryState.ts), and it is a
    // legal step from `accepted` and from `started`. A failed turn keeps
    // `completed` because the machine has no `failed` state and
    // `accepted -> crashed` is not a legal transition, so its detail is
    // what tells the reader the truth. The same mapping the batch path
    // writes (`turnVerdictState`/`turnVerdictDetail`), from one home.
    state: turnVerdictState(end.kind),
    detail:
      record.collect && end.kind === 'completed'
        ? 'answer retained for read-verdict'
        : turnVerdictDetail(end, delivered),
  });
  parts.pending.remove(record.exchangeId);
  await wakeTurnSender(parts.wakeSender, {
    senderNotLive,
    record,
    chatTitle,
    end,
    text,
    armed,
  });
}

async function wakeTurnSender(
  wake: SenderWake | undefined,
  turn: {
    senderNotLive: boolean;
    record: PendingAgentReply;
    chatTitle: string;
    end: BusTurnEnd;
    text: string;
    armed: boolean;
  },
): Promise<void> {
  const { record, chatTitle, text } = turn;
  // A turn that was stopped or interrupted has no answer to start a session over.
  if (!turn.senderNotLive || turnVerdictState(turn.end.kind) !== 'completed') return;
  const answer = turn.armed ? withBackgroundJobPendingNotice(text) : text;
  await wake?.(
    forgeChatWake({
      asker: record.sender,
      conversationId: record.conversationId,
      message: repliedText(`Forge (chat "${chatTitle}")`, record.exchangeId, answer),
      exchanges: [
        {
          exchangeId: record.exchangeId,
          workspace: record.workspace,
          conversation: record.conversationId,
          from: record.sender.kind,
          senderSessionId: record.sender.sessionId,
        },
      ],
    }),
  );
}

/** Record a reply the sender withdrew with `forge.sh cancel` before it
 *  started, so the exchange does not sit at `accepted` forever. */
export async function agentTurnCancelled(
  turn: AgentAnsweredTurn,
  parts: {
    logPaths: ExchangeLogPaths;
    workspaceRoot: string;
    pending: PendingAgentReplies;
    showWarning(message: string): void;
  },
): Promise<void> {
  if (!turn.pendingReplyId) return;
  // The record goes first: it is what recovery would otherwise replay as a
  // reply still owed to a message that is no longer queued.
  parts.pending.remove(turn.pendingReplyId);
  // Audit F8: a message withdrawn with `forge.sh cancel` left its exchange
  // at `accepted` forever and said nothing about the withdrawal, so a reader
  // could not tell withdrawn work from work still waiting in a chat that
  // had nothing waiting.
  if (!turn.sender || !turn.targetConversationId) return;
  try {
    await appendEvent(parts.logPaths, {
      eventId: `cancelled-${turn.pendingReplyId}`,
      ts: Date.now(),
      exchangeId: turn.pendingReplyId,
      workspace: parts.workspaceRoot,
      conversation: turn.targetConversationId,
      from: turn.sender.kind,
      senderSessionId: turn.sender.sessionId,
      type: 'message',
      state: 'cancelled',
      detail: 'withdrawn by the sender with forge.sh cancel before it started',
    });
  } catch (error) {
    // The message is already withdrawn; a log failure cannot undo it and
    // must not hold up the queue that is moving on without it.
    parts.showWarning(
      `Withdrawn reply ${turn.pendingReplyId} could not be recorded: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
