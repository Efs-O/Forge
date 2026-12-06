/**
 * One reply-cohort member, made durable and readable before the batch lets its
 * sender believe the answer exists: the answer moved into the verdict artifact,
 * the canonical authorization row written, and the member read back the way
 * its sender will read it.
 *
 * Split out of `makeAgentReplyBatch` (clone-ready plan function wave). The
 * batch owns the cohort file and the one live send; this file owns what has to
 * be true of a member, and why a missing artifact is sometimes correct.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { BusPaths } from '../bus/agentBus';
import { appendEvent, readEvents, type ExchangeLogPaths } from '../state/exchangeLog';
import {
  readVerdictArtifact,
  verdictArtifactPath,
  verdictEventId,
  writeReplyArtifact,
} from '../state/verdictArtifact';
import type { AgentSenderMetadata } from './chatAgentLinks';
import type { PendingAgentReply, PendingAgentReplies } from './pendingAgentReplies';
import type { ReplyCohort, ReplyCohortMember } from './replyCohorts';
import { errorMessage } from '../../util/describeError';
import { errorCode } from '../../util/errorCode';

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

function isMissingRecord(error: unknown): boolean {
  return errorCode(error) === 'ENOENT';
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
async function appendAuthorizationEvent(
  record: PendingAgentReply,
  logPaths: ExchangeLogPaths,
): Promise<void> {
  await appendEvent(logPaths, {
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
function assertMemberReadable(exchangeId: string, sender: AgentSenderMetadata, root: string): void {
  try {
    readVerdictArtifact(busPathsFor(root), exchangeId, sender.kind, sender.sessionId);
  } catch (error) {
    if (!isMissingRecord(error))
      throw new Error(
        `reply member ${exchangeId} is not readable for its sender: ${errorMessage(error)}`,
      );
  }
}

/** True once the canonical authorization row for this exchange is in the log.
 *  Past that row a missing artifact means the answer is over — acknowledged,
 *  or pruned unread after 24 h — never that its write was lost, because the
 *  artifact is always written before the row. */
function isAuthorized(exchangeId: string, logPaths: ExchangeLogPaths): boolean {
  return readEvents(logPaths.log).some((event) => event.eventId === verdictEventId(exchangeId));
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
export async function expandCohortMember(
  cohort: ReplyCohort,
  member: ReplyCohortMember,
  answer: string,
  parts: { pending: PendingAgentReplies; root: string; logPaths: ExchangeLogPaths },
): Promise<void> {
  try {
    parts.pending.markFinished(member.exchangeId, { kind: cohort.end.kind, text: answer });
  } catch (error) {
    // Its record is already gone: a previous pass finished the member and the
    // cleanup that follows. The verdict is what has to survive, not the record.
    if (!isMissingRecord(error)) throw error;
  }
  if (
    !isAuthorized(member.exchangeId, parts.logPaths) ||
    fs.existsSync(verdictArtifactPath(parts.root, member.exchangeId))
  )
    writeReplyArtifact(parts.root, member.exchangeId, answer);
  await appendAuthorizationEvent(member.pending, parts.logPaths);
  assertMemberReadable(member.exchangeId, member.pending.sender, parts.root);
}
