import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import type { BusTurnEnd } from '../bus/agentInboxPrompt';
import { writeFileAtomicSync } from '../../util/atomicWrite';
import { parseJsonValue } from '../../util/jsonInput';
import {
  isFileSystemFailure,
  pendingSchema,
  quarantineRecordFile,
  type CorruptRecordReporter,
  type PendingAgentReply,
} from './pendingAgentReplies';
import { acquireLock, releaseLock } from '../state/lock';
import { getHostIdentity, isHostAlive } from '../state/hostIdentity';
import { processIsAlive } from '../bus/windowEndpoints';
import { errorCode } from '../../util/errorCode';
import { errorMessage } from '../../util/describeError';
import { getLogger } from '../../util/logger';

const activeRecoveries = new Set<string>();

/** Durable record for one logical settlement of several inbound replies.
 * Write the cohort before updating members; recovery replays it into individual verdicts.
 * The cohort id, not matching answer text, defines which exchanges settled together.
 */

const REPLY_COHORT_DIR_NAME = 'reply-cohorts';

/** The one snapshot format this store has ever written. */
export const REPLY_COHORT_VERSION = 1;

const replyCohortPhaseSchema = z.enum([
  /** Snapshot on disk; members not all settled yet. */
  'expanding',
  /** Every member has canonical authorization and a readable — or already
   *  acknowledged — artifact. Safe to hand the group to its sender once. */
  'expanded',
  /** The live attempt's actual outcome is recorded for every member. */
  'delivered',
  /** Pending member records are being removed; the cohort file goes last. */
  'cleaning',
]);
type ReplyCohortPhase = z.infer<typeof replyCohortPhaseSchema>;

// Typed by shape here; the snapshot's own type narrows `end` back to
// `BusTurnEnd`, because zod's optional inference adds `| undefined` and
// `exactOptionalPropertyTypes` would refuse that at every `BusTurnEnd` call.
const busTurnEndSchema = z
  .object({
    kind: z.enum(['completed', 'failed', 'cancelled', 'interrupted']),
    error: z.string().optional(),
    finalText: z.string().optional(),
  })
  .strict();

const cohortMemberSchema = z
  .object({
    exchangeId: z.string().uuid(),
    /** The pending record exactly as it read before any member was settled. */
    pending: pendingSchema,
    /** Only from the `delivered` phase: what the transport actually did. */
    disposition: z.object({ delivered: z.boolean() }).strict().optional(),
  })
  .strict();
export type ReplyCohortMember = z.infer<typeof cohortMemberSchema>;

const replyCohortSchema = z
  .object({
    version: z.literal(REPLY_COHORT_VERSION),
    cohortId: z.string().uuid(),
    ownerPid: z.number().int().positive(),
    ownerStartedAt: z.number().nonnegative().optional(),
    createdAt: z.number().int().nonnegative(),
    workspace: z.string().min(1),
    conversationId: z.string().min(1),
    chatTitle: z.string().min(1),
    end: busTurnEndSchema,
    phase: replyCohortPhaseSchema,
    members: z.array(cohortMemberSchema).min(1),
  })
  .strict();
export type ReplyCohort = Omit<z.infer<typeof replyCohortSchema>, 'end'> & { end: BusTurnEnd };

/** Shape parse plus the rules a shape parse cannot state. */
export function assertReplyCohort(value: unknown): ReplyCohort {
  const parsed = replyCohortSchema.parse(value);
  const cohort: ReplyCohort = {
    ...parsed,
    end: {
      kind: parsed.end.kind,
      ...(parsed.end.error !== undefined ? { error: parsed.end.error } : {}),
      ...(parsed.end.finalText !== undefined ? { finalText: parsed.end.finalText } : {}),
    },
  };
  const seen = new Set<string>();
  for (const member of cohort.members) {
    if (seen.has(member.exchangeId))
      throw new Error(`Reply cohort ${cohort.cohortId} lists member ${member.exchangeId} twice.`);
    seen.add(member.exchangeId);
    if (member.pending.exchangeId !== member.exchangeId)
      throw new Error(
        `Reply cohort ${cohort.cohortId} member ${member.exchangeId} carries exchange ${member.pending.exchangeId}.`,
      );
    if (
      member.pending.workspace !== cohort.workspace ||
      member.pending.conversationId !== cohort.conversationId ||
      member.pending.sender.kind !== cohort.members[0].pending.sender.kind ||
      member.pending.sender.sessionId !== cohort.members[0].pending.sender.sessionId
    )
      throw new Error(
        `Reply cohort ${cohort.cohortId} mixes chats or sender sessions in one settlement.`,
      );
  }
  return cohort;
}

export class ReplyCohorts {
  private readonly directory: string;

  constructor(
    root: string,
    private readonly now: () => number = Date.now,
    private readonly pid: number = process.pid,
    private readonly reportCorrupt: CorruptRecordReporter | undefined = undefined,
  ) {
    this.directory = path.join(root, REPLY_COHORT_DIR_NAME);
  }

  /**
   * Write the snapshot for one logical settlement, atomically, before any
   * member is touched. Separate calls always get separate cohort ids, even when
   * two turns return identical text.
   */
  create(input: {
    members: readonly PendingAgentReply[];
    chatTitle: string;
    end: BusTurnEnd;
  }): ReplyCohort {
    const [first] = input.members;
    if (!first) throw new Error('A reply cohort needs at least one member.');
    const cohort = assertReplyCohort({
      version: REPLY_COHORT_VERSION,
      cohortId: randomUUID(),
      ownerPid: this.pid,
      createdAt: this.now(),
      workspace: first.workspace,
      conversationId: first.conversationId,
      chatTitle: input.chatTitle,
      end: input.end,
      phase: 'expanding' satisfies ReplyCohortPhase,
      members: input.members.map((pending) => ({
        exchangeId: pending.exchangeId,
        pending,
      })),
    });
    this.write(cohort);
    return cohort;
  }

  /**
   * Every cohort on disk. One bad file is that file's problem, never the whole
   * list's: its bytes are quarantined aside and the reason is reported, and the
   * cohorts beside it still come back. A file the OS will not hand us stays
   * where it is for the next pass — nothing here proves it is corrupt.
   *
   * What quarantining a cohort costs: its members stop being claimed by it and
   * fall back to ordinary pending recovery. One whose cohort had already
   * delivered can be answered a second time (at least once, at most one extra);
   * one that died before expansion reads "Forge restarted before answering",
   * because its real end now lives only in the `.corrupt` copy; in the cleaning
   * phase only the unseen wake can be lost.
   */
  list(): ReplyCohort[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.directory).filter((name) => name.endsWith('.json'));
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return [];
      throw error;
    }
    const cohorts: ReplyCohort[] = [];
    for (const name of names) {
      try {
        cohorts.push(this.read(name));
      } catch (error) {
        // Gone between the directory read and this one: a settlement finishing
        // its cleanup, not a fault, so it is skipped without a word.
        if (errorCode(error) === 'ENOENT') continue;
        const reason = errorMessage(error);
        if (isFileSystemFailure(error)) {
          this.report(`Forge could not read reply cohort ${name} and left it in place: ${reason}`);
          continue;
        }
        quarantineRecordFile(this.directory, name, 'reply cohort', reason, (message) =>
          this.report(message),
        );
      }
    }
    return cohorts;
  }

  private read(name: string): ReplyCohort {
    const target = path.join(this.directory, name);
    const cohort = assertReplyCohort(parseJsonValue(fs.readFileSync(target, 'utf8')));
    if (path.basename(name) !== `${cohort.cohortId}.json`)
      throw new Error(`Reply cohort filename does not match cohort ${cohort.cohortId} (${name}).`);
    return cohort;
  }

  private report(message: string): void {
    getLogger().warn(message);
    this.reportCorrupt?.(message);
  }

  /** Claim under a short machine-wide lock, then keep ownership across awaits. */
  claim(cohortId: string, alive?: (pid: number) => boolean): ReplyCohort | undefined {
    const file = this.fileFor(cohortId);
    if (activeRecoveries.has(file)) return undefined;
    const holder = getHostIdentity();
    const lock = `${file}.lock`;
    acquireLock(lock, holder, {}, Date.now() + 5_000);
    try {
      if (!fs.existsSync(file)) return undefined;
      const current = assertReplyCohort(parseJsonValue(fs.readFileSync(file, 'utf8')));
      if (current.cohortId !== cohortId)
        throw new Error('Reply cohort identity changed before claim.');
      const live = alive
        ? alive(current.ownerPid)
        : current.ownerStartedAt === undefined
          ? processIsAlive(current.ownerPid)
          : isHostAlive({ pid: current.ownerPid, startedAt: current.ownerStartedAt });
      if (live || activeRecoveries.has(file)) return undefined;
      const claimed = { ...current, ownerPid: holder.pid, ownerStartedAt: holder.startedAt };
      this.write(claimed);
      activeRecoveries.add(file);
      return claimed;
    } finally {
      releaseLock(lock, holder);
    }
  }

  releaseClaim(cohortId: string): void {
    activeRecoveries.delete(this.fileFor(cohortId));
  }

  /** Rewrite the whole snapshot with a new phase, members or dispositions. */
  update(
    cohort: ReplyCohort,
    change: Partial<Pick<ReplyCohort, 'phase' | 'members'>>,
  ): ReplyCohort {
    const next = assertReplyCohort({ ...cohort, ...change });
    if (next.cohortId !== cohort.cohortId || next.version !== cohort.version)
      throw new Error(
        `Reply cohort ${cohort.cohortId} changed its identity while being rewritten.`,
      );
    this.write(next);
    return next;
  }

  remove(cohortId: string): void {
    try {
      fs.unlinkSync(this.fileFor(cohortId));
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
  }

  private write(cohort: ReplyCohort): void {
    fs.mkdirSync(this.directory, { recursive: true });
    writeFileAtomicSync(this.fileFor(cohort.cohortId), `${JSON.stringify(cohort, null, 2)}\n`);
  }

  private fileFor(cohortId: string): string {
    return path.join(this.directory, `${z.string().uuid().parse(cohortId)}.json`);
  }
}
