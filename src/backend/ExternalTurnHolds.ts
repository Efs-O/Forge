import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { isProcessAlive } from '../util/processLiveness';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import { writeFileAtomicSync } from '../util/atomicWrite';
import { parseJsonValue } from '../util/jsonInput';
import { errorCode } from '../util/errorCode';
import {
  chatsUsingServer,
  delayUnlessCancelled,
  EXTERNAL_HOLD_CANCELLED,
  type ExternalTurnLimit,
} from './ExternalTurnHoldLimit';

const log = getLogger();

export interface ExternalTurnHold {
  id: string;
  model: string;
  pid: number;
  conversationId: string;
  title: string;
  expiresAt: number;
}

/** A hold record as `writeExternalHold` writes it; the schema a reader must
 *  prove before acting on it. A record that fails it is reclaimed below, which
 *  is what an unreadable record has always meant here. */
const ExternalTurnHoldSchema = z.object({
  id: z.string(),
  model: z.string(),
  pid: z.number().int().positive(),
  conversationId: z.string(),
  title: z.string(),
  expiresAt: z.number(),
});

/** The lock's owner record. Both fields are optional: the writer creates the
 *  lock directory before it writes this file, so an empty or partial record is
 *  a normal sight, and the reclaim logic reads a missing pid as "no owner". */
const LockOwnerSchema = z.object({
  pid: z.number().int().positive().optional(),
  ownerId: z.string().optional(),
});

export interface ExternalTurnLease {
  release(): void;
}

const EXTERNAL_HOLD_TTL_MS = 90_000;
const EXTERNAL_HOLD_REFRESH_MS = 15_000;
/** How often a turn waiting for a free place re-checks the holds. */
const EXTERNAL_HOLD_WAIT_RECHECK_MS = 1_000;

function secondsSince(now: number, since: number): string {
  return ((now - since) / 1000).toFixed(1);
}

/**
 * Machine-wide turn holds over managed external servers: one JSON record per
 * live turn under `<root>/external-turn-holds`, refreshed on an interval and
 * reclaimed when the writing process dies.
 *
 * `SharedRuntimeRegistry` forwards to this owner; the on-disk layout, TTL,
 * refresh interval and lock path are shared across windows.
 */
export class ExternalTurnHolds {
  private readonly root: string;
  /** True while this window knows it made a residency change that no reader can
   *  see in the token. Its own answer then becomes "cannot prove", so nothing in
   *  this window may trust a residency map until a publication succeeds again —
   *  and any later success publishes a token no earlier read can match anyway. */
  private residencyPublicationBroken = false;

  constructor(
    root = path.join(process.env.LOCALAPPDATA ?? '', 'forge-llm', 'shared-runtimes'),
    private readonly isAlive: (pid: number) => boolean = isProcessAlive,
    private readonly now: () => number = Date.now,
  ) {
    this.root = root;
  }

  /**
   * Hold a managed external server for a whole sidebar turn in machine-wide lease files.
   * Only a hold on a model that `shares` a card refuses it, as `prepareExternalForRequest`
   * does. Live turns refresh the TTL; dead hosts and expired turns are reclaimed.
   */
  async acquireExternalTurnHold(
    model: string,
    conversationId: string,
    title: string,
    shares: (otherModel: string) => boolean,
    limit?: ExternalTurnLimit,
  ): Promise<ExternalTurnLease> {
    const id = `${process.pid}-${crypto.randomUUID()}`;
    const file = this.externalHoldPath(id);
    let waitedSince: number | undefined;
    let shownKey: string | undefined;
    try {
      for (;;) {
        // The places check and the claim are one section under the lock. When the
        // server is full the lock is released before any wait, so other windows
        // are never held up by this one (their deadline is 5 s).
        const full = await this.withExternalTurnHoldLock(async () => {
          const holders = this.externalTurnHolders();
          const conflict = holders.find((h) => h.model !== model && shares(h.model));
          if (conflict) throw externalHoldConflict(conflict, model);
          if (limit) {
            if (limit.signal?.aborted) throw new Error(EXTERNAL_HOLD_CANCELLED);
            const others = chatsUsingServer(holders, model, conversationId, limit.sameServer);
            if (others.length >= limit.places) return others;
          }
          this.writeExternalHold(file, {
            id,
            model,
            pid: process.pid,
            conversationId,
            title,
            expiresAt: this.now() + EXTERNAL_HOLD_TTL_MS,
          });
          return undefined;
        });
        if (!full || !limit) break;
        if (waitedSince === undefined) {
          waitedSince = this.now();
          log.info(
            `[turn-holds] chat '${title}' waits for a free place on ${model}: ` +
              `${full.length} other chat(s) use its ${limit.places} place(s)`,
          );
        }
        const key = full.map((h) => `${h.conversationId}\n${h.title}`).join('\n');
        if (key !== shownKey) {
          shownKey = key;
          limit.onBlocked?.({ running: full, places: limit.places });
        }
        await delayUnlessCancelled(EXTERNAL_HOLD_WAIT_RECHECK_MS, limit.signal);
      }
    } catch (error) {
      if (waitedSince !== undefined) {
        log.info(
          `[turn-holds] chat '${title}' stopped waiting for ${model} after ` +
            `${secondsSince(this.now(), waitedSince)} s: ${describeError(error)}`,
        );
      }
      throw error;
    }
    if (waitedSince !== undefined) {
      log.info(
        `[turn-holds] chat '${title}' got a place on ${model} after ` +
          `${secondsSince(this.now(), waitedSince)} s`,
      );
    }
    return this.holdLease(id, file);
  }

  /**
   * Take a hold while the caller ALREADY holds the machine-wide lock, so its
   * conflict check, its GPU frees and this claim are one critical section
   * instead of two: otherwise another window can slip between the frees and the
   * claim and take the GPUs just freed for us. `acquireExternalTurnHold` cannot
   * be used inside that lock — it waits on the same non-reentrant `mkdir` lock
   * (BL-020). No conflict check here: the caller has just done it under the lock.
   */
  claimExternalTurnHold(model: string, conversationId: string, title: string): ExternalTurnLease {
    const id = `${process.pid}-${crypto.randomUUID()}`;
    const file = this.externalHoldPath(id);
    this.writeExternalHold(file, {
      id,
      model,
      pid: process.pid,
      conversationId,
      title,
      expiresAt: this.now() + EXTERNAL_HOLD_TTL_MS,
    });
    return this.holdLease(id, file);
  }

  /** The refresh interval and the idempotent release for a hold already written. */
  private holdLease(id: string, file: string): ExternalTurnLease {
    let released = false;
    const refresh = setInterval(() => {
      if (released) return;
      try {
        const current = this.readExternalHold(file);
        if (current?.pid === process.pid && current.id === id) {
          this.writeExternalHold(file, {
            ...current,
            expiresAt: this.now() + EXTERNAL_HOLD_TTL_MS,
          });
        }
      } catch (error) {
        log.warn(
          `[SharedRuntimeRegistry] could not refresh external turn hold ${id}: ${String(error)}`,
        );
      }
    }, EXTERNAL_HOLD_REFRESH_MS);
    refresh.unref?.();
    return {
      release: () => {
        if (released) return;
        released = true;
        clearInterval(refresh);
        // Publish BEFORE the record goes, never after: a scan that runs once the
        // record is gone must be able to see the newer token, while one that ran
        // before it still saw the hold (BL-032, Codex's fourth round — removing
        // first lets a reader scan in the gap and trust a map that is already
        // stale, and a crash in that gap leaves nothing to reclaim). If the
        // publication cannot be made at all the record stays: a hold another
        // window can see is a refusal, which is the safe side of a filesystem it
        // cannot write. The TTL cannot help here — BL-021 keeps an expired record
        // whose process lives, so this one lasts until this window exits.
        if (!this.bumpExternalResidencyGeneration()) return;
        fs.rmSync(file, { force: true });
      },
    };
  }

  /** Live managed-external turn holds, with records whose process died collected. */
  externalTurnHolders(): ExternalTurnHold[] {
    const dir = this.externalHoldDir();
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
    } catch {
      return [];
    }
    const holds: ExternalTurnHold[] = [];
    for (const name of files) {
      const file = path.join(dir, name);
      const hold = this.readExternalHold(file);
      if (hold && this.isAlive(hold.pid)) {
        holds.push(hold);
        continue;
      }
      // Keep expired holds while their process is alive: suspension can pause the
      // TTL sweep, and reclaiming would let another window unload a resumed turn's
      // model. For dead hosts, publish the residency change before removal; leave
      // the record for a later retry if publication fails.
      if (!this.bumpExternalResidencyGeneration()) continue;
      try {
        fs.rmSync(file, { force: true });
      } catch (error) {
        // `force` already covers a record that is gone; a concurrent window that
        // reclaimed it first, or one Windows has open, is the same outcome.
        const code = errorCode(error);
        if (code === 'ENOENT' || code === 'EBUSY' || code === 'EPERM') continue;
        log.warn(`[turn-holds] could not reclaim ${file}: ${describeError(error)}`);
      }
    }
    return holds;
  }

  /** Residency-change token for optimistic probes. Readers probe outside the
   * lock, then compare this token inside it; changed or missing tokens require
   * conservative freeing. Unique values avoid lost counter updates across windows.
   */
  externalResidencyGeneration(): string {
    if (this.residencyPublicationBroken) {
      // A change happened here that the token never recorded. Answering with the
      // token a reader might already hold would let it trust a map that is stale.
      return '';
    }
    try {
      return fs.readFileSync(this.residencyGenerationPath(), 'utf8');
    } catch {
      // Nothing to read: "cannot prove", which differs from every published
      // token, so a window that looked before the file existed still sees the
      // first change — and never mistakes an absent file for no change.
      return '';
    }
  }

  /** Publish that THIS window changed a managed server's residency, or that it
   *  cannot be trusted to know. A failed write removes the file rather than
   *  leaving the old token standing: a reader that had that token now reads `''`
   *  and takes the conservative path, so a lost publication cannot hide a change.
   *  Returns false only when NEITHER could be done — the old token is still
   *  readable and a reader would trust it — so the caller must keep whatever
   *  protection the record it was removing provides. */
  bumpExternalResidencyGeneration(): boolean {
    try {
      fs.mkdirSync(this.externalHoldDir(), { recursive: true });
      writeFileAtomicSync(
        this.residencyGenerationPath(),
        `${process.pid} ${this.now()} ${crypto.randomUUID()}\n`,
      );
      this.residencyPublicationBroken = false;
      return true;
    } catch (error) {
      try {
        fs.rmSync(this.residencyGenerationPath(), { force: true });
        // An absent file is itself "cannot prove", so this window is honest again.
        this.residencyPublicationBroken = false;
        log.warn(`[SharedRuntimeRegistry] residency change published as unknown: ${String(error)}`);
        return true;
      } catch {
        // Neither the token nor its removal could be written: the old token is
        // still readable and would be trusted, so this window's own answer becomes
        // unknown and the caller keeps whatever record it was about to remove.
        this.residencyPublicationBroken = true;
        log.error(
          `[SharedRuntimeRegistry] could not publish a residency change at all: ${String(error)} — ` +
            `a window that read the old token may still trust its residency map`,
        );
        return false;
      }
    }
  }

  async withExternalTurnHoldLock<T>(fn: () => Promise<T>): Promise<T> {
    const lock = path.join(this.externalHoldDir(), '.lock');
    const ownerFile = path.join(lock, 'owner.json');
    fs.mkdirSync(this.externalHoldDir(), { recursive: true });
    const deadline = this.now() + 5_000;
    const ownerId = crypto.randomUUID();
    for (;;) {
      try {
        fs.mkdirSync(lock);
        writeFileAtomicSync(ownerFile, `${JSON.stringify({ pid: process.pid, ownerId })}\n`);
        break;
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
        this.reclaimStaleLockIfDead(lock, ownerFile);
        if (this.now() >= deadline)
          throw new Error(
            'Timed out waiting for managed-server turn holds: another window is holding them ' +
              'while it checks or frees a managed model. Send again in a few seconds.',
          );
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    try {
      return await fn();
    } finally {
      try {
        const checked = LockOwnerSchema.safeParse(
          parseJsonValue(fs.readFileSync(ownerFile, 'utf8')),
        );
        if (!checked.success) {
          log.warn(
            `[turn-holds] lock owner record ${ownerFile} did not parse, so the lock was left: ${describeError(checked.error)}`,
          );
        } else if (checked.data.ownerId === ownerId) {
          fs.rmSync(lock, { recursive: true, force: true });
        }
      } catch (error) {
        // The lock may already have been reclaimed after a host interruption.
        if (errorCode(error) !== 'ENOENT') {
          log.warn(`[turn-holds] could not release ${lock}: ${describeError(error)}`);
        }
      }
    }
  }

  private reclaimStaleLockIfDead(lock: string, ownerFile: string): void {
    try {
      const checked = LockOwnerSchema.safeParse(parseJsonValue(fs.readFileSync(ownerFile, 'utf8')));
      if (!checked.success) {
        log.warn(
          `[turn-holds] lock owner record ${ownerFile} did not parse: ${describeError(checked.error)}`,
        );
      }
      const owner = checked.success ? checked.data : {};
      if (typeof owner.pid === 'number' && !this.isAlive(owner.pid)) {
        fs.rmSync(lock, { recursive: true, force: true });
      } else if (this.now() - fs.statSync(lock).mtimeMs > 10_000 && owner.pid === undefined) {
        // A crashed writer may die between mkdir and writing owner.json.
        fs.rmSync(lock, { recursive: true, force: true });
      }
    } catch (error) {
      // A partially-created lock is reclaimed after the stale threshold: no
      // owner record yet (ENOENT) or an unreadable one is that case. Anything
      // else is logged, because it is not the shape this reclaim expects.
      if (errorCode(error) !== 'ENOENT') {
        log.warn(
          `[turn-holds] could not check the lock owner ${ownerFile}: ${describeError(error)}`,
        );
      }
      try {
        if (this.now() - fs.statSync(lock).mtimeMs > 10_000)
          fs.rmSync(lock, { recursive: true, force: true });
      } catch (cleanupError) {
        // Another window removed it first.
        if (errorCode(cleanupError) !== 'ENOENT') {
          log.warn(`[turn-holds] could not reclaim ${lock}: ${describeError(cleanupError)}`);
        }
      }
    }
  }

  private externalHoldDir(): string {
    return path.join(this.root, 'external-turn-holds');
  }

  private externalHoldPath(id: string): string {
    return path.join(this.externalHoldDir(), `${id}.json`);
  }

  /** Not a `.json` hold record, so `externalTurnHolders` never reads it back as
   *  one, and not the `.lock` directory the reclaim logic stats. */
  private residencyGenerationPath(): string {
    return path.join(this.externalHoldDir(), '.residency-generation');
  }

  private readExternalHold(file: string): ExternalTurnHold | undefined {
    try {
      const checked = ExternalTurnHoldSchema.safeParse(
        parseJsonValue(fs.readFileSync(file, 'utf8')),
      );
      if (!checked.success) {
        log.warn(`[turn-holds] hold record ${file} did not parse: ${describeError(checked.error)}`);
        return undefined;
      }
      return checked.data;
    } catch (error) {
      // A record another window just reclaimed is the normal answer here.
      if (errorCode(error) === 'ENOENT') return undefined;
      log.warn(`[turn-holds] could not read hold record ${file}: ${describeError(error)}`);
      return undefined;
    }
  }

  private writeExternalHold(file: string, hold: ExternalTurnHold): void {
    writeFileAtomicSync(file, `${JSON.stringify(hold)}\n`);
  }
}

/**
 * Why a model cannot be taken: the advice differs by what the waiting window is
 * trying to do, and the wrong tail sends the agent hunting for a slot that does
 * not exist. `swap` is a request for another managed model, `local-load` is a
 * GGUF or Ollama model that needs the same GPUs, and `release` is an unload
 * this window asked for while another window is still serving the model.
 */
export function externalHoldConflict(
  hold: ExternalTurnHold,
  requestedModel: string,
  cause: 'swap' | 'local-load' | 'release' = 'swap',
): Error {
  if (cause === 'local-load') {
    return new Error(
      `Loading ${requestedModel} needs the GPUs ${hold.model} is using for chat ` +
        `'${hold.title}'. Wait for that turn to end, or switch this chat to ${hold.model}.`,
    );
  }
  if (cause === 'release') {
    return new Error(
      `Unloading ${hold.model} would cut off chat '${hold.title}' in another window. ` +
        `Wait for that turn to end, or unload from the window that is serving it.`,
    );
  }
  return new Error(
    `${hold.model} is serving chat '${hold.title}' right now. Loading ${requestedModel} would cut that turn off. ` +
      `Use ${hold.model} here (it may have a free slot), or wait for that turn to end.`,
  );
}
