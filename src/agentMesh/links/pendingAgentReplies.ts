import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { writeFileAtomicSync } from '../../util/atomicWrite';
import { parseJsonValue } from '../../util/jsonInput';
import type { AgentSenderMetadata, AgentLink } from './chatAgentLinks';
import { agentSenderMetadataSchema } from './chatAgentLinks';
import { errorCode } from '../../util/errorCode';
import { errorMessage } from '../../util/describeError';
import { getLogger } from '../../util/logger';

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

/** What a store does with a record file it can no longer trust. The window
 *  wires this to its warning toast; the log line is written either way, so a
 *  caller that wires nothing still hears about it. */
export type CorruptRecordReporter = (message: string) => void;

/**
 * Move one durable record file aside when its bytes, its shape or its name
 * cannot be trusted, so `list()` stops matching it (the aside does not end in
 * `.json`) and the bytes stay readable for forensics. Never deletes: renaming
 * the aside back restores the record. Shared by the pending-reply and
 * reply-cohort stores, which quarantine the same way.
 *
 * `what` names the record kind in the sentence the owner reads.
 */
export function quarantineRecordFile(
  directory: string,
  name: string,
  what: string,
  reason: string,
  report: CorruptRecordReporter,
): void {
  const aside = `${name}.corrupt-${Date.now()}`;
  try {
    fs.renameSync(path.join(directory, name), path.join(directory, aside));
    report(`Forge moved the unreadable ${what} ${name} aside to ${aside}: ${reason}`);
  } catch (error) {
    report(
      `Forge could not read ${what} ${name} and could not move it aside: ${reason}; ${errorMessage(error)}`,
    );
  }
}

/**
 * The filesystem codes that say nothing about whether the bytes are corrupt: the
 * file is there, but this process cannot hand it over right now. Those stay where
 * they are, because the next pass may well read them. Every other failure — a
 * code from some other subsystem, no code at all, or a directory sitting under a
 * record's name, which never fixes itself — is a record this build cannot trust,
 * and is quarantined once. `ENOENT` never reaches here: the caller handles it
 * first, because the file was removed and that is normal.
 */
const LEAVE_IN_PLACE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'EMFILE', 'ENFILE', 'EAGAIN']);

export function isFileSystemFailure(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && LEAVE_IN_PLACE_CODES.has(code);
}

export class PendingAgentReplies {
  private readonly directory: string;

  constructor(
    root: string,
    private readonly now: () => number = Date.now,
    private readonly pid: number = process.pid,
    private readonly reportCorrupt: CorruptRecordReporter | undefined = undefined,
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

  /**
   * Every record on disk. One bad file is that file's problem, never the whole
   * list's: its bytes are quarantined aside and the reason is reported, and the
   * records beside it still come back. A file the OS will not hand us stays
   * where it is for the next pass — nothing here proves it is corrupt.
   */
  list(): PendingAgentReply[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.directory).filter((name) => name.endsWith('.json'));
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return [];
      throw error;
    }
    const records: PendingAgentReply[] = [];
    for (const name of names) {
      try {
        records.push(this.read(name));
      } catch (error) {
        // Gone between the directory read and this one: that is a settlement
        // finishing, not a fault, so it is skipped without a word.
        if (errorCode(error) === 'ENOENT') continue;
        const reason = errorMessage(error);
        if (isFileSystemFailure(error)) {
          this.report(`Forge could not read pending reply ${name} and left it in place: ${reason}`);
          continue;
        }
        quarantineRecordFile(this.directory, name, 'pending reply', reason, (message) =>
          this.report(message),
        );
      }
    }
    return records;
  }

  private read(name: string): PendingAgentReply {
    const target = path.join(this.directory, name);
    const record = pendingSchema.parse(parseJsonValue(fs.readFileSync(target, 'utf8')));
    if (path.basename(name) !== `${record.exchangeId}.json`)
      throw new Error(`Pending reply filename does not match exchange ${record.exchangeId}.`);
    return record;
  }

  private report(message: string): void {
    getLogger().warn(message);
    this.reportCorrupt?.(message);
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
