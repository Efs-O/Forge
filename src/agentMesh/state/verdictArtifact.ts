import * as fs from 'fs';
import * as path from 'path';
import type { BusPaths } from '../bus/agentBus';
import { TERMINAL_STATES } from './deliveryState';
import {
  appendEvent,
  exchangeLogPaths,
  readEvents,
  EXCHANGES_LOG_NAME,
  type ExchangeEvent,
  type ExchangeLogDeps,
} from './exchangeLog';
import { writeFileAtomicSync } from '../../util/atomicWrite';
import { getLogger } from '../../util/logger';
import { describeError } from '../../util/describeError';
import { errorCode } from '../../util/errorCode';

const log = getLogger();

const EXCHANGE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const VERDICT_DIR = 'verdicts';
const UNRECORDED_ARTIFACT_TYPES: ReadonlySet<string> = new Set(['relay', 'direct']);

export function verdictArtifactPath(root: string, exchangeId: string): string {
  if (!EXCHANGE_ID.test(exchangeId)) throw new Error('invalid exchange id');
  return path.join(root, VERDICT_DIR, `${exchangeId}.md`);
}

export function verdictEventId(exchangeId: string): string {
  if (!EXCHANGE_ID.test(exchangeId)) throw new Error('invalid exchange id');
  return `verdict-${exchangeId}`;
}

/**
 * The writer has already written its complete file. Moving it into the
 * artifact directory is atomic on the same filesystem. Callers append the
 * `verdict-<id>` exchange event straight after, with no other await between.
 * Normally that event proves the answer was recorded; if both writes of the
 * row fail on a `relay` or `direct` exchange with no terminal row, the
 * retained file itself counts as recorded (`hasRecordedOrRetainedVerdict`).
 * Nothing rescans this folder on restart.
 */
export function retainVerdict(
  root: string,
  source: string,
  exchangeId: string,
  replace = false,
): string {
  const target = verdictArtifactPath(root, exchangeId);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (fs.existsSync(target)) {
    if (replace) {
      writeFileAtomicSync(target, fs.readFileSync(source));
      fs.unlinkSync(source);
      return target;
    }
    // A previous poll moved the full copy already. The duplicate source is
    // expendable; the retained artifact remains readable until acknowledgment.
    fs.unlinkSync(source);
    return target;
  }
  fs.renameSync(source, target);
  return target;
}

export class VerdictRowRestoreError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'VerdictRowRestoreError';
  }
}

/** Return the exchange's first row when its answer currently counts only by its
 *  retained file (type `relay` or `direct`, no `verdict-<id>` row, no terminal
 *  row, and the file is still on disk). */
function isFileOnlyVerdict(
  root: string,
  exchangeId: string,
  events: readonly ExchangeEvent[],
): ExchangeEvent | undefined {
  if (events.some((event) => event.eventId === verdictEventId(exchangeId))) {
    return undefined;
  }
  const first = events[0];
  if (!first || !UNRECORDED_ARTIFACT_TYPES.has(first.type)) {
    return undefined;
  }
  if (events.some((event) => TERMINAL_STATES.has(event.state))) {
    return undefined;
  }
  return fs.existsSync(verdictArtifactPath(root, exchangeId)) ? first : undefined;
}

/**
 * Whether an exchange's answer is recorded: either its `verdict-<id>` row
 * exists, or (when both writes of that row failed after retaining the file)
 * its first row has type `relay` or `direct`, no terminal row exists, and the
 * artifact file itself is still on disk.
 */
export function hasRecordedOrRetainedVerdict(
  root: string,
  exchangeId: string,
  events: readonly ExchangeEvent[],
): boolean {
  if (events.some((event) => event.eventId === verdictEventId(exchangeId))) {
    return true;
  }
  return isFileOnlyVerdict(root, exchangeId, events) !== undefined;
}

/**
 * Restore the missing `verdict-<id>` completed row for an exchange whose
 * answer currently counts only by its file on disk. Identity fields come from
 * the exchange's first row and `detail` contains `RETAINED_DETAIL`. Does
 * nothing when a verdict row or terminal row already exists, or when the file
 * is gone. Safe when two windows run it at once because `appendEvent`
 * deduplicates by `eventId` under the interprocess lock.
 */
export async function ensureRetainedVerdictRow(
  root: string,
  exchangeId: string,
  events: readonly ExchangeEvent[],
  deps: ExchangeLogDeps = {},
  now: number = Date.now(),
): Promise<boolean> {
  const first = isFileOnlyVerdict(root, exchangeId, events);
  if (!first) return false;
  return appendEvent(
    exchangeLogPaths(root),
    {
      exchangeId,
      workspace: first.workspace,
      ...(first.conversation !== undefined ? { conversation: first.conversation } : {}),
      ...(first.originConversation !== undefined
        ? { originConversation: first.originConversation }
        : {}),
      from: first.from,
      ...(first.senderSessionId !== undefined ? { senderSessionId: first.senderSessionId } : {}),
      ...(first.to !== undefined ? { to: first.to } : {}),
      eventId: verdictEventId(exchangeId),
      ts: now,
      type: 'verdict',
      state: 'completed',
      detail: `answer ${RETAINED_DETAIL} (restored from retained verdict file)`,
    },
    deps,
  );
}

function authorizeRecipient(
  paths: BusPaths,
  exchangeId: string,
  from: string,
  senderSessionId?: string,
): ExchangeEvent[] {
  verdictArtifactPath(paths.root, exchangeId);
  const events = readEvents(path.join(paths.root, 'exchanges.jsonl')).filter(
    (event) => event.exchangeId === exchangeId,
  );
  const first = events[0];
  if (!first || first.from.toLowerCase() !== from.toLowerCase()) {
    throw new Error('no verdict for this sender and exchange');
  }
  // The reader's identity has to be exactly the one the exchange recorded —
  // the same, or neither. Two gaps used to sit in this check: a caller that
  // named `from=claude` and left its own id out passed for any Claude session's
  // exchange, and a caller that brought an id passed for an exchange that
  // recorded none. `forge.sh read-verdict`/`ack-verdict` send the
  // kind-specific identity for every agent name (`set_sender_identity`), so an
  // honest agent always presents the pair that matches: the relay records
  // `senderSessionId` in its `created` row, and an inbound reply records it in
  // its `accepted` row. An exchange with no recorded session stays readable by
  // a caller that presents none, as before.
  if (first.senderSessionId !== senderSessionId)
    throw new Error('no verdict for this session and exchange');
  if (!hasRecordedOrRetainedVerdict(paths.root, exchangeId, events)) {
    throw new Error('the verdict is not yet recorded for this exchange');
  }
  return events;
}

/** Read never consumes the only full copy. */
/**
 * Move an answer's text into this exchange's verdict artifact, through the
 * outbox tmp file the bus layout names. `replaceExisting` overwrites an
 * artifact that is already there; without it a previous retain wins.
 *
 * The single-exchange lifecycle and the cohort batch both keep an undelivered
 * answer this way, so the tmp name and the atomic move have one home.
 */
export function writeReplyArtifact(
  root: string,
  exchangeId: string,
  answer: string,
  replaceExisting = false,
): string {
  const source = path.join(root, 'outbox', `${exchangeId}-reply.md.tmp`);
  fs.mkdirSync(path.dirname(source), { recursive: true });
  writeFileAtomicSync(source, `${answer}\n`);
  return retainVerdict(root, source, exchangeId, replaceExisting);
}

export function readVerdictArtifact(
  paths: BusPaths,
  exchangeId: string,
  from: string,
  senderSessionId?: string,
): string {
  authorizeRecipient(paths, exchangeId, from, senderSessionId);
  return fs.readFileSync(verdictArtifactPath(paths.root, exchangeId), 'utf8');
}

/** Acknowledgment is separate so a lost read response is safely retryable. */
export async function acknowledgeVerdict(
  paths: BusPaths,
  exchangeId: string,
  from: string,
  senderSessionId?: string,
  deps: ExchangeLogDeps = {},
): Promise<void> {
  const events = authorizeRecipient(paths, exchangeId, from, senderSessionId);
  try {
    await ensureRetainedVerdictRow(paths.root, exchangeId, events, deps);
  } catch (error) {
    throw new VerdictRowRestoreError(
      `could not restore verdict row for ${exchangeId}: ${describeError(error)}`,
      error,
    );
  }
  fs.unlinkSync(verdictArtifactPath(paths.root, exchangeId));
}

function groupEventsByExchange(events: readonly ExchangeEvent[]): Map<string, ExchangeEvent[]> {
  const byExchange = new Map<string, ExchangeEvent[]>();
  for (const event of events) {
    const existing = byExchange.get(event.exchangeId);
    if (existing) existing.push(event);
    else byExchange.set(event.exchangeId, [event]);
  }
  return byExchange;
}

/** Restore missing `verdict-<id>` rows for any file-only answer (regardless of
 *  age, so `waitingVerdictsForSession` announces it with no second rule), then
 *  delete retained answers older than 24 h. If restoring a row fails, keep that
 *  file, log a warning, and continue to the next file. Reads the log once per
 *  sweep. Returns how many files went. */
export async function pruneStaleVerdicts(
  root: string,
  now: number = Date.now(),
  deps: ExchangeLogDeps = {},
): Promise<number> {
  const dir = path.join(root, VERDICT_DIR);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    // No folder yet: nothing to prune.
    if (errorCode(error) !== 'ENOENT') {
      log.warn(`[verdicts] could not list ${dir}: ${describeError(error)}`);
    }
    return 0;
  }
  const eventsByExchange = groupEventsByExchange(readEvents(path.join(root, EXCHANGES_LOG_NAME)));
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    const exchangeId = name.slice(0, -3);
    const full = path.join(dir, name);
    let mtimeMs: number;
    try {
      mtimeMs = fs.statSync(full).mtimeMs;
    } catch (error) {
      // Vanished between readdir and stat: another window cleaned it first.
      if (errorCode(error) !== 'ENOENT') {
        log.warn(`[verdicts] prune skipped ${full}: ${describeError(error)}`);
      }
      continue;
    }
    const events = EXCHANGE_ID.test(exchangeId) ? eventsByExchange.get(exchangeId) : undefined;
    if (events !== undefined) {
      try {
        await ensureRetainedVerdictRow(root, exchangeId, events, deps, now);
      } catch (error) {
        log.warn(
          `[verdicts] could not restore verdict row for ${exchangeId}; keeping ${full}: ${describeError(error)}`,
        );
        continue;
      }
    }
    if (now - mtimeMs <= WAITING_VERDICT_MAX_AGE_MS) continue;
    try {
      fs.unlinkSync(full);
      removed += 1;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        log.warn(`[verdicts] prune skipped ${full}: ${describeError(error)}`);
      }
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Which retained answers are still WAITING, and for whom
// ---------------------------------------------------------------------------

/** How long an answer keeps being announced. The same 24 hours the exchange log
 *  itself gives an exchange (`DEFAULT_TTL_MS` there): past that the exchange
 *  ages out of the board, and a notice nobody has read for a day is noise. */
export const WAITING_VERDICT_MAX_AGE_MS = 24 * 60 * 60_000;

/** Every retained answer's `verdict` detail carries this substring — the
 *  not-live path, the failed-turn path, the cancelled-turn path, and the
 *  recovery route's `recovery reply retained for read-verdict`. A delivered
 *  answer says `delivered to the live sender session` instead, so the same
 *  substring decides retained-vs-delivered without a second table. */
export const RETAINED_DETAIL = 'retained for read-verdict';

/** One answer a session has not seen live. Derived on every call: this is a
 *  report, not a thing stored. */
export interface WaitingVerdict {
  exchangeId: string;
  /** The session the exchange's `accepted` row recorded. The only party this
   *  answer may be announced to. */
  senderSessionId: string;
  /** The sender alias the exchange recorded (`claude`, `codex`, `copilot`):
   *  the `<name>` a `read-verdict` needs, and the kind a live delivery takes. */
  from: string;
  conversationId?: string;
  /** The chat title Forge has for it; the conversation id when the caller's
   *  resolver did not know the title; the exchange id when the exchange named no
   *  chat at all. */
  chatLabel: string;
  /** The `verdict` event's timestamp — the age the notice window counts from. */
  verdictTs: number;
}

/** Facts one exchange's events establish, gathered in one pass. */
interface ExchangeFacts {
  from?: string;
  conversation?: string;
  /** Every session an `accepted` row named. Normally one; a re-accept writes a
   *  second row, and either is the sender. */
  acceptedSessions: Set<string>;
  /** The newest `verdict` event by log order — the last word Forge recorded on
   *  whether this answer reached its session. */
  latestVerdict?: ExchangeEvent;
  latestVerdictSeq: number;
}

function collectExchangeFacts(root: string): Map<string, ExchangeFacts> {
  const facts = new Map<string, ExchangeFacts>();
  for (const event of readEvents(path.join(root, EXCHANGES_LOG_NAME))) {
    const known = facts.get(event.exchangeId) ?? {
      acceptedSessions: new Set<string>(),
      latestVerdictSeq: -1,
    };
    if (known.from === undefined) known.from = event.from;
    if (known.conversation === undefined && event.conversation !== undefined)
      known.conversation = event.conversation;
    if (event.state === 'accepted' && event.senderSessionId !== undefined)
      known.acceptedSessions.add(event.senderSessionId);
    if (
      event.type === 'verdict' &&
      (known.latestVerdict === undefined || event.seq > known.latestVerdictSeq)
    ) {
      known.latestVerdict = event;
      known.latestVerdictSeq = event.seq;
    }
    facts.set(event.exchangeId, known);
  }
  return facts;
}

/** List retained, undelivered verdicts under 24 hours old, joined with their exchange records.
 * Filter by sender session when provided; omit exchanges with no accepted session attribution.
 */
export function waitingVerdictsForSession(
  root: string,
  senderSessionId?: string,
  now: number = Date.now(),
  chatTitleFor?: (conversationId: string) => string | undefined,
): WaitingVerdict[] {
  const facts = collectExchangeFacts(root);
  const waiting: WaitingVerdict[] = [];
  for (const [exchangeId, known] of facts) {
    if (senderSessionId === undefined) {
      if (known.acceptedSessions.size === 0) continue;
    } else if (!known.acceptedSessions.has(senderSessionId)) {
      continue;
    }
    const verdict = known.latestVerdict;
    if (verdict === undefined) continue;
    // The last word only: a recovery route that delivered an answer an earlier
    // event had retained must stop it being announced, and the artifact lives
    // through that delivery, so the artifact check alone would not catch it.
    if (!verdict.detail?.includes(RETAINED_DETAIL)) continue;
    if (now - verdict.ts >= WAITING_VERDICT_MAX_AGE_MS) continue;
    // Acking deletes the artifact, so a missing file is an answered one. The id
    // is checked before it names a file: a log line is somebody else's input.
    if (!EXCHANGE_ID.test(exchangeId)) continue;
    if (!fs.existsSync(verdictArtifactPath(root, exchangeId))) continue;
    const conversationId = known.conversation;
    waiting.push({
      exchangeId,
      senderSessionId: senderSessionId ?? [...known.acceptedSessions][0],
      from: known.from ?? '',
      ...(conversationId === undefined ? {} : { conversationId }),
      chatLabel:
        (conversationId === undefined ? undefined : chatTitleFor?.(conversationId)) ??
        conversationId ??
        exchangeId,
      verdictTs: verdict.ts,
    });
  }
  return waiting.sort(
    (a, b) => a.verdictTs - b.verdictTs || a.exchangeId.localeCompare(b.exchangeId),
  );
}

/**
 * The sentence a waiting answer is announced with. Startup delivers these words
 * live; `forge.sh` prints the same sentence with its own `forge.sh: ` prefix and
 * the name the caller typed, so the two paths cannot drift apart.
 */
export function waitingVerdictNoticeSentence(
  verdict: Pick<WaitingVerdict, 'chatLabel' | 'exchangeId' | 'from'>,
): string {
  return (
    `An answer is waiting for you from chat "${verdict.chatLabel}" (exchange ${verdict.exchangeId}), ` +
    `not seen live. Read it with: forge.sh read-verdict ${verdict.from} ${verdict.exchangeId}`
  );
}
