import * as fs from 'fs';
import * as path from 'path';
import type { BusPaths } from '../bus/agentBus';
import type { BusTurnEnd } from '../bus/agentInboxPrompt';
import { appendEvent, readEvents, type ExchangeLogPaths } from '../state/exchangeLog';
import type { ExchangeState } from '../state/deliveryState';
import {
  readVerdictArtifact,
  retainVerdict,
  verdictArtifactPath,
  verdictEventId,
} from '../state/verdictArtifact';
import { writeFileAtomicSync } from '../../util/atomicWrite';
import type { HostActivity, HostAgentRouting } from '../../sidebar/hostFacadeRoles';
import { getLogger } from '../../util/logger';
import { agentDisplayName, type AgentSenderMetadata } from './chatAgentLinks';
import { deliverAgentReply, type AskAgentRuntime } from './askAgentService';
import type { PendingAgentReply, PendingAgentReplies } from './pendingAgentReplies';
import { withBackgroundJobPendingNotice } from './pendingAgentReplies';
import type { ReplyCohort, ReplyCohortMember, ReplyCohorts } from './replyCohorts';
import { errorCode } from '../../util/errorCode';

const log = getLogger();

/** One claimed inbound reply, as the inbox hands it over. */
export interface SettlementTurn {
  pendingReplyId?: string;
  targetConversationId?: string;
  sender?: AgentSenderMetadata;
}

/** The answer text a turn's sender gets, whatever the batch shape — shared with the single path. */
export function turnAnswerText(chatTitle: string, end: BusTurnEnd): string {
  const finalText = end.finalText?.trim() ? end.finalText : undefined;
  return (
    finalText ??
    (end.kind === 'completed'
      ? `Forge (chat "${chatTitle}") finished without a final answer.`
      : `Forge ${end.kind}: ${end.error ?? 'no final answer'}`)
  );
}

/** The board state a turn's outcome records, and the detail that tells a reader
 *  whether the answer actually reached its session. Shared with the
 *  single-exchange path so the two cannot report one outcome two ways. */
export function turnVerdictState(kind: BusTurnEnd['kind']): ExchangeState {
  return kind === 'completed' || kind === 'failed' ? 'completed' : 'cancelled';
}

export function turnVerdictDetail(end: BusTurnEnd, delivered: boolean): string {
  return end.kind === 'completed'
    ? delivered
      ? 'reply delivered to the live sender session'
      : 'sender was not live; answer retained for read-verdict'
    : end.kind === 'failed'
      ? `turn failed (${end.error ?? 'no error given'}); ${
          delivered ? 'delivered to the live sender session' : 'retained for read-verdict'
        }`
      : `turn ${end.kind} before answering; ${
          delivered ? 'notice delivered to the live sender session' : 'retained for read-verdict'
        }`;
}

/**
 * The words a group of settled exchanges arrives with. Every member's full
 * exchange id is listed so each stays individually addressable with
 * `read-verdict`, and the answer — the same text for all of them — appears once.
 */
function groupedSettlementText(
  chatTitle: string,
  exchangeIds: readonly string[],
  end: BusTurnEnd,
  answer: string,
): string {
  return (
    `Forge (chat "${chatTitle}") settled ${exchangeIds.length} exchanges (${end.kind}):\n` +
    `${exchangeIds.join('\n')}\n\n${answer}`
  );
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

/** `readVerdictArtifact` takes the bus path record but reads only `root`. */
function busPathsFor(root: string): BusPaths {
  return {
    root,
    inbox: path.join(root, 'inbox'),
    outbox: path.join(root, 'outbox'),
    endpoint: path.join(root, 'endpoint.json'),
    script: path.join(root, 'forge.sh'),
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingRecord(error: unknown): boolean {
  return errorCode(error) === 'ENOENT';
}

export interface AgentReplyBatchDeps {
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

export function makeAgentReplyBatch(deps: AgentReplyBatchDeps) {
  const verdictPaths = busPathsFor(deps.root);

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

  /** The member's full answer, through the same atomic move the single path uses. */
  function retainMemberAnswer(exchangeId: string, answer: string): void {
    const source = path.join(deps.root, 'outbox', `${exchangeId}-reply.md.tmp`);
    fs.mkdirSync(path.dirname(source), { recursive: true });
    writeFileAtomicSync(source, `${answer}\n`);
    retainVerdict(deps.root, source, exchangeId);
  }

  /**
   * The canonical `verdict-<exchange>` row that makes a member readable. It
   * goes before the live attempt, because a sender that restarts while this
   * window is mid-delivery has to be able to read the answer back.
   *
   * Its state is `unknown`, not `completed`: the transport outcome genuinely is
   * not known yet, and `unknown` is the one state legal from `accepted`,
   * `observed` and `started` that is not terminal — so the transport row, which
   * carries the truth, can still land on top of it.
   */
  async function appendAuthorizationEvent(record: PendingAgentReply): Promise<void> {
    await appendEvent(deps.logPaths, {
      eventId: verdictEventId(record.exchangeId),
      ts: Date.now(),
      exchangeId: record.exchangeId,
      workspace: record.workspace,
      conversation: record.conversationId,
      from: record.sender.kind,
      senderSessionId: record.sender.sessionId,
      type: 'verdict',
      state: 'unknown',
      detail: 'answer retained for read-verdict while its settlement was in flight',
    });
  }

  /**
   * Read the member the way its sender will, not by file existence.
   *
   * A missing artifact is only forgiven when authorization passed and the read
   * failed with `ENOENT`: past its authorization row the file leaves `verdicts/`
   * two ways — `acknowledgeVerdict` deleted it and wrote no row of its own, or
   * the maintenance sweep pruned an answer nobody read past 24 h
   * (`verdictArtifact.ts` `pruneStaleVerdicts`). Either way such a member counts
   * as already answered — recreating its artifact would hand back a copy the
   * sender consumed, or resurrect one the notice window had already let go.
   */
  function assertMemberReadable(exchangeId: string, sender: AgentSenderMetadata): void {
    try {
      readVerdictArtifact(verdictPaths, exchangeId, sender.kind, sender.sessionId);
    } catch (error) {
      if (!isMissingRecord(error))
        throw new Error(
          `reply member ${exchangeId} is not readable for its sender: ${messageOf(error)}`,
        );
    }
  }

  /** True once the canonical authorization row for this exchange is in the log.
   *  Past that row a missing artifact means the answer is over — acknowledged,
   *  or pruned unread after 24 h — never that its write was lost, because the
   *  artifact is always written before the row. */
  function isAuthorized(exchangeId: string): boolean {
    return readEvents(deps.logPaths.log).some(
      (event) => event.eventId === verdictEventId(exchangeId),
    );
  }

  /**
   * One member, idempotently: finished state, artifact, authorization, readable.
   *
   * The artifact is written before its authorization row, so a member that is
   * already authorized and has no artifact was answered — acknowledged, or
   * pruned unread after 24 h — and an answer already consumed must not be
   * written back. Everything else replays
   * safely: `retainVerdict` keeps an artifact that is already there, and the
   * log skips a row whose event id it has seen.
   */
  async function expandMember(
    cohort: ReplyCohort,
    member: ReplyCohortMember,
    answer: string,
  ): Promise<void> {
    try {
      deps.pending.markFinished(member.exchangeId, { kind: cohort.end.kind, text: answer });
    } catch (error) {
      // Its record is already gone: a previous pass finished the member and the
      // cleanup that follows. The verdict is what has to survive, not the record.
      if (!isMissingRecord(error)) throw error;
    }
    if (
      !isAuthorized(member.exchangeId) ||
      fs.existsSync(verdictArtifactPath(deps.root, member.exchangeId))
    )
      retainMemberAnswer(member.exchangeId, answer);
    await appendAuthorizationEvent(member.pending);
    assertMemberReadable(member.exchangeId, member.pending.sender);
  }

  /** The transport row: what the live attempt actually did, keyed by cohort and
   *  exchange so a replay cannot write it twice, and the newest verdict is the
   *  truth a start-up notice reads. */
  async function appendTransportEvent(
    cohort: ReplyCohort,
    exchangeId: string,
    delivered: boolean,
  ): Promise<void> {
    const member = cohort.members.find((item) => item.exchangeId === exchangeId);
    if (!member) throw new Error(`reply cohort ${cohort.cohortId} has no member ${exchangeId}.`);
    await appendEvent(deps.logPaths, {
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

  /** One live send for the whole group, to the session the members name. */
  async function deliverGroup(
    cohort: ReplyCohort,
    answer: string,
    armed = false,
  ): Promise<boolean> {
    const facade = deps.getFacade();
    const sender = cohort.members[0].pending.sender;
    if (cohort.members.some((member) => member.pending.collect)) return false;
    const linked = facade.getAgentLink(cohort.conversationId, sender.kind);
    if (linked?.sessionId !== sender.sessionId) return false;
    const settled = groupedSettlementText(
      cohort.chatTitle,
      cohort.members.map((member) => member.exchangeId),
      cohort.end,
      answer,
    );
    const message = armed ? withBackgroundJobPendingNotice(settled) : settled;
    try {
      if (
        await deliverAgentReply(
          deps.runtime,
          sender.kind,
          linked,
          message,
          new AbortController().signal,
        )
      ) {
        try {
          facade.emitHostActivity?.({
            conversationId: cohort.conversationId,
            text: `✓ delivered to ${agentDisplayName(sender.kind)} (${sender.title})`,
          });
        } catch (error) {
          const message = `Reply delivered; activity presentation failed: ${messageOf(error)}`;
          log.warn(message);
          try {
            deps.showWarning(message);
          } catch {
            // Presentation only, and nothing is hidden: the warn above logged it.
          }
        }
        return true;
      }
    } catch (error) {
      facade.showConversationNotice(cohort.conversationId, `✗ ${messageOf(error)}`);
    }
    log.warn(
      `[agent-bus] cohort ${cohort.cohortId}: ${cohort.members.length} replies not delivered live to ${sender.kind} session ${sender.sessionId}; kept for read-verdict`,
    );
    facade.showConversationNotice(
      cohort.conversationId,
      'Forge reply was not seen live; it is available with forge.sh read-verdict.',
    );
    facade.emitHostActivity?.({
      conversationId: cohort.conversationId,
      text: `Forge replies were not seen live by ${agentDisplayName(sender.kind)} (${sender.title}); ${cohort.members.length} answers are available with forge.sh read-verdict.`,
    });
    return false;
  }

  /**
   * Drive one cohort from whatever phase it is in to gone. Every step is
   * idempotent, so this doubles as the crash-recovery path: expansion replays
   * without rewriting an artifact that is already there or duplicating a row, a
   * cohort that already knows its transport outcome does not send again, and the
   * cohort file is the last thing removed.
   */
  async function settleCohort(cohort: ReplyCohort, armed = false): Promise<void> {
    const answer = turnAnswerText(cohort.chatTitle, cohort.end);
    for (const member of cohort.members) await expandMember(cohort, member, answer);
    let current = cohort;
    if (current.phase === 'expanding')
      current = deps.cohorts.update(current, { phase: 'expanded' });
    const dispositions = new Map<string, boolean>();
    if (current.phase === 'delivered' || current.phase === 'cleaning') {
      for (const member of current.members) {
        if (!member.disposition)
          throw new Error(
            `reply cohort ${current.cohortId} is past its live attempt but member ${member.exchangeId} has no recorded outcome.`,
          );
        dispositions.set(member.exchangeId, member.disposition.delivered);
      }
    } else if (deps.pending.expired({ createdAt: current.createdAt })) {
      deps.showWarning(
        `Reply cohort ${current.cohortId} expired after 24 hours; its ${current.members.length} answers are kept for read-verdict without another live attempt.`,
      );
      for (const member of current.members) dispositions.set(member.exchangeId, false);
    } else {
      const delivered = await deliverGroup(current, answer, armed);
      for (const member of current.members) dispositions.set(member.exchangeId, delivered);
    }
    if (current.phase !== 'delivered' && current.phase !== 'cleaning') {
      current = deps.cohorts.update(current, {
        phase: 'delivered',
        members: current.members.map((member) => ({
          ...member,
          disposition: { delivered: dispositions.get(member.exchangeId) as boolean },
        })),
      });
    }
    for (const member of current.members)
      await appendTransportEvent(
        current,
        member.exchangeId,
        dispositions.get(member.exchangeId) as boolean,
      );
    if (current.phase !== 'cleaning') current = deps.cohorts.update(current, { phase: 'cleaning' });
    for (const member of current.members) deps.pending.remove(member.exchangeId);
    deps.cohorts.remove(current.cohortId);
  }

  async function settleGroup(records: PendingAgentReply[], end: BusTurnEnd): Promise<void> {
    const chatTitle = chatTitleFor(records[0].conversationId);
    // Armed before the live attempt: a job that finishes during the delivery
    // must already find the route. Newest member = the exchange the sender waits on.
    const armed = deps.armBackgroundReply?.(records[records.length - 1], end) ?? false;
    // Before this succeeds the caller must retain the original logical outcome.
    const cohort = deps.cohorts.create({ members: records, chatTitle, end });
    try {
      await settleCohort(cohort, armed);
    } catch (error) {
      deps.showWarning(
        `Forge could not finish the reply cohort ${cohort.cohortId}; it remains durable: ${messageOf(error)}`,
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
          `Forge could not settle reply ${turn.pendingReplyId ?? '(no id)'}: ${messageOf(error)}`,
        );
      }
    }
    for (const group of groups) {
      if (group.length === 1) {
        // One exchange already has one authoritative record — its own pending
        // file — so it keeps the single-exchange contract.
        try {
          await deps.settleOne(turnFromRecord(group[0]), end);
        } catch (error) {
          deps.showWarning(
            `Forge could not settle reply ${group[0].exchangeId}: ${messageOf(error)}`,
          );
        }
        continue;
      }
      await settleGroup(group, end);
    }
  }

  /**
   * Finish the cohorts whose owning window is gone, and report every exchange id
   * a cohort owns — including the ones left for a live owner — so ordinary
   * pending-reply recovery cannot rewrite a cohort member as "Forge restarted
   * before answering".
   */
  async function recoverCohorts(): Promise<string[]> {
    let cohorts: ReplyCohort[];
    try {
      cohorts = deps.cohorts.list();
    } catch (error) {
      deps.showWarning(`Forge could not read the reply cohorts: ${messageOf(error)}`);
      throw error; // Unknown ownership must block ordinary pending recovery.
    }
    const owned: string[] = [];
    for (const cohort of cohorts) {
      if (cohort.workspace !== deps.workspaceRoot) continue;
      owned.push(...cohort.members.map((member) => member.exchangeId));
      // A settlement this machine is still running belongs to its own window.
      try {
        const claimed = deps.cohorts.claim(cohort.cohortId, deps.isOwnerAlive);
        if (!claimed) continue;
        try {
          await settleCohort(claimed);
        } finally {
          deps.cohorts.releaseClaim(cohort.cohortId);
        }
      } catch (error) {
        deps.showWarning(
          `Forge could not finish reply cohort ${cohort.cohortId}: ${messageOf(error)}. It is kept and retried at the next start-up.`,
        );
      }
    }
    return owned;
  }

  return { settle, recoverCohorts };
}
