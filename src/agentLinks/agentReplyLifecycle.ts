import * as fs from 'fs';
import * as path from 'path';
import type { BusTurnEnd } from '../agentBus/agentInbox';
import { processIsAlive } from '../agentBus/windowEndpoints';
import { EXCHANGES_LOG_NAME, appendEvent, type ExchangeLogPaths } from '../agentMesh/exchangeLog';
import { retainVerdict, verdictArtifactPath, verdictEventId } from '../agentMesh/verdictArtifact';
import {
  waitingVerdictNoticeSentence,
  waitingVerdictsForSession,
} from '../agentMesh/verdictArtifact';
import { writeFileAtomicSync } from '../util/atomicWrite';
import type { ForgeHostFacade } from '../sidebar/ForgeHostFacade';
import type { PendingAgentReply, PendingAgentReplies } from './pendingAgentReplies';
import {
  backgroundJobReplyRoute,
  recoveryReplyVerdict,
  withBackgroundJobPendingNotice,
} from './pendingAgentReplies';
import type { AskAgentRuntime } from './askAgentService';
import { deliverAgentReply } from './askAgentService';
import {
  makeAgentReplyBatch,
  turnVerdictDetail,
  turnVerdictState,
  type SettlementTurn,
} from './agentReplyBatch';
import { ReplyCohorts } from './replyCohorts';
import { agentDisplayName } from './chatAgentLinks';
import { agentKindSchema } from './chatAgentLinks';
import { getLogger } from '../util/logger';

const log = getLogger();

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

export function makeAgentReplyLifecycle(options: {
  root: string;
  workspaceRoot: string;
  pending: PendingAgentReplies;
  runtime: AskAgentRuntime;
  getFacade(): ForgeHostFacade;
  isOwnerAlive?: (pid: number) => boolean;
  showWarning: (message: string) => void;
  /** True when one of this chat's background jobs is still running. Injected,
   *  because the manager is a singleton in `src/tools` and `src/agentLinks`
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
    onConversationTurnFinished: async (conversationId: string, end: BusTurnEnd): Promise<void> => {
      const facade = options.getFacade();
      const route = facade.getConversation(conversationId)?.recoveryReplyRoute;
      if (!route) return;
      if (route.conversationId !== conversationId) {
        facade.setRecoveryReplyRoute(conversationId, undefined);
        return;
      }
      if (options.pending.expired(route)) {
        facade.setRecoveryReplyRoute(conversationId, undefined);
        facade.showConversationNotice(
          conversationId,
          `Recovery reply route for ${agentDisplayName(route.sender.kind)} session "${route.sender.title}" expired after 24 hours.`,
        );
        return;
      }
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
      const chatTitle = facade
        .status()
        .conversations.find((item) => item.id === conversationId)?.title;
      if (!chatTitle) {
        facade.setRecoveryReplyRoute(conversationId, undefined);
        return;
      }
      const finalText = end.finalText?.trim() ? end.finalText : undefined;
      const text =
        finalText ??
        (end.kind === 'completed'
          ? `Forge (chat "${chatTitle}") finished without a final answer.`
          : `Forge ${end.kind}: ${end.error ?? 'no final answer'}`);
      let recorded = false;
      try {
        const linked = facade.getAgentLink(conversationId, route.sender.kind);
        const delivered =
          linked?.sessionId === route.sender.sessionId &&
          (await deliverAgentReply(
            options.runtime,
            route.sender.kind,
            linked,
            end.kind === 'completed' && !finalText
              ? text
              : `Forge (chat "${chatTitle}") replied:\n\n${text}`,
            new AbortController().signal,
          ));
        const existingVerdict = fs.existsSync(verdictArtifactPath(options.root, route.exchangeId));
        if (!delivered || existingVerdict) {
          const source = path.join(options.root, 'outbox', `${route.exchangeId}-reply.md.tmp`);
          fs.mkdirSync(path.dirname(source), { recursive: true });
          writeFileAtomicSync(source, `${text}\n`);
          retainVerdict(options.root, source, route.exchangeId, existingVerdict);
        }
        if (!delivered) {
          facade.showConversationNotice(
            conversationId,
            'Forge reply was not seen live; it is available with forge.sh read-verdict.',
          );
        }
        const ts = Date.now();
        const verdict = recoveryReplyVerdict(route, ts, delivered);
        await appendEvent(logPaths, {
          eventId: verdict.eventId,
          ts,
          exchangeId: route.exchangeId,
          workspace: route.workspace,
          conversation: route.conversationId,
          from: route.sender.kind,
          type: 'verdict',
          state: 'completed',
          detail: verdict.detail,
        });
        recorded = true;
      } finally {
        if (recorded) {
          // Keep the route while the chat still has a job running, so the next
          // wake answers too, counting the 24 hours from this delivery. A wake
          // the owner stopped owes nothing further, and clears it.
          if (backgroundRoute && end.kind !== 'cancelled' && jobsRunning(conversationId))
            facade.setRecoveryReplyRoute(conversationId, { ...route, createdAt: Date.now() });
          else facade.setRecoveryReplyRoute(conversationId, undefined);
        }
      }
    },
    onAgentTurnStarted: (turn: {
      pendingReplyId?: string;
      targetConversationId?: string;
      sender?: { kind: 'claude' | 'codex' | 'copilot'; title: string };
    }) => {
      if (!turn.pendingReplyId || !turn.sender || !turn.targetConversationId) return;
      options.pending.markRunning(turn.pendingReplyId);
      const facade = options.getFacade();
      const title = facade
        .status()
        .conversations.find((item) => item.id === turn.targetConversationId)?.title;
      if (!title)
        throw new Error(`Chat ${turn.targetConversationId} disappeared before its turn started.`);
      facade.showConversationNotice(
        turn.targetConversationId,
        `✓ delivered to ${agentDisplayName(turn.sender.kind)} · ${turn.sender.title}`,
      );
    },
    onAgentTurnFinished: async (
      turn: {
        pendingReplyId?: string;
        targetConversationId?: string;
        sender?: { kind: 'claude' | 'codex' | 'copilot'; sessionId: string; title: string };
      },
      end: BusTurnEnd,
    ) => {
      if (!turn.pendingReplyId || !turn.sender || !turn.targetConversationId) return;
      const facade = options.getFacade();
      const chatTitle = facade
        .status()
        .conversations.find((item) => item.id === turn.targetConversationId)?.title;
      if (!chatTitle)
        throw new Error(`Chat ${turn.targetConversationId} disappeared before its reply finished.`);
      const finalText = end.finalText?.trim() ? end.finalText : undefined;
      const missingCompletedAnswer = end.kind === 'completed' && !finalText;
      const text =
        finalText ??
        (end.kind === 'completed'
          ? `Forge (chat "${chatTitle}") finished without a final answer.`
          : `Forge ${end.kind}: ${end.error ?? 'no final answer'}`);
      const record = options.pending.markFinished(turn.pendingReplyId, { kind: end.kind, text });
      // Armed before the delivery: the sentence that promises the later answer
      // goes with this reply, and a job finishing during it must find the route.
      const armed = armBackgroundReply(record, end);
      const linked = facade.getAgentLink(record.conversationId, record.sender.kind);
      let delivered = false;
      if (linked?.sessionId === record.sender.sessionId) {
        const payload = missingCompletedAnswer
          ? text
          : `Forge (chat "${chatTitle}") replied:\n\n${text}`;
        try {
          delivered = await deliverAgentReply(
            options.runtime,
            record.sender.kind,
            linked,
            armed ? withBackgroundJobPendingNotice(payload) : payload,
            new AbortController().signal,
          );
        } catch (error) {
          const why = error instanceof Error ? error.message : String(error);
          facade.showConversationNotice(record.conversationId, `✗ ${why}`);
        }
      }
      if (!delivered) {
        // The prompt this chat answered promised the sender an automatic
        // delivery, and for a sender on another machine nothing will make one.
        // `forgeInboundPrompt` now refuses that promise in the prompt itself;
        // this is the other half — the log line that says where the answer went.
        log.warn(
          `[agent-bus] reply ${record.exchangeId} not delivered live to ${record.sender.kind} session ${record.sender.sessionId}; kept for read-verdict`,
        );
        const source = path.join(options.root, 'outbox', `${record.exchangeId}-reply.md.tmp`);
        fs.mkdirSync(path.dirname(source), { recursive: true });
        writeFileAtomicSync(source, `${text}\n`);
        retainVerdict(options.root, source, record.exchangeId);
        facade.showConversationNotice(
          record.conversationId,
          'Forge reply was not seen live; it is available with forge.sh read-verdict.',
        );
        facade.emitHostActivity?.({
          conversationId: record.conversationId,
          text: `Forge reply was not seen live by ${agentDisplayName(record.sender.kind)} (${record.sender.title}); it is available with forge.sh read-verdict.`,
        });
      } else {
        facade.emitHostActivity?.({
          conversationId: record.conversationId,
          text: `✓ delivered to ${agentDisplayName(record.sender.kind)} (${record.sender.title})`,
        });
      }
      await appendEvent(logPaths, {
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
        detail: turnVerdictDetail(end, delivered),
      });
      options.pending.remove(record.exchangeId);
    },
    onAgentTurnCancelled: async (turn: {
      pendingReplyId?: string;
      targetConversationId?: string;
      sender?: { kind: 'claude' | 'codex' | 'copilot'; sessionId: string; title: string };
    }) => {
      if (!turn.pendingReplyId) return;
      // The record goes first: it is what recovery would otherwise replay as a
      // reply still owed to a message that is no longer queued.
      options.pending.remove(turn.pendingReplyId);
      // Audit F8: a message withdrawn with `forge.sh cancel` left its exchange
      // at `accepted` forever and said nothing about the withdrawal, so a reader
      // could not tell withdrawn work from work still waiting in a chat that
      // had nothing waiting.
      if (!turn.sender || !turn.targetConversationId) return;
      try {
        await appendEvent(logPaths, {
          eventId: `cancelled-${turn.pendingReplyId}`,
          ts: Date.now(),
          exchangeId: turn.pendingReplyId,
          workspace: options.workspaceRoot,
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
        options.showWarning(
          `Withdrawn reply ${turn.pendingReplyId} could not be recorded: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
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
    /**
     * Settle the claimed exchanges of one finished turn together.
     *
     * Every one of them carries the same answer, so the old way — settle each
     * on its own — sent the sender that same text N times (17 messages, 17
     * payloads, 5.4 seconds apart) and left each member's durability to its own
     * record. This groups them by exact workspace, chat, sender kind and sender
     * session, writes one cohort snapshot that recovery can replay, persists
     * every member's own verdict before anything is delivered, and then makes
     * one live send for the group. The chat's own primary request still answers
     * on its own route, so the bound this settles to is two payloads, not N.
     * A group of one keeps the single-exchange contract unchanged.
     */
    onAgentTurnsFinished: async (
      turns: readonly SettlementTurn[],
      end: BusTurnEnd,
    ): Promise<void> => {
      await batch.settle(turns, end);
    },
    recover: async (): Promise<void> => {
      // Cohorts before the ordinary records, and their members excluded from
      // this loop even when a cohort could not be finished here: rewriting a
      // cohort member as "Forge restarted before answering" would throw away
      // the answer its snapshot already holds.
      let cohortOwned: Set<string>;
      try {
        cohortOwned = new Set(await batch.recoverCohorts());
      } catch {
        return; // Ownership could not be established; leave pending outcomes intact.
      }
      for (const record of options.pending.list().sort((a, b) => a.createdAt - b.createdAt)) {
        if (record.workspace !== options.workspaceRoot) continue;
        if (cohortOwned.has(record.exchangeId)) continue;
        try {
          const facade = options.getFacade();
          const known = facade
            .status()
            .conversations.some((item) => item.id === record.conversationId);
          if (!known)
            throw new Error(`Chat "${record.conversationId}" is not known in this window.`);
          if (options.pending.expired(record)) {
            facade.showConversationNotice(
              record.conversationId,
              `Pending reply for ${agentDisplayName(record.sender.kind)} session "${record.sender.title}" expired after 24 hours.`,
            );
            options.pending.remove(record.exchangeId);
            continue;
          }
          if ((options.isOwnerAlive ?? processIsAlive)(record.ownerPid)) continue;
          await facade.restoreConversation(record.conversationId, { activate: false });
          const recovered =
            record.state === 'finished'
              ? record
              : options.pending.markFinished(record.exchangeId, {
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
            };
            facade.setRecoveryReplyRoute(record.conversationId, route);
            facade.showConversationNotice(
              record.conversationId,
              `Forge restarted before answering. The next message you send in this chat will send its answer back to the ${agentDisplayName(record.sender.kind)} session "${record.sender.title}".`,
            );
          }
          await handlers.onAgentTurnFinished(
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
          options.showWarning(
            `Forge could not recover pending reply ${record.exchangeId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    },
    /**
     * Tell a session, once, at this window's start-up, that an answer was kept
     * for it while it was not live. `recover()` above only walks the replies
     * this window was mid-way through; an answer retained earlier — for a
     * session that was restarting at the time, and so never heard — is invisible
     * to it, and that is the case that started this (2026-11-24: exchange
     * `8a786a82` was kept while Claude session `6f94cb07` was itself coming
     * back).
     *
     * Every waiting answer is listed with its own session, and this window can
     * only reach the ones it holds a live link for: the exchange names the chat,
     * and the link on that chat has to name the same session. That is the whole
     * filter — an answer belonging to another window's session is left alone.
     *
     * One attempt, and nothing on failure. A session that is not live is the
     * very reason the answer was retained, and the routes announce the same
     * answer on every call the session makes, so a failed attempt here is not a
     * loss and a retry loop here would be noise at start-up.
     */
    announceWaitingVerdicts: async (): Promise<void> => {
      const waiting = waitingVerdictsForSession(
        options.root,
        undefined,
        Date.now(),
        (conversationId) =>
          options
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
          const facade = options.getFacade();
          const link = facade.getAgentLink(verdict.conversationId, kind.data);
          if (link?.sessionId !== verdict.senderSessionId) continue;
          await deliverAgentReply(
            options.runtime,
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
    },
  };
}
