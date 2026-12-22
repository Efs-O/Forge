import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { writeFileAtomicSync } from '../../util/atomicWrite';
import { parseJsonValue } from '../../util/jsonInput';
import type { AgentSenderMetadata, AgentLink } from './chatAgentLinks';
import { agentSenderMetadataSchema } from './chatAgentLinks';
import { errorCode } from '../../util/errorCode';

export const PENDING_AGENT_REPLY_TTL_MS = 24 * 60 * 60_000;

export const recoveryReplyRouteSchema = z
  .object({
    exchangeId: z.string().uuid(),
    sender: agentSenderMetadataSchema,
    conversationId: z.string().min(1),
    workspace: z.string().min(1),
    createdAt: z.number().int().nonnegative(),
    // Why the route exists. Absent reads as `restart`, so every chat saved
    // before 0.17.244 loads unchanged and behaves as it did: an owner-typed
    // turn answers the sender. `background-job` is armed when a bus turn ends
    // with the chat's background jobs still running, and only a turn the exit
    // notice of one of those jobs started answers the sender.
    reason: z.enum(['restart', 'background-job']).optional(),
    // When the 24 h clock was last refreshed (round-5 finding 2). The route
    // keeps qualifying turns against `createdAt`, the moment it was armed;
    // this stamp only moves the expiry, so a notice queued earlier keeps its
    // arrival stamp and still counts. Absent reads as `createdAt`.
    expiresAt: z.number().int().nonnegative().optional(),
    collect: z.boolean().optional(),
  })
  .strict();
export type RecoveryReplyRoute = z.infer<typeof recoveryReplyRouteSchema>;

/**
 * The route a bus turn leaves behind when the chat that answered it still has
 * a background job running: the answer that job's exit notice wakes has to
 * reach the same sender the settled turn already answered. One home, because
 * both the single-exchange path and the batch/cohort settle path arm it.
 */
export function backgroundJobReplyRoute(
  record: Pick<
    PendingAgentReply,
    'exchangeId' | 'sender' | 'conversationId' | 'workspace' | 'collect'
  >,
  now: number = Date.now(),
): RecoveryReplyRoute {
  return recoveryReplyRouteSchema.parse({
    exchangeId: record.exchangeId,
    sender: record.sender,
    conversationId: record.conversationId,
    workspace: record.workspace,
    createdAt: now,
    reason: 'background-job',
    ...(record.collect ? { collect: true } : {}),
  });
}

/**
 * The sentence a settled reply ends with when arming this route also armed a
 * `background-job` reply route. Without it a sender reads the first answer as
 * the end of the exchange and stops watching; the footer in
 * `busContent.forgeInboundPrompt` promises the later answer too, and this is
 * the turn that says it is actually coming. Pinned whole by its tests: it is
 * text the sender reads.
 */
const BACKGROUND_JOB_PENDING_REPLY_NOTICE =
  'Forge: this chat still has a background job running. The answer it writes when the job finishes will be delivered here too.';

export function withBackgroundJobPendingNotice(reply: string): string {
  return `${reply}\n\n${BACKGROUND_JOB_PENDING_REPLY_NOTICE}`;
}

/**
 * The two fields a settled recovery-route delivery writes to the exchange log.
 * A `background-job` route answers several wakes for one exchange, so each
 * delivery gets its own event id — one id per exchange would let the log's
 * dedupe swallow the second row — and the detail says which kind of route was
 * answered, because "recovery reply" would read like a restart to a reader.
 */
export function recoveryReplyVerdict(
  route: RecoveryReplyRoute,
  ts: number,
  delivered: boolean,
): { eventId: string; detail: string } {
  return route.reason === 'background-job'
    ? {
        eventId: `background-verdict-${route.exchangeId}-${ts}`,
        detail: delivered
          ? 'background-job reply delivered to the live sender session'
          : 'background-job reply retained for read-verdict',
      }
    : {
        eventId: `recovery-verdict-${route.exchangeId}`,
        detail: delivered
          ? 'recovery reply delivered to the live sender session'
          : 'recovery reply retained for read-verdict',
      };
}

/** Exported so the reply-cohort store validates its member snapshots against
 *  this record's own contract instead of a second copy that can drift. */
export const pendingSchema = z
  .object({
    exchangeId: z.string().uuid(),
    sender: agentSenderMetadataSchema,
    conversationId: z.string().min(1),
    workspace: z.string().min(1),
    ownerPid: z.number().int().positive(),
    createdAt: z.number().int().nonnegative(),
    collect: z.boolean().optional(),
    state: z.enum(['admitted', 'running', 'finished']),
    outcome: z
      .object({
        kind: z.enum(['completed', 'failed', 'cancelled', 'interrupted']),
        text: z.string(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type PendingAgentReply = z.infer<typeof pendingSchema>;

/**
 * The link a delivery owes the record's sender when the chat's current link
 * names a different session — a takeover. Built only from what the record
 * holds: the sender's identity and title at admission, and the workspace
 * folder as cwd (inbound links use the workspace folder as cwd too, see
 * `inboundAgentRouting.createInboundLink`). `linkedAt` and `lastUsedAt` both
 * take the record's `createdAt`, the only timestamp the record carries, and
 * fall back to now when it is absent; `origin` is `first-inbound`, because the
 * record was created by an inbound message. This link is never persisted — the
 * timestamps only describe the pairing, not the chat's index.
 */
export function senderLink(record: {
  sender: AgentSenderMetadata;
  workspace: string;
  createdAt?: number | undefined;
}): AgentLink {
  const at = record.createdAt ?? Date.now();
  return {
    kind: record.sender.kind,
    sessionId: record.sender.sessionId,
    cwd: record.workspace,
    title: record.sender.title,
    linkedAt: at,
    lastUsedAt: at,
    origin: 'first-inbound',
  };
}

export class PendingAgentReplies {
  private readonly directory: string;

  constructor(
    root: string,
    private readonly now: () => number = Date.now,
    private readonly pid: number = process.pid,
  ) {
    this.directory = path.join(root, 'pending-replies');
  }

  create(
    sender: AgentSenderMetadata,
    conversationId: string,
    workspace: string,
    collect = false,
  ): PendingAgentReply {
    const record = pendingSchema.parse({
      exchangeId: randomUUID(),
      sender,
      conversationId,
      workspace,
      ...(collect ? { collect: true } : {}),
      ownerPid: this.pid,
      createdAt: this.now(),
      state: 'admitted',
    });
    this.write(record);
    return record;
  }

  markRunning(exchangeId: string): PendingAgentReply {
    return this.update(exchangeId, (record) => ({ ...record, state: 'running' }));
  }

  markFinished(exchangeId: string, outcome: PendingAgentReply['outcome']): PendingAgentReply {
    if (!outcome) throw new Error('A pending reply needs its final turn outcome.');
    return this.update(exchangeId, (record) => ({ ...record, state: 'finished', outcome }));
  }

  remove(exchangeId: string): void {
    this.removeFile(this.file(exchangeId));
  }

  list(): PendingAgentReply[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.directory).filter((name) => name.endsWith('.json'));
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return [];
      throw error;
    }
    return names.map((name) => {
      const record = pendingSchema.parse(
        parseJsonValue(fs.readFileSync(path.join(this.directory, name), 'utf8')),
      );
      if (path.basename(name) !== `${record.exchangeId}.json`)
        throw new Error(`Pending reply filename does not match exchange ${record.exchangeId}.`);
      return record;
    });
  }

  expired(record: Pick<PendingAgentReply, 'createdAt'>): boolean {
    return this.now() - record.createdAt >= PENDING_AGENT_REPLY_TTL_MS;
  }

  private update(
    exchangeId: string,
    change: (record: PendingAgentReply) => PendingAgentReply,
  ): PendingAgentReply {
    const file = this.file(exchangeId);
    const current = pendingSchema.parse(parseJsonValue(fs.readFileSync(file, 'utf8')));
    const next = pendingSchema.parse(change(current));
    this.write(next);
    return next;
  }

  private write(record: PendingAgentReply): void {
    fs.mkdirSync(this.directory, { recursive: true });
    writeFileAtomicSync(this.file(record.exchangeId), `${JSON.stringify(record, null, 2)}\n`);
  }

  private file(exchangeId: string): string {
    const id = z.string().uuid().parse(exchangeId);
    return path.join(this.directory, `${id}.json`);
  }

  private removeFile(file: string): void {
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
  }
}
