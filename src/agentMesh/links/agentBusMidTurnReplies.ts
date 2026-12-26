import type { makeAgentReplyLifecycle } from './agentReplyLifecycle';
import type { AgentInbox, BusTurnEnd, InboxMessageOptions } from '../bus/agentInbox';
import type { HostActivity, HostConversations } from '../../sidebar/hostFacadeRoles';
import type { ForgeRequestOutcome } from '../../sidebar/turn/turnOutcome';
import type { MidTurnDrainResult } from '../../agent/MidTurnInbox';
import { busMessageActivityText, busTarget } from '../../vscode/agentBusSubmission';
import { unattendedConversations } from '../../chat/unattendedConversations';
import { logDetachedRejection } from '../../util/detachedPromise';
import { getLogger } from '../../util/logger';

const log = getLogger();

type ReplyLifecycleHandlers = Pick<
  ReturnType<typeof makeAgentReplyLifecycle>,
  | 'onAgentTurnStarted'
  | 'onAgentTurnFinished'
  | 'onAgentTurnsFinished'
  | 'onConversationTurnFinished'
>;

/** The sender-turn hooks `createBusInbox` routes the inbox's start, finish and
 *  requeue of a sender's message through. */
export interface SenderTurnHooks {
  senderTurnStarted(options: InboxMessageOptions): void;
  senderTurnFinished(options: InboxMessageOptions, end: BusTurnEnd): Promise<void>;
  senderTurnRequeued(options: InboxMessageOptions): void;
}

/** Owns the replies claimed by one running conversation until its chain settles,
 *  and settles a sender's own answer together with the replies claimed into its turn.
 *
 *  The order is fixed by the code, not by timing: `runSendChain` awaits the settled
 *  listeners inside the chain (sendChainExecution.ts:410 → :361/:375 → :304 → :417;
 *  workerChatWake.ts:29-31), and only then does `submitBusMessage` return
 *  (agentBusSubmission.ts:452-456) to the inbox, whose `runItem` settles the starter
 *  (agentInbox.ts:494-496). So `settled` runs before the starter's finish. While a
 *  sender turn runs in a chat, `settled` keeps the claims and the starter's finish
 *  settles its own answer and every claim in one `onAgentTurnsFinished` call: one
 *  cohort, one notice. A turn with no claims still takes `onAgentTurnFinished`. */
export function createAgentBusMidTurnReplies(deps: {
  inbox: AgentInbox;
  getFacade(): HostConversations & HostActivity;
  replyLifecycle: ReplyLifecycleHandlers;
}): {
  source(conversationId: string): Promise<MidTurnDrainResult>;
  settled(conversationId: string, outcome: ForgeRequestOutcome): Promise<void>;
  dispose(): void;
} & SenderTurnHooks {
  const pendingByConversation = new Map<string, InboxMessageOptions[]>();
  const failedSettlements = new Map<string, { turns: InboxMessageOptions[]; end: BusTurnEnd }[]>();
  const settling = new Set<string>();
  // Sender turns this window started and has not finished: exchange id → chat.
  const runningSenderTurns = new Map<string, string>();
  // The end of a chain whose settle waited for a running sender turn, kept so a
  // requeued starter can still answer the replies it was holding.
  const deferredEnd = new Map<string, BusTurnEnd>();

  const senderTurnRunsIn = (conversationId: string): boolean =>
    [...runningSenderTurns.values()].includes(conversationId);

  function takeClaimed(conversationId: string): InboxMessageOptions[] {
    const claimed = pendingByConversation.get(conversationId) ?? [];
    pendingByConversation.delete(conversationId);
    return claimed;
  }

  /** Queue one settlement (a failed one stays queued for the next settle) and drain
   *  the chat's queue, one logical outcome at a time. */
  async function settleQueued(
    conversationId: string,
    turns: InboxMessageOptions[],
    end: BusTurnEnd,
  ): Promise<void> {
    const queue = failedSettlements.get(conversationId) ?? [];
    if (turns.length) queue.push({ turns, end });
    if (!queue.length) return;
    failedSettlements.set(conversationId, queue);
    if (settling.has(conversationId)) return;
    settling.add(conversationId);
    try {
      while (queue.length) {
        const next = queue[0];
        await deps.replyLifecycle.onAgentTurnsFinished(next.turns, next.end);
        queue.shift();
      }
      failedSettlements.delete(conversationId);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      log.error(`[agentMessagingSetup] claimed reply settlement failed: ${detail}`);
    } finally {
      settling.delete(conversationId);
    }
  }

  return {
    source: (conversationId) => claimForChat(deps, pendingByConversation, conversationId),
    settled: async (conversationId, outcome) => {
      const end = toBusTurnEnd(outcome);
      // A sender turn of this window is still in its submit: its finish settles the
      // claims with its own answer, so they wait for it.
      if (senderTurnRunsIn(conversationId)) {
        deferredEnd.set(conversationId, end);
        return;
      }
      // ConversationTabs.close invalidates the request chain before removing its
      // tab; SendPipeline settles that chain as cancelled through this listener.
      await settleQueued(conversationId, takeClaimed(conversationId), end);
    },
    senderTurnStarted: (options) => {
      if (options.pendingReplyId && options.sender && options.targetConversationId)
        runningSenderTurns.set(options.pendingReplyId, options.targetConversationId);
    },
    senderTurnFinished: async (options, end) => {
      if (options.pendingReplyId) runningSenderTurns.delete(options.pendingReplyId);
      const conversationId = options.targetConversationId;
      if (!conversationId) return deps.replyLifecycle.onAgentTurnFinished(options, end);
      const claimed = takeClaimed(conversationId);
      deferredEnd.delete(conversationId);
      // No replies claimed into this turn and nothing queued for the chat: the
      // single-exchange path, exactly as before.
      if (claimed.length === 0 && !failedSettlements.get(conversationId)?.length)
        return deps.replyLifecycle.onAgentTurnFinished(options, end);
      await settleQueued(conversationId, [options, ...claimed], end);
    },
    senderTurnRequeued: (options) => {
      if (options.pendingReplyId) runningSenderTurns.delete(options.pendingReplyId);
      const conversationId = options.targetConversationId;
      if (!conversationId || senderTurnRunsIn(conversationId)) return;
      // The starter was handed back, so the chain it deferred settles now, with the
      // outcome it was waiting for, rather than at some later turn.
      const end = deferredEnd.get(conversationId);
      deferredEnd.delete(conversationId);
      if (end)
        logDetachedRejection(
          settleQueued(conversationId, takeClaimed(conversationId), end),
          'deferred mid-turn settle',
        );
    },
    dispose: () => {
      pendingByConversation.clear();
      failedSettlements.clear();
      runningSenderTurns.clear();
      deferredEnd.clear();
    },
  };
}

/** Claims the queued bus messages into a running chat turn and remembers the claimed
 *  replies so the chat's settle can answer them. */
async function claimForChat(
  deps: {
    inbox: AgentInbox;
    getFacade(): HostConversations & HostActivity;
    replyLifecycle: ReplyLifecycleHandlers;
  },
  pendingByConversation: Map<string, InboxMessageOptions[]>,
  conversationId: string,
): Promise<MidTurnDrainResult> {
  const facade = deps.getFacade();
  const job = unattendedConversations.jobMeta(conversationId);
  const claimed = deps.inbox.claimMidTurn(
    conversationId,
    (options) => busTarget(facade, options?.from, options?.targetConversationId),
    {
      unattended: unattendedConversations.has(conversationId),
      ...(job ? { jobId: job.jobId } : {}),
    },
  );
  const claimedReplies = claimed.flatMap((item) => (item.options?.sender ? [item.options] : []));
  if (claimedReplies.length) {
    const waiting = pendingByConversation.get(conversationId) ?? [];
    waiting.push(...claimedReplies);
    pendingByConversation.set(conversationId, waiting);
  }
  for (const item of claimed) {
    const options = item.options;
    if (options?.sender) await deps.replyLifecycle.onAgentTurnStarted(options);
    const text = busMessageActivityText(item.content, options?.sender);
    if (text) {
      facade.emitHostActivity?.({
        conversationId,
        text,
      });
    }
  }
  // A claim joins an already-running turn; it does not start a new bus turn
  // and must not create an F-08 status file of its own.
  return {
    messages: claimed.map((item) => ({
      role: 'user' as const,
      content: item.content,
      midTurn: true,
    })),
  };
}

export function toBusTurnEnd(outcome: ForgeRequestOutcome): BusTurnEnd {
  return outcome.kind === 'failed'
    ? {
        kind: 'failed',
        error: outcome.error,
        ...(outcome.finalText ? { finalText: outcome.finalText } : {}),
      }
    : { kind: outcome.kind, ...(outcome.finalText ? { finalText: outcome.finalText } : {}) };
}

/** The inbox's sender-turn events go to the mid-turn owner first, which settles a
 *  sender's answer with the replies claimed into its turn. The owner is read
 *  lazily: it is built from the inbox, so it cannot exist when the inbox does. */
export function senderTurnHooks(
  replyLifecycle: ReturnType<typeof makeAgentReplyLifecycle>,
  midTurn: () => SenderTurnHooks | undefined,
) {
  return {
    onAgentTurnStarted: (options: InboxMessageOptions) => {
      midTurn()?.senderTurnStarted(options);
      return replyLifecycle.onAgentTurnStarted(options);
    },
    onAgentTurnFinished: (options: InboxMessageOptions, end: BusTurnEnd) => {
      const hooks = midTurn();
      return hooks
        ? hooks.senderTurnFinished(options, end)
        : replyLifecycle.onAgentTurnFinished(options, end);
    },
    onAgentRunRequeued: (options: InboxMessageOptions) => {
      midTurn()?.senderTurnRequeued(options);
      return replyLifecycle.onAgentRunRequeued(options);
    },
  };
}
