import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { writeFileAtomicSync } from '../util/atomicWrite';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import { parseJson } from '../tools/jsonInput';
import { z } from 'zod';

/** Coalescing file outbox transfers job notices from the scheduler lease holder to Telegram.
 * Keep one pending atomic-write file per job; coalesce changes and summarize stale items by count.
 */

const log = getLogger();

/** One pending notification for a job. At most one file per job id. */
export const outboxItemSchema = z.object({
  /** The job id (also the file name). */
  job_id: z.string(),
  /** The job's display name, used by the stale-count message. */
  name: z.string(),
  /** The newest message, already formatted by the scheduler. */
  text: z.string(),
  /** Epoch ms of the newest change. */
  changed_at: z.number(),
  /** How many earlier changes were coalesced away (superseded). */
  earlier_count: z.number(),
  /** Epoch ms of the oldest still-undelivered change. */
  first_undelivered_at: z.number(),
});

export type OutboxItem = z.infer<typeof outboxItemSchema>;

/** An item sitting longer than this is delivered as a count, never as text. */
export const OUTBOX_STALE_MS = 24 * 60 * 60_000;

/** The default outbox directory: `~/.forge/jobs/outbox`. */
export function defaultOutboxDir(home: string = os.homedir()): string {
  return path.join(home, '.forge', 'jobs', 'outbox');
}

function itemPath(dir: string, jobId: string): string {
  // The job id is a slug (jobSchema enforces [A-Za-z0-9._-]+), so it is safe as
  // a file name. Defend anyway: a crafted id must not escape the directory.
  // Strip path separators first, then collapse runs of dots so `..` cannot
  // survive into the file name.
  const safe = jobId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.{2,}/g, '_');
  return path.join(dir, `${safe}.json`);
}

/** Read one job's pending item, or undefined when there is none. A file that is
 *  there but unreadable throws, like a read that failed for a real reason: the
 *  caller decides whether an unreadable item still means "nothing pending". */
export async function readOutboxItem(dir: string, jobId: string): Promise<OutboxItem | undefined> {
  const file = itemPath(dir, jobId);
  let raw: string;
  try {
    raw = await fs.promises.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const json = parseJson(raw);
  if (!json.ok)
    throw new Error(`outbox item ${file} is not valid JSON: ${describeError(json.error)}`);
  const checked = outboxItemSchema.safeParse(json.value);
  if (!checked.success)
    throw new Error(`outbox item ${file} is not a pending item: ${checked.error.message}`);
  return checked.data;
}

/**
 * Write (or coalesce) a job's pending item.
 *
 * When an item is already pending, the new change supersedes it: the text is
 * replaced with the newest, `earlier_count` is bumped, and `first_undelivered_at`
 * is preserved (the item's age is measured from the oldest undelivered change).
 * When nothing is pending, a fresh item starts the count at zero.
 */
export async function writeOutboxItem(
  dir: string,
  jobId: string,
  name: string,
  text: string,
  now: number,
): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true });
  const existing = await readOutboxItem(dir, jobId).catch((error: unknown) => {
    // ENOENT means the item was already delivered or removed — the normal case.
    // Anything else means this write may reset a coalescing count, so it is said.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(
        `[JobOutbox] pending item for ${jobId} under ${dir} could not be read: ${describeError(error)}; starting a fresh count`,
      );
    }
    return undefined;
  });
  const item: OutboxItem = {
    job_id: jobId,
    name,
    text,
    changed_at: now,
    earlier_count: existing ? existing.earlier_count + 1 : 0,
    first_undelivered_at: existing ? existing.first_undelivered_at : now,
  };
  writeFileAtomicSync(itemPath(dir, jobId), JSON.stringify(item, null, 2));
}

/**
 * A claim: this module's own hand-off file, and one no reader mistakes for an
 * item. `readOutboxItems` only takes names ending in `.json`, and a claim ends
 * in its token, so it is invisible to a drain by construction; the explicit
 * pattern below keeps that deliberate rather than a side effect of the suffix.
 */
function claimPathFor(dir: string, jobId: string, token: string): string {
  return `${itemPath(dir, jobId)}.claim-${token}`;
}
const CLAIM_PATTERN = /\.json\.claim-[0-9a-f-]{36}$/u;

/** How long a claim can outlive the delivery that made it. */
export const CLAIM_STALE_MS = 30 * 60_000;

async function unlinkQuiet(file: string): Promise<void> {
  await fs.promises.unlink(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
  });
}

/** Hand a claimed file back to the pending set. `link` never replaces, so a
 *  change newer still, written after the claim, wins instead of being clobbered. */
async function restoreClaim(claim: string, file: string): Promise<void> {
  try {
    await fs.promises.link(claim, file);
    await fs.promises.unlink(claim);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    await unlinkQuiet(claim);
  }
}

/** Claim a delivery by atomic rename, then delete only if `changed_at` still matches.
 * This preserves newer coalesced changes; omit `expectedChangedAt` only when discarding an item.
 */
export async function deleteOutboxItem(
  dir: string,
  jobId: string,
  expectedChangedAt?: number,
): Promise<void> {
  const file = itemPath(dir, jobId);
  if (expectedChangedAt === undefined) {
    await unlinkQuiet(file);
    return;
  }
  const claim = claimPathFor(dir, jobId, randomUUID());
  try {
    await fs.promises.rename(file, claim);
  } catch (err) {
    // Nothing pending, or another pass already claimed it: this delivery has
    // nothing left to settle either way.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  // `rename` carries the source's mtime, and a pending item can be far older
  // than the delivery that picks it up - no window open for an hour, a slow
  // transport. Stamp the claim now, or a reclaim pass reads the item's age,
  // judges this in-flight claim stale, hands it back to the pending set, and
  // the same change reaches its chat twice.
  try {
    await fs.promises.utimes(claim, new Date(), new Date());
  } catch (err) {
    // Already gone: a reclaim pass handed it back, so this delivery has
    // nothing left to settle either way.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return;
  }
  let claimed: OutboxItem | undefined;
  try {
    const raw = await fs.promises.readFile(claim, 'utf8');
    const json = parseJson(raw);
    if (json.ok) {
      const checked = outboxItemSchema.safeParse(json.value);
      if (checked.success) claimed = checked.data;
    }
  } catch {
    // Gone between the stamp above and here: a reclaim pass handed it back.
  }
  if (claimed && claimed.changed_at === expectedChangedAt) {
    await unlinkQuiet(claim);
    return;
  }
  // Newer than what was delivered, or bytes no writer owns any more: give them
  // back rather than drop them. An unreadable file is one the next drain skips
  // exactly as this one did, so restoring it costs nothing and keeps its bytes.
  await restoreClaim(claim, file);
}

/** Reclaim unsettled claims before draining: restore only when no newer pending item exists.
 * Delivery is at-least-once, so a crash after send may repeat text rather than lose a change.
 */
export async function reclaimOutboxClaims(
  dir: string,
  now: number = Date.now(),
  olderThanMs: number = CLAIM_STALE_MS,
): Promise<number> {
  let entries: string[];
  try {
    entries = await fs.promises.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
  let touched = 0;
  for (const name of entries) {
    if (!CLAIM_PATTERN.test(name)) continue;
    const claim = path.join(dir, name);
    const written = await fs.promises.stat(claim).then(
      (stat) => stat.mtimeMs,
      () => 0,
    );
    if (now - written < olderThanMs) continue;
    await restoreClaim(claim, path.join(dir, name.replace(/\.claim-[0-9a-f-]{36}$/u, '')));
    touched += 1;
  }
  return touched;
}

/** Every pending item, oldest first. An unreadable file is skipped, not fatal. */
export async function readOutboxItems(dir: string): Promise<OutboxItem[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const items: OutboxItem[] = [];
  for (const entry of entries) {
    // A claim is a delivery's hand-off file, not a pending item: it is read by
    // the delivery that made it, never by a drain. Named this way on purpose, so
    // the suffix test cannot be satisfied by a job id that happens to contain it.
    if (!entry.isFile() || !entry.name.endsWith('.json') || CLAIM_PATTERN.test(entry.name))
      continue;
    const file = path.join(dir, entry.name);
    const raw = await fs.promises.readFile(file, 'utf8').catch((error: unknown) => {
      // Gone between readdir and read: a delivery or a reclaim pass took it.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`[JobOutbox] could not read ${file}: ${describeError(error)}`);
      }
      return null;
    });
    if (!raw) continue;
    const json = parseJson(raw);
    if (!json.ok) {
      // The pending notification is skipped, not deferred: this drain is the
      // only thing that reads the file, so the item's delivery is lost.
      log.warn(`[JobOutbox] unreadable outbox item ${entry.name}: ${describeError(json.error)}`);
      continue;
    }
    const checked = outboxItemSchema.safeParse(json.value);
    if (!checked.success) {
      log.warn(
        `[JobOutbox] unreadable outbox item ${entry.name}: ${checked.error.message}; delivery lost`,
      );
      continue;
    }
    items.push(checked.data);
  }
  return items.sort((a, b) => a.first_undelivered_at - b.first_undelivered_at);
}

/**
 * Render the text to send for a pending item.
 *
 * Fresh items (under 24 h) send the newest message, with a line naming how many
 * earlier changes were coalesced. A stale item (over 24 h) sends only a count —
 * the messages it coalesced are no longer individually meaningful, and a flood
 * is exactly what the outbox exists to prevent.
 */
export function renderOutboxMessage(item: OutboxItem, now: number): string {
  const total = item.earlier_count + 1;
  if (now - item.first_undelivered_at > OUTBOX_STALE_MS) {
    return `Job "${item.name}": ${total} change${total === 1 ? '' : 's'} while you were away — open the job to catch up.`;
  }
  if (item.earlier_count > 0) {
    return `${item.text}\n(+${item.earlier_count} earlier change${item.earlier_count === 1 ? '' : 's'} coalesced)`;
  }
  return item.text;
}
