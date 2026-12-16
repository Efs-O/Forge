/**
 * The recovery-reply path: when a chat's turn finishes and that chat still
 * holds a route back to a linked agent's session, this answers the sender —
 * live if the session is still here, otherwise retained for
 * `forge.sh read-verdict` — and writes the verdict row.
 *
 * Split out of `makeAgentReplyLifecycle` (clone-ready plan function wave). The
 * lifecycle builds the collaborators once and passes them here; this file owns
 * which turn may answer a route, and what an answered route leaves behind.
 */
import * as fs from 'fs';
import type { BusTurnEnd } from '../bus/agentInbox';
import { appendEvent, type ExchangeLogPaths } from '../state/exchangeLog';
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
import { agentDisplayName } from './chatAgentLinks';
import { turnAnswerText } from './agentTurnReplyEvents';

/** The host this window shows the answered chat in. */
type Facade = HostConversations & HostAgentRouting & HostActivity;

/** What settling a recovery reply needs, named by the part that uses it. */
type SettlementParts = {
  root: string;
  logPaths: ExchangeLogPaths;
  pending: PendingAgentReplies;
  runtime: AskAgentRuntime;
  getFacade(): Facade;
  jobsRunning(conversationId: string): boolean;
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
  if (pending.expired(route)) {
    facade.setRecoveryReplyRoute(conversationId, undefined);
    facade.showConversationNotice(
      conversationId,
      `Recovery reply route for ${agentDisplayName(route.sender.kind)} session "${route.sender.title}" expired after 24 hours.`,
    );
    return undefined;
  }
  return route;
}

/** Keep or clear the route now that its answer is on record.
 *  Keep it while the chat still has a job running, so the next wake answers
 *  too, counting the 24 hours from this delivery. A wake the owner stopped
 *  owes nothing further, and clears it. */
function keepOrClearRecoveryRoute(
  facade: Facade,
  conversationId: string,
  route: RecoveryReplyRoute,
  backgroundRoute: boolean,
  end: BusTurnEnd,
  jobsRunning: (conversationId: string) => boolean,
): void {
  if (backgroundRoute && end.kind !== 'cancelled' && jobsRunning(conversationId))
    facade.setRecoveryReplyRoute(conversationId, { ...route, createdAt: Date.now() });
  else facade.setRecoveryReplyRoute(conversationId, undefined);
}

/** Deliver the answer, or retain it, then write the verdict row. The route is
 *  only kept or cleared once that row is in the log, so a failed write leaves
 *  the route for the next turn to retry. */
async function settleRecoveryAnswer(
  facade: Facade,
  conversationId: string,
  route: RecoveryReplyRoute,
  chatTitle: string,
  backgroundRoute: boolean,
  end: BusTurnEnd,
  parts: Pick<SettlementParts, 'root' | 'logPaths' | 'runtime' | 'jobsRunning'>,
): Promise<void> {
  const finalText = end.finalText?.trim() ? end.finalText : undefined;
  const text = turnAnswerText(chatTitle, end);
  let recorded = false;
  try {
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
    recorded = true;
  } finally {
    if (recorded)
      keepOrClearRecoveryRoute(
        facade,
        conversationId,
        route,
        backgroundRoute,
        end,
        parts.jobsRunning,
      );
  }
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
  if (!route) return;
  const conversation = facade.getConversation(conversationId);
  const lastUserMessage = conversation?.messages
    .slice()
    .reverse()
    .find((message) => message.role === 'user');
  // A `background-job` route answers only the turn a finished job's exit
  // notice started, and that prompt is Forge's own, so `internal` is
  // expected there; a restart route answers the owner and never a notice.
  const backgroundRoute = route.reason === 'background-job';
  if (
    !lastUserMessage ||
    lastUserMessage.midTurn ||
    lastUserMessage.agentSender ||
    lastUserMessage.createdAt === undefined ||
    lastUserMessage.createdAt <= route.createdAt ||
    (backgroundRoute
      ? lastUserMessage.origin?.kind !== 'background-exit'
      : lastUserMessage.internal)
  )
    return;
  const chatTitle = facade.status().conversations.find((item) => item.id === conversationId)?.title;
  if (!chatTitle) {
    facade.setRecoveryReplyRoute(conversationId, undefined);
    return;
  }
  await settleRecoveryAnswer(facade, conversationId, route, chatTitle, backgroundRoute, end, parts);
}
