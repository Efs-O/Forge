import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { z } from 'zod';
import {
  isHostAliveAsync,
  osProcessStartMsAsync,
  type HostId,
} from '../agentMesh/state/hostIdentity';
import { ownProcessStartMsEstimate } from '../util/processLiveness';
import { writeFileAtomicSync } from '../util/atomicWrite';
import { errorCode } from '../util/errorCode';
import { getLogger } from '../util/logger';
import { parseJsonValue } from '../util/jsonInput';

/**
 * Durable records for background `shell` jobs, one file per job under
 * `~/.forge/executions/`.
 *
 * The manager keeps jobs in memory, so after a window reload `execution`
 * action "list" answered `unknown execution id` and the job — and the chat that
 * started it — disappeared with no trace. These records let a new window say
 * what happened instead: the owning window is gone, so the job is lost; or the
 * owning window is still there, so the job is running elsewhere and is not
 * ours to stop.
 *
 * One file per job, written only by the window that started it, so no two
 * writers ever contend for one file. A reader that meets an unreadable record
 * skips it and names it in the log: it never deletes a record it did not write.
 */

/** Records older than this are dropped on the next read once their owner is gone. */
export const EXECUTION_RECORD_TTL_MS = 24 * 60 * 60 * 1000;
/** A claimed record or an atomicWrite temp file older than this is debris. */
export const EXECUTION_LEDGER_STALE_FILE_MS = 10 * 60 * 1000;

/** Shown once, for a record whose owning window no longer exists. */
export const LOST_EXECUTION_NOTE = 'lost: the window that ran it reloaded';

/** Shown for a record owned by another window that is still alive. */
export function foreignWindowNote(ownerPid: number): string {
  return `running in another Forge window (pid ${String(ownerPid)})`;
}

const RecordSchema = z.object({
  id: z.string().regex(/^exec-[0-9a-f-]+$/iu),
  command: z.string().min(1),
  args: z.array(z.string()),
  cwd: z.string(),
  startedAt: z.number().int().nonnegative(),
  /** The pid of the Forge window that started the job — not the job's own pid. */
  ownerPid: z.number().int().positive(),
  /** That window's OS start time: the pid-reuse guard (`hostIdentity.ts`). */
  ownerStartedAt: z.number().int().nonnegative(),
  conversationId: z.string().optional(),
});

export type ExecutionRecord = z.infer<typeof RecordSchema>;
/** What a caller supplies; the ledger fills in the owner identity. */
export type ExecutionRecordInput = Omit<ExecutionRecord, 'ownerPid' | 'ownerStartedAt'>;

export interface CrossWindowExecution extends ExecutionRecord {
  ownerState: 'lost' | 'running-elsewhere';
  note: string;
}

export interface ExecutionLedgerDeps {
  /** Defaults to `~/.forge/executions/`. */
  directory?: string;
  nowMs?: () => number;
  selfPid?: number;
  /** This window's identity, for the record it writes. */
  owner?: () => Promise<HostId>;
  /** Is the window named by `recorded` still the one that wrote it? */
  isHostAlive?: (recorded: HostId) => Promise<boolean>;
  log?: (line: string) => void;
}

/** `.<name>.json.forge-<uuid>.tmp` — an atomicWrite sibling left by a crash. */
const TEMP_FILE = /^\..*\.forge-[0-9a-fA-F-]+\.tmp$/u;
/** `<id>.json.claimed-<pid>` — a record a reader renamed to show once. */
const CLAIMED_FILE = /^(.+\.json)\.claimed-\d+$/u;

export class ExecutionLedger {
  private readonly directory: string;
  private readonly chains = new Map<string, Promise<void>>();
  private owner: HostId | undefined;

  constructor(private readonly deps: ExecutionLedgerDeps = {}) {
    this.directory = deps.directory ?? path.join(os.homedir(), '.forge', 'executions');
  }

  /**
   * Record a running job. Serialised per id with {@link remove}, so a job that
   * finishes before this write lands cannot leave the record behind.
   */
  write(record: ExecutionRecordInput): Promise<void> {
    return this.enqueue(record.id, async () => {
      try {
        const identity = await this.ownIdentity();
        const value = RecordSchema.parse({
          ...record,
          ownerPid: identity.pid,
          ownerStartedAt: identity.startedAt,
        });
        fs.mkdirSync(this.directory, { recursive: true });
        writeFileAtomicSync(this.filePath(value.id), `${JSON.stringify(value)}\n`);
      } catch (error) {
        // Losing the record costs the reload report, never the job itself.
        this.log(`Could not record background execution ${record.id}: ${message(error)}`);
      }
    });
  }

  /** Drop a record once this window knows the job's final state. */
  remove(id: string): Promise<void> {
    return this.enqueue(id, async () => {
      this.removeFile(this.filePath(id), `${id}.json`);
    });
  }

  /**
   * Every record this window did not write: the ones whose owner is gone
   * (claimed and shown as lost, then deleted) and the ones still owned by a
   * live window (shown, never touched from here). Stale claims and stale
   * atomicWrite temp files are deleted here and never listed.
   *
   * A record's age never decides on its own. A background job has no runtime
   * cap, so a record past {@link EXECUTION_RECORD_TTL_MS} whose owner is alive
   * still names a running job and is listed like any other; only a record whose
   * owner is gone is deleted, silently, as the backstop for a crash that left it
   * behind.
   */
  async readCrossWindow(): Promise<CrossWindowExecution[]> {
    let names: string[];
    try {
      names = fs.readdirSync(this.directory);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        this.log(`Could not read the background-execution ledger: ${message(error)}`);
      }
      return [];
    }
    const entries: CrossWindowExecution[] = [];
    for (const name of names) {
      const file = path.join(this.directory, name);
      if (TEMP_FILE.test(name) || CLAIMED_FILE.test(name)) {
        this.removeWhenStale(file, name);
        continue;
      }
      if (!name.endsWith('.json')) continue;
      const record = this.readRecord(file);
      if (!record) continue;
      if (await this.isOwnRecord(record)) continue;
      const expired = this.now() - record.startedAt >= EXECUTION_RECORD_TTL_MS;
      if (await this.ownerIsAlive({ pid: record.ownerPid, startedAt: record.ownerStartedAt })) {
        // A live owner keeps its record however old it is: the job it names may
        // have been running for two days, and deleting the record here would
        // leave no window able to say so.
        entries.push({
          ...record,
          ownerState: 'running-elsewhere',
          note: foreignWindowNote(record.ownerPid),
        });
        continue;
      }
      if (expired) {
        // The TTL is the backstop for any record a window died before deleting.
        // Gone silently: a week-old record whose owner is long dead is not news,
        // so it is never shown as `lost`.
        this.removeFile(file, name);
        continue;
      }
      if (this.claim(file)) {
        entries.push({ ...record, ownerState: 'lost', note: LOST_EXECUTION_NOTE });
      }
    }
    return entries.sort((a, b) => a.startedAt - b.startedAt);
  }

  /**
   * Is this record the one this window wrote? Pid alone does not answer that on
   * Windows, which reuses pids: a record a dead earlier window left behind that
   * carries a pid this window now holds would be skipped on every read — never
   * shown as lost, and past the TTL never deleted either. `ownerStartedAt` is
   * the same pid-reuse guard `hostIdentity.ts` uses, so both halves have to
   * match. Identity is resolved lazily, only for a record that shares our pid,
   * and the OS read is cached. When it cannot be resolved the record is taken as
   * ours: a live job of ours must never be called lost on a failed identity read.
   */
  private async isOwnRecord(record: ExecutionRecord): Promise<boolean> {
    if (record.ownerPid !== this.selfPid()) return false;
    try {
      return (await this.ownIdentity()).startedAt === record.ownerStartedAt;
    } catch (error) {
      this.log(
        `Could not resolve this window's identity for a background-execution record: ${message(error)}`,
      );
      return true;
    }
  }

  /**
   * Take a dead owner's record for showing: rename it to
   * `<id>.json.claimed-<our pid>` before showing it, so two readers that meet
   * it at the same moment cannot both report `lost`. A rename that fails
   * because the file is already gone means another window claimed it — that is
   * not an error, and this window shows nothing.
   */
  private claim(file: string): boolean {
    const claimed = `${file}.claimed-${String(this.selfPid())}`;
    try {
      fs.renameSync(file, claimed);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        this.log(`Could not claim background-execution record ${file}: ${message(error)}`);
      }
      return false;
    }
    this.removeFile(claimed, path.basename(claimed));
    return true;
  }

  private readRecord(file: string): ExecutionRecord | undefined {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      // Gone between readdir and read: another window finished or claimed it.
      if (errorCode(error) !== 'ENOENT') {
        this.log(`Skipping unreadable background-execution record ${file}: ${message(error)}`);
      }
      return undefined;
    }
    try {
      return RecordSchema.parse(parseJsonValue(text));
    } catch (error) {
      // A half-written record belongs to its writer; deleting it here could
      // race the very write that is still landing.
      this.log(`Skipping unreadable background-execution record ${file}: ${message(error)}`);
      return undefined;
    }
  }

  private removeWhenStale(file: string, name: string): void {
    let modifiedAt: number;
    try {
      modifiedAt = fs.statSync(file).mtimeMs;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        this.log(`Could not age background-execution debris ${file}: ${message(error)}`);
      }
      return;
    }
    // A claim younger than this is still in a live window's hands.
    if (this.now() - modifiedAt < EXECUTION_LEDGER_STALE_FILE_MS) return;
    this.removeFile(file, name);
  }

  private removeFile(file: string, name: string): void {
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        this.log(`Could not delete background-execution file ${name}: ${message(error)}`);
      }
    }
  }

  private async ownerIsAlive(recorded: HostId): Promise<boolean> {
    const isAlive = this.deps.isHostAlive ?? ((id: HostId) => isHostAliveAsync(id));
    try {
      return await isAlive(recorded);
    } catch (error) {
      // Unprovable death is alive: a job must never be called lost on a guess.
      this.log(`Could not verify the owner of a background-execution record: ${message(error)}`);
      return true;
    }
  }

  private async ownIdentity(): Promise<HostId> {
    if (this.deps.owner) return this.deps.owner();
    this.owner ??= {
      pid: process.pid,
      startedAt: (await osProcessStartMsAsync(process.pid)) ?? ownProcessStartMsEstimate(),
    };
    return this.owner;
  }

  private selfPid(): number {
    return this.deps.selfPid ?? process.pid;
  }

  private now(): number {
    return this.deps.nowMs?.() ?? Date.now();
  }

  private filePath(id: string): string {
    return path.join(this.directory, `${id}.json`);
  }

  private log(line: string): void {
    if (this.deps.log) this.deps.log(line);
    else getLogger().warn(line);
  }

  /** Keep writes and deletes of one id in order; ids are independent. */
  private enqueue(id: string, task: () => Promise<void>): Promise<void> {
    const previous = this.chains.get(id) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(task)
      .catch((error: unknown) => {
        this.log(`Background-execution ledger operation for ${id} failed: ${message(error)}`);
      });
    this.chains.set(id, next);
    void next.then(
      () => {
        if (this.chains.get(id) === next) this.chains.delete(id);
      },
      () => undefined,
    );
    return next;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The ledger the production manager writes to. */
export const executionLedger = new ExecutionLedger();
