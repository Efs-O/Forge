/**
 * The recovery-reply path: when a chat's turn finishes and that chat still
 * holds a route back to a linked agent's session, this answers the sender —
 * live if the session is still here, otherwise retained for
 * `forge.sh read-verdict` — and writes the verdict row.
 *
 * Split out of `makeAgentReplyLifecycle` (clone-ready plan function wave). The
 * lifecycle builds the collaborators once and passes them here; this file owns
 * which turn may answer a route, and what an answered route leaves behind.
 *
 * Round 4 replaced the transcript-guessing verdict (`backgroundTurnQualifies` /
 * `backgroundRouteVerdict`) with explicit state and three rules:
 *  1. A `background-job` route answers a finished turn if and only if a
 *     `background-exit` message dated after `route.createdAt` reached that turn,
 *     as the starter or as a drained mid-turn tell — whoever started it.
 *  2. The normal reply path records the senders it answered in this turn; a
 *     route whose sender is among them does not deliver again, it counts as
 *     answered (`AnsweredSenders`, passed in from the lifecycle).
 *  3. The route clears only when no job is running and no background-exit
 *     notice is still queued for the chat; otherwise it is kept, with its 24 h
 *     clock refreshed.
 * A restart route keeps HEAD's behaviour exactly, last-row gate included.
 *
 * Round 5 kept the rules and fixed three defects: the answered-sender record
 * is retired on a failed single-exchange end, so a turn that never settled
 * cannot leak into the next wake; rule 3 refreshes only the expiry stamp
 * (`expiresAt`), leaving `createdAt` — the qualification baseline — at the
 * arming moment; and arming replaces a stale background route (its job ended
 * with no wake) so a new sender's job report reaches the new sender.
 */
import * as fs from 'fs';
import type { BusTurnEnd } from '../bus/agentInbox';
import { appendEvent, type ExchangeLogPaths } from '../state/exchangeLog';
import { turnVerdictState } from '../state/deliveryState';
import { verdictArtifactPath, writeReplyArtifact } from '../state/verdictArtifact';
import type {
  HostActivity,
  HostAgentRouting,
  HostConversations,
} from '../../sidebar/hostFacadeRoles';
import type { PendingAgentReplies, RecoveryReplyRoute } from './pendingAgentReplies';
import { recoveryReplyVerdict, senderLink } from './pendingAgentReplies';
import type { AskAgentRuntime } from './askAgentService';
import { deliverAgentReply } from './askAgentService';
import { agentDisplayName, type AgentSenderMetadata } from './chatAgentLinks';
import { turnAnswerText } from './agentTurnReplyEvents';
import { forgeChatWake, repliedText, type SenderWake } from './senderWakeRequest';
import type { ChatMessage } from '../../llm/types';

/** The host this window shows the answered chat in. */
type Facade = HostConversations & HostAgentRouting & HostActivity;

/** Rule 2's record: the senders the normal reply path already answered in the
 *  turn now finishing. The route answers a sender at most once per turn. Owned
 *  by `makeAgentReplyLifecycle`, which records at every delivery path. */
export interface AnsweredSenders {
  /** True when this turn's normal reply path already delivered to `sender`. */
  has(conversationId: string, sender: AgentSenderMetadata): boolean;
  /** Drop the turn's record once the route has judged it. */
  clear(conversationId: string): void;
}

/** What settling a recovery reply needs, named by the part that uses it. */
type SettlementParts = {
  root: string;
  logPaths: ExchangeLogPaths;
  pending: PendingAgentReplies;
  runtime: AskAgentRuntime;
  getFacade(): Facade;
  jobsRunning(conversationId: string): boolean;
  /** Rule 2's per-turn answered-sender record. */
  answeredSenders: AnsweredSenders;
  /** Rule 3: a background-exit notice still queued for this chat, so the route
   *  must survive the turn that just judged it. Absent means "none". */
  hasPendingBackgroundExit?: ((conversationId: string) => boolean) | undefined;
  wakeSender?: SenderWake | undefined;
};

/** The route this finished turn owes an answer to, or undefined when it owes
 *  none. A route that names a different chat is cleared, and one past its 24
 *  hours is cleared with the notice that says so; both were returns here. */
function liveRecoveryRoute(
  facade: Facade,
  conversationId: string,
  pending: PendingAgentReplies,
): RecoveryReplyRoute | undefined {
  const route = facade.getConversation(conversationId)?.recoveryReplyRoute;
  if (!route) return undefined;
  if (route.conversationId !== conversationId) {
    facade.setRecoveryReplyRoute(conversationId, undefined);
    return undefined;
  }
  // Finding 2: the expiry reads the refreshed stamp; the qualification
  // baseline (`createdAt`) stays at the arming moment.
  if (pending.expired({ createdAt: route.expiresAt ?? route.createdAt })) {
    facade.setRecoveryReplyRoute(conversationId, undefined);
    facade.showConversationNotice(
      conversationId,
      `Recovery reply route for ${agentDisplayName(route.sender.kind)} session "${route.sender.title}" expired after 24 hours.`,
    );
    return undefined;
  }
  return route;
}

/** Rule 3. Clear the route only when the chat has no job running and no
 *  background-exit notice is still queued for it; otherwise keep it for the next
 *  wake, counting the 24 hours from this judgment. A restart route owes nothing
 *  further once answered, so it clears (HEAD's behaviour). */
function disposeRecoveryRoute(
  facade: Facade,
  conversationId: string,
  route: RecoveryReplyRoute,
  backgroundRoute: boolean,
  parts: Pick<SettlementParts, 'jobsRunning' | 'hasPendingBackgroundExit'>,
): void {
  if (!backgroundRoute) {
    facade.setRecoveryReplyRoute(conversationId, undefined);
    return;
  }
  const jobsRunning = parts.jobsRunning(conversationId);
  const noticeQueued = parts.hasPendingBackgroundExit?.(conversationId) ?? false;
  if (!jobsRunning && !noticeQueued) facade.setRecoveryReplyRoute(conversationId, undefined);
  // Finding 2: refresh only the expiry stamp. `createdAt` is the qualification
  // baseline; moving it past a notice that is still queued would strand that
  // notice — it keeps its arrival stamp and would no longer count.
  else facade.setRecoveryReplyRoute(conversationId, { ...route, expiresAt: Date.now() });
}

/** Deliver the answer, or retain it, then write the verdict row. A write that
 *  throws leaves the route in place for the next turn to retry — the error
 *  travels to the caller, which logs it, exactly as before. */
async function settleRecoveryAnswer(
  facade: Facade,
  conversationId: string,
  route: RecoveryReplyRoute,
  chatTitle: string,
  end: BusTurnEnd,
  parts: Pick<SettlementParts, 'root' | 'logPaths' | 'runtime' | 'wakeSender'>,
): Promise<void> {
  const finalText = end.finalText?.trim() ? end.finalText : undefined;
  const text = turnAnswerText(chatTitle, end);
  const linked = facade.getAgentLink(conversationId, route.sender.kind);
  // The route's sender gets the answer whatever the chat's current link
  // names (a takeover moved it); when the link matches, keep using it — it
  // may carry a newer title than the route captured.
  const deliverLink = linked?.sessionId === route.sender.sessionId ? linked : senderLink(route);
  const delivered =
    !route.collect &&
    (await deliverAgentReply(
      parts.runtime,
      route.sender.kind,
      deliverLink,
      end.kind === 'completed' && !finalText
        ? text
        : `Forge (chat "${chatTitle}") replied:\n\n${text}`,
      new AbortController().signal,
    ));
  const existingVerdict = fs.existsSync(verdictArtifactPath(parts.root, route.exchangeId));
  if (!delivered || existingVerdict)
    writeReplyArtifact(parts.root, route.exchangeId, text, existingVerdict);
  if (!delivered && !route.collect)
    facade.showConversationNotice(
      conversationId,
      'Forge reply was not seen live; it is available with forge.sh read-verdict.',
    );
  const ts = Date.now();
  const verdict = recoveryReplyVerdict(route, ts, delivered);
  await appendEvent(parts.logPaths, {
    eventId: verdict.eventId,
    ts,
    exchangeId: route.exchangeId,
    workspace: route.workspace,
    conversation: route.conversationId,
    from: route.sender.kind,
    type: 'verdict',
    state: 'completed',
    detail: route.collect ? 'recovery reply retained for read-verdict' : verdict.detail,
  });
  if (delivered || route.collect || turnVerdictState(end.kind) !== 'completed') return;
  await parts.wakeSender?.(
    forgeChatWake({
      asker: route.sender,
      conversationId,
      message: repliedText(`Forge (chat "${chatTitle}")`, route.exchangeId, text),
      exchanges: [
        {
          exchangeId: route.exchangeId,
          workspace: route.workspace,
          conversation: route.conversationId,
          from: route.sender.kind,
          senderSessionId: route.sender.sessionId,
        },
      ],
    }),
  );
}

/** Index of the finished turn's starting message: the last user message
 *  neither delivered at a tool-round gap (`midTurn`) nor left undated by an
 *  internal note — an elapsed-time or turn-end note, a thinking nudge, a
 *  compaction nudge. Every real starter carries a date; an undated row is a
 *  note about the turn, not its start. `-1` when the transcript holds none. */
function finishedTurnStart(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role === 'user' && message.midTurn !== true && message.createdAt !== undefined)
      return i;
  }
  return -1;
}

/** Rule 1. A `background-job` route answers this finished turn if and only if a
 *  `background-exit` message dated after `route.createdAt` reached it, as the
 *  starter or as a drained mid-turn tell. The turn is judged from its starting
 *  message, `finishedTurnStart`, onward; messages of earlier turns belong to
 *  turns the normal path already answered. Whoever started the turn — the owner,
 *  the route sender, another agent, or the wake — the notice decides. */
function answersBackgroundRoute(
  messages: ChatMessage[] | undefined,
  route: RecoveryReplyRoute,
): boolean {
  const all = messages ?? [];
  const start = finishedTurnStart(all);
  if (start < 0) return false;
  const starter = all[start];
  if (starter.createdAt === undefined || starter.createdAt <= route.createdAt) return false;
  return all
    .slice(start)
    .some(
      (message) =>
        message.origin?.kind === 'background-exit' &&
        message.createdAt !== undefined &&
        message.createdAt > route.createdAt,
    );
}

/** Rule 4. A restart route answers HEAD's turn exactly: the last user message,
 *  and only when it is a real owner prompt — not a tool-round gap, not another
 *  agent's message, not an internal note — dated after the route. */
function answersRestartRoute(
  messages: ChatMessage[] | undefined,
  route: RecoveryReplyRoute,
): boolean {
  const lastUserMessage = (messages ?? [])
    .slice()
    .reverse()
    .find((message) => message.role === 'user');
  return (
    !!lastUserMessage &&
    lastUserMessage.midTurn !== true &&
    lastUserMessage.agentSender === undefined &&
    lastUserMessage.createdAt !== undefined &&
    lastUserMessage.createdAt > route.createdAt &&
    lastUserMessage.internal !== true
  );
}

/** Answer the sender a chat's recovery route points at, when this turn is the
 *  one that route was waiting for. */
export async function settleRecoveryReply(
  conversationId: string,
  end: BusTurnEnd,
  parts: SettlementParts,
): Promise<void> {
  const facade = parts.getFacade();
  const route = liveRecoveryRoute(facade, conversationId, parts.pending);
  if (!route) {
    // The turn's answered-sender record is spent even with no route to judge:
    // the next turn starts a fresh one.
    parts.answeredSenders.clear(conversationId);
    return;
  }
  const conversation = facade.getConversation(conversationId);
  const messages = conversation?.messages;
  const backgroundRoute = route.reason === 'background-job';
  // Rule 1 / rule 4: does this finished turn owe the route an answer at all?
  // A turn that does not qualify leaves the route untouched, so it survives to
  // the next turn that does; the answered-sender record is spent with the
  // settle either way.
  if (backgroundRoute) {
    if (!answersBackgroundRoute(messages, route)) {
      parts.answeredSenders.clear(conversationId);
      return;
    }
  } else if (!answersRestartRoute(messages, route)) {
    parts.answeredSenders.clear(conversationId);
    return;
  }
  // Rule 2: the normal reply path already answered this sender in this turn, so
  // the route counts as answered without delivering a second copy. Either way
  // the turn's record is spent now.
  const alreadyAnswered = parts.answeredSenders.has(conversationId, route.sender);
  parts.answeredSenders.clear(conversationId);
  const chatTitle = facade.status().conversations.find((item) => item.id === conversationId)?.title;
  if (!chatTitle) {
    facade.setRecoveryReplyRoute(conversationId, undefined);
    return;
  }
  if (alreadyAnswered) {
    disposeRecoveryRoute(facade, conversationId, route, backgroundRoute, parts);
    return;
  }
  // The route is only kept or cleared once the verdict row is in the log; a
  // write that throws travels to the caller and leaves the route to retry.
  await settleRecoveryAnswer(facade, conversationId, route, chatTitle, end, parts);
  disposeRecoveryRoute(facade, conversationId, route, backgroundRoute, parts);
}
