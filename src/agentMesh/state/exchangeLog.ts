import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { getHostIdentity, type HostId, type HostLivenessDeps } from './hostIdentity';
import { acquireLock, releaseLock } from './lock';
import { writeFileAtomicSync } from '../../util/atomicWrite';
import { arrayMax } from '../../util/arrayMax';
import { canTransition, deriveLatestState, isTerminal, type ExchangeState } from './deliveryState';
import { readTolerantNdjson } from '../../util/ndjsonTolerantRead';
import { parseJson } from '../../util/jsonInput';

/** Durable append-only exchange event log; derive current state by reading it.
 * Compact only whole terminal exchanges. Serialize writes in-process and across processes.
 * A lock is stale only when its holder is proven dead; age alone is insufficient.
 */

export interface ExchangeEvent {
  /** Monotonic within the log; assigned at append. */
  seq: number;
  /** UUID. A duplicate event id is skipped on read (recovery replays safely). */
  eventId: string;
  ts: number;
  exchangeId: string;
  /** Workspace root the event belongs to (scope; the sidebar renders only its own). */
  workspace: string;
  /** Conversation id, when one is bound. Absent → sidebar-only, never Telegram (M9). */
  conversation?: string;
  /** Forge chat that sent a relayed request, used only for the verdict wake. */
  originConversation?: string;
  /** Sender alias. */
  from: string;
  /** Kind-specific session id for session-bound inbound replies. */
  senderSessionId?: string;
  /** Recipient alias, when present. */
  to?: string;
  /** What kind of event: 'message' | 'state' | 'relay' | 'notice'. */
  type: string;
  state: ExchangeState;
  detail?: string;
}

export interface ExchangeLogPaths {
  log: string;
  lock: string;
}

export interface ExchangeLogDeps extends HostLivenessDeps {
  now?: () => number;
  /** Injectable for tests: the interprocess lock holder probe. */
  isHostAlive?: (recorded: HostId) => boolean;
  /** How long to wait for a contended lock before giving up. Default 5 s. */
  lockTimeoutMs?: number;
}

/** Last-N terminal exchanges kept by compaction (the plan's N=200). */
const DEFAULT_MAX_EXCHANGES = 200;
/** 24 h backstop; only fires when fewer than N exchanges exist. */
const DEFAULT_TTL_MS = 24 * 60 * 60_000;
/**
 * M8: a non-terminal exchange that has no new event within this window gets a
 * terminal `timeout` event (e.g. a user-opened session that stays `accepted`
 * with no verdict). After that it is eligible for compaction like any other.
 */
const NON_TERMINAL_DEADLINE_MS = 24 * 60 * 60_000;

/** A durable artifact in the bus folder; the CI row lists it. */
export const EXCHANGES_LOG_NAME = 'exchanges.jsonl';
export const EXCHANGES_LOCK_NAME = 'exchanges.lock';

/** The two files the exchange log lives in, under any bus root. Every caller
 *  builds the pair from these names, so the log and its lock cannot drift onto
 *  different roots. */
export function exchangeLogPaths(root: string): ExchangeLogPaths {
  return { log: path.join(root, EXCHANGES_LOG_NAME), lock: path.join(root, EXCHANGES_LOCK_NAME) };
}

/**
 * The next sequence number for the log: one past the highest `seq` present, or
 * 1 for an empty list — the same value the old spread-based Math.max sites
 * produced, without the spread's call-stack limit (this Node throws between
 * 100k and 125k elements; L1 hardening). Exported so the regression test can
 * feed it 130k events without writing a 130k-line log file.
 */
export function nextSeqOf(events: readonly { seq: number }[]): number {
  let max = Number.NEGATIVE_INFINITY;
  for (const event of events) {
    if (event.seq > max) max = event.seq;
  }
  return events.length > 0 ? max + 1 : 1;
}

// ---------------------------------------------------------------------------
// Lock (M1)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// In-process queue (M1): one window never holds the lock twice at once.
// ---------------------------------------------------------------------------

// serialising chain: one host never holds the log lock twice at once, so writers queue.
let inProcessQueue: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = inProcessQueue.then(task, task);
  inProcessQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// ---------------------------------------------------------------------------
// Read (tolerant; never holds a handle)
// ---------------------------------------------------------------------------

/** Require fields dereferenced by readers (`eventId`, `exchangeId`, `seq`, `ts`, `state`, `workspace`, `from`, `type`) and tolerate optional or unknown fields across builds. Keep `state` as a string so older readers preserve newer states. */
const ExchangeEventSchema = z
  .object({
    seq: z.number(),
    eventId: z.string(),
    ts: z.number(),
    exchangeId: z.string(),
    workspace: z.string(),
    from: z.string(),
    type: z.string(),
    state: z.custom<ExchangeState>((v) => typeof v === 'string'),
  })
  .passthrough();

/** One log line, or undefined when it is torn or has no shape a reader can use. */
function parseEventLine(line: string): ExchangeEvent | undefined {
  const json = parseJson(line);
  if (!json.ok) return undefined; // torn or malformed: dropped on read (tolerant parse)
  const parsed = ExchangeEventSchema.safeParse(json.value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Read all events, dropping malformed lines (a torn last line on crash) and
 * duplicate event ids. Opens, reads and closes — it never keeps a handle, so a
 * compaction rename can never hit a held file (M1).
 */
export function readEvents(logPath: string): ExchangeEvent[] {
  return readTolerantNdjson(logPath, parseEventLine, (event) => event.eventId);
}

/** Group events by exchange, preserving log order. */
function groupByExchange(events: readonly ExchangeEvent[]): Map<string, ExchangeEvent[]> {
  const map = new Map<string, ExchangeEvent[]>();
  for (const e of events) {
    const arr = map.get(e.exchangeId);
    if (arr) arr.push(e);
    else map.set(e.exchangeId, [e]);
  }
  return map;
}

/** Latest state per exchange, derived (never stored). */
export function latestStates(events: readonly ExchangeEvent[]): Map<string, ExchangeState> {
  const map = new Map<string, ExchangeState>();
  for (const [exchangeId, evs] of groupByExchange(events)) {
    const s = deriveLatestState(evs);
    if (s !== undefined) map.set(exchangeId, s);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Append
// ---------------------------------------------------------------------------

function isAllowedAfterTerminal(
  current: ExchangeState,
  event: Omit<ExchangeEvent, 'seq'>,
): boolean {
  const isWakeAfterVerdict =
    event.type === 'wake' &&
    event.eventId === `wake-${event.exchangeId}` &&
    event.state === current;
  const isRecoveryVerdict =
    current === 'completed' &&
    event.type === 'verdict' &&
    event.eventId === `recovery-verdict-${event.exchangeId}` &&
    event.state === 'completed';
  // A `background-job` reply route answers once per job wake, each with
  // its own `background-verdict-<exchange>-<ts>` row, after the settled
  // bus turn already completed the exchange. Those rows are the record of
  // which of those later replies reached its session, so the terminal gate
  // must not swallow them.
  const isBackgroundVerdict =
    current === 'completed' &&
    event.type === 'verdict' &&
    event.state === 'completed' &&
    event.eventId.startsWith(`background-verdict-${event.exchangeId}-`);
  // A sender woken with a retained answer (`senderWake.ts`) supersedes the
  // retained row, and a wake turn that then dies puts it back.
  const isSenderWakeVerdict =
    current === 'completed' &&
    event.type === 'verdict' &&
    event.state === 'completed' &&
    (event.eventId.startsWith(`wake-verdict-${event.exchangeId}-`) ||
      event.eventId.startsWith(`wake-failed-${event.exchangeId}-`));
  return isWakeAfterVerdict || isRecoveryVerdict || isBackgroundVerdict || isSenderWakeVerdict;
}

function canAppendToExchange(
  prior: readonly ExchangeEvent[],
  event: Omit<ExchangeEvent, 'seq'>,
): boolean {
  if (prior.length === 0) return true;
  const current = deriveLatestState(prior);
  if (current === undefined) throw new Error(`Missing derived state for ${event.exchangeId}`);
  if (isTerminal(current) && !isAllowedAfterTerminal(current, event)) return false; // terminal except its wake row and the route verdicts it answers
  // A `verdict` event completes an exchange whose answer is supplied by
  // an agent session, whether its progress reached started or stayed at
  // accepted/observed until the agent writes its verdict
  // (F-03). That is an exchange-correlated completion, not a transport
  // exit, so it is the one case allowed to jump to `completed` from a
  // non-started state. Everything else must follow the strict table.
  const isVerdictCompletion =
    event.type === 'verdict' &&
    event.state === 'completed' &&
    (current === 'accepted' || current === 'observed' || current === 'started');
  if (event.state !== current && !isVerdictCompletion && !canTransition(current, event.state)) {
    throw new Error(`illegal exchange transition ${current} -> ${event.state}`);
  }
  return true;
}

/** Append under both write locks and assign `seq` from log length inside the lock.
 * Validate against derived state and reject illegal transitions; new exchanges start at `created`.
 */
export function appendEvent(
  paths: ExchangeLogPaths,
  event: Omit<ExchangeEvent, 'seq'>,
  deps: ExchangeLogDeps = {},
): Promise<boolean> {
  return enqueue(async () => {
    const holder = getHostIdentity(deps);
    const deadline = Date.now() + (deps.lockTimeoutMs ?? 5_000);
    acquireLock(paths.lock, holder, deps, deadline);
    try {
      const existing = readEvents(paths.log);
      // A recovered verdict and a second window may submit the same event.
      // Deduplicate under the interprocess lock, before checking terminality.
      if (existing.some((e) => e.eventId === event.eventId)) return false;
      // F-03: a terminal state is FINAL. A new event for an exchange that has
      // already reached a terminal state (a `completed` that arrives after the
      // non-terminal deadline wrote `timeout`, a duplicate completion) is an
      // ORPHAN — it is not recorded, so the board can never report a success
      // for an exchange that already timed out. A brand-new exchange (no prior
      // events) and any event while the exchange is still non-terminal are
      // recorded: the latter includes the relay's two `accepted` hops and a
      // non-advancing re-accept, which are distinct events, not transitions.
      // The read side enforces the same rule: `deriveLatestState` stops at the
      // first terminal state, so even a stray late event cannot flip a terminal
      // exchange back to a live one.
      const prior = existing.filter((e) => e.exchangeId === event.exchangeId);
      if (!canAppendToExchange(prior, event)) return false;
      const seq = nextSeqOf(existing);
      const full: ExchangeEvent = { ...event, seq };
      fs.mkdirSync(path.dirname(paths.log), { recursive: true });
      await fs.promises.appendFile(paths.log, `${JSON.stringify(full)}\n`, 'utf8');
      return true;
    } finally {
      releaseLock(paths.lock, holder);
    }
  });
}

// ---------------------------------------------------------------------------
// Compaction (M8)
// ---------------------------------------------------------------------------

export interface CompactionOptions {
  now?: number;
  maxExchanges?: number;
  ttlMs?: number;
  nonTerminalDeadlineMs?: number;
}

export interface CompactionResult {
  /** Exchanges removed (whole, terminal). */
  removedExchanges: number;
  /** Events removed. */
  removedEvents: number;
  /** Non-terminal exchanges that hit their deadline and got a `timeout` event. */
  timedOut: string[];
}

function timeoutExpiredExchanges(
  events: readonly ExchangeEvent[],
  groups: Map<string, ExchangeEvent[]>,
  states: Map<string, ExchangeState>,
  now: number,
  deadlineMs: number,
): { timedOut: string[]; extra: ExchangeEvent[] } {
  const timedOut: string[] = [];
  const extra: ExchangeEvent[] = [];
  let nextSeq = nextSeqOf(events);
  for (const [exchangeId, evs] of groups) {
    const state = states.get(exchangeId);
    if (state === undefined || isTerminal(state)) continue;
    const lastTs = arrayMax(evs.map((e) => e.ts));
    if (now - lastTs <= deadlineMs) continue;
    const last = evs[evs.length - 1];
    timedOut.push(exchangeId);
    extra.push({
      seq: nextSeq++,
      eventId: `timeout-${exchangeId}`, // deterministic → idempotent on replay
      ts: now,
      exchangeId,
      workspace: last.workspace,
      ...(last.conversation ? { conversation: last.conversation } : {}),
      from: last.from,
      ...(last.to ? { to: last.to } : {}),
      type: 'state',
      state: 'timeout',
      detail: 'non-terminal deadline reached; no further event',
    });
  }
  return { timedOut, extra };
}

/**
 * Compact the log to the last N terminal exchanges (plus the 24 h TTL backstop),
 * keeping every non-terminal exchange (M8). A non-terminal exchange whose latest
 * event is older than the deadline first gets a terminal `timeout` event, then
 * becomes eligible. Runs under the interprocess lock; rewrites to a tmp file and
 * renames it over the log. A failed rename leaves the old log in place.
 */
export function compact(
  paths: ExchangeLogPaths,
  options: CompactionOptions = {},
  deps: ExchangeLogDeps = {},
): Promise<CompactionResult> {
  return enqueue(async () => {
    const now = options.now ?? Date.now();
    const maxExchanges = options.maxExchanges ?? DEFAULT_MAX_EXCHANGES;
    const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    const deadlineMs = options.nonTerminalDeadlineMs ?? NON_TERMINAL_DEADLINE_MS;
    const holder = getHostIdentity(deps);
    const deadline = Date.now() + (deps.lockTimeoutMs ?? 5_000);
    acquireLock(paths.lock, holder, deps, deadline);
    try {
      const events = readEvents(paths.log);
      const groups = groupByExchange(events);
      const states = latestStates(events);

      // M8: give past-deadline non-terminal exchanges a terminal timeout event.
      const { timedOut, extra } = timeoutExpiredExchanges(events, groups, states, now, deadlineMs);

      const allEvents = [...events, ...extra];
      const allGroups = groupByExchange(allEvents);
      const allStates = latestStates(allEvents);

      // Partition: non-terminal always kept; terminal subject to last-N + TTL.
      const terminal: { id: string; lastTs: number }[] = [];
      for (const [id, s] of allStates) {
        if (isTerminal(s)) {
          const evs = allGroups.get(id);
          if (!evs) continue;
          terminal.push({ id, lastTs: arrayMax(evs.map((e) => e.ts)) });
        }
      }
      terminal.sort((a, b) => b.lastTs - a.lastTs);
      const keep = new Set<string>();
      // M8: when there are at least N terminal exchanges, last-N wins even if
      // those exchanges are recent. The TTL is only a backstop for a smaller
      // log, so a busy window cannot retain an unbounded recent tail.
      const hasLastN = terminal.length >= maxExchanges;
      terminal.forEach((t, i) => {
        const tooOld = now - t.lastTs > ttlMs;
        if (hasLastN ? i < maxExchanges : !tooOld) keep.add(t.id);
      });

      // A terminal exchange is dropped only if it is in neither keep nor
      // non-terminal. Non-terminal exchanges are always kept.
      const keepAll = new Set(keep);
      for (const [id, s] of allStates) if (!isTerminal(s)) keepAll.add(id);
      // An unacknowledged full verdict needs its exchange's sender/scope row
      // for authenticated reads. Do not age that exchange out of the board log.
      for (const [id] of allStates) {
        if (
          /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(id) &&
          fs.existsSync(path.join(path.dirname(paths.log), 'verdicts', `${id}.md`))
        )
          keepAll.add(id);
      }

      const keptEvents = allEvents.filter((e) => keepAll.has(e.exchangeId));
      const removedEvents = allEvents.length - keptEvents.length;
      const removedExchanges = allGroups.size - new Set(keptEvents.map((e) => e.exchangeId)).size;

      if (removedEvents === 0 && timedOut.length === 0) {
        return { removedExchanges: 0, removedEvents: 0, timedOut };
      }

      // Replace the log atomically (M1); a failed write leaves the old log in
      // place and the next compaction retries.
      const body = keptEvents.map((e) => JSON.stringify(e)).join('\n');
      writeFileAtomicSync(paths.log, body === '' ? '' : `${body}\n`);
      return { removedExchanges, removedEvents, timedOut };
    } finally {
      releaseLock(paths.lock, holder);
    }
  });
}

/** A fresh event id (UUID). */
export function newEventId(): string {
  return randomUUID();
}
