/**
 * The Monitor's memory of the cloud models Forge has called: one entry per model with an
 * `ok` request in the last 15 minutes, its last ten requests, and today's figures. The
 * picker lists the live entries, and the cloud view's card reads one entry's block.
 *
 * Nothing here is persisted. The day figures start from the session logs' tally of the
 * model (read when the entry is made, and again at each midnight) and add the requests
 * captured since, so the number is exact at once and rebuilt from the logs after a reload.
 */
import { requestStatsRow, type RequestCapture } from '../sessions/requestStats';

/** An entry lives this long after its last `ok` request, then it is dropped. */
export const CLOUD_IDLE_MS = 15 * 60_000;
/** How many recent requests the card's "last 10" averages cover. */
const CLOUD_WINDOW_LENGTH = 10;

/** What the session logs already hold for one model today. */
export interface CloudDayBase {
  requests: number;
  cost_usd: number | null;
}

export interface CloudStateOptions {
  now: () => number;
  /** The local day key of a timestamp; a test rolls the day by moving `now`. */
  dayOf: (epochMs: number) => string;
  /** Today's session-log tally for one model. */
  readDayBase: (model: string) => CloudDayBase;
}

/** The block for a model with no live entry: every figure is "not reported". */
export function emptyCloudBlock(provider: string, chatsRunning: number): CloudBlock {
  const none: CloudFigure = { last: null, avg10: null };
  return {
    provider,
    tokS: none,
    ttftMs: none,
    reusePct: none,
    reasoningTokens: { last: null },
    costUsd: { last: null, today: null },
    requestsToday: 0,
    chatsRunning,
  };
}

/** The numbers one `ok` request contributes; each is null when the provider did not report it. */
interface CloudSample {
  tokS: number | null;
  ttftMs: number | null;
  reusePct: number | null;
  reasoningTokens: number | null;
  costUsd: number | null;
}

interface CloudEntry {
  lastOkAt: number;
  window: CloudSample[];
  day: string;
  base: CloudDayBase;
  running: { requests: number; costUsd: number | null };
}

/** One "last" / "average of the last ten" figure. */
interface CloudFigure {
  last: number | null;
  avg10: number | null;
}

/** The `cloud` block of a Monitor document: what the cloud card shows. */
export interface CloudBlock {
  provider: string;
  tokS: CloudFigure;
  ttftMs: CloudFigure;
  reusePct: CloudFigure;
  reasoningTokens: { last: number | null };
  costUsd: { last: number | null; today: number | null };
  requestsToday: number;
  chatsRunning: number;
}

export interface CloudState {
  /** Record a finished request if it is an `ok` one, under the config's name for the model
   *  (`model`, defaulting to the name the request was sent under). Returns whether it was recorded. */
  record(capture: RequestCapture, model?: string): boolean;
  /** The models with a live entry, after dropping the expired ones, newest `ok` request
   *  first: the first one is the idle fallback the Monitor shows. */
  liveModels(): string[];
  /** The moment the earliest live entry expires, or undefined when there is none. */
  nextExpiryAt(): number | undefined;
  /** The card's block for a live model, or undefined when it has no live entry. */
  block(model: string, provider: string, chatsRunning: number): CloudBlock | undefined;
  /** The Clear button: the last-10 window and the running sums start again. The day's
   *  figures stay, since they come from the session log, which Clear does not touch. */
  clear(model: string): void;
  /** Drop every entry (the panel is disposed). */
  dispose(): void;
}

export function createCloudState(options: CloudStateOptions): CloudState {
  const entries = new Map<string, CloudEntry>();

  const expired = (entry: CloudEntry, now: number): boolean =>
    now - entry.lastOkAt >= CLOUD_IDLE_MS;

  /** Drop every entry that has been idle for the whole window. */
  const prune = (now: number): void => {
    for (const [model, entry] of entries) {
      if (expired(entry, now)) entries.delete(model);
    }
  };

  /** A day that has rolled over re-reads the log base and starts the running sums again. */
  const rollDay = (model: string, entry: CloudEntry, now: number): void => {
    const day = options.dayOf(now);
    if (entry.day === day) return;
    entry.day = day;
    entry.base = options.readDayBase(model);
    entry.running = { requests: 0, costUsd: null };
  };

  const live = (model: string, now: number): CloudEntry | undefined => {
    prune(now);
    const entry = entries.get(model);
    if (entry) rollDay(model, entry, now);
    return entry;
  };

  return {
    record(capture: RequestCapture, name: string = capture.model): boolean {
      if (capture.stats.outcome !== 'ok') return false;
      const now = options.now();
      // `name` is the config name; the day base is keyed by `normaliseDayModel`, which
      // folds alias, @profile and short name to that same config name. The two agree
      // because a request goes out under `model.name` (buildRoundRequest).
      const model = name;
      prune(now);
      let entry = entries.get(model);
      if (!entry) {
        // The base is read before this request is counted: the log row for it is written
        // after the capture is announced, so the base never holds it.
        const day = options.dayOf(now);
        entry = {
          lastOkAt: now,
          window: [],
          day,
          base: options.readDayBase(model),
          running: { requests: 0, costUsd: null },
        };
        entries.set(model, entry);
      }
      rollDay(model, entry, now);
      entry.lastOkAt = now;
      const sample = sampleOf(capture);
      entry.window.push(sample);
      if (entry.window.length > CLOUD_WINDOW_LENGTH) {
        entry.window.splice(0, entry.window.length - CLOUD_WINDOW_LENGTH);
      }
      entry.running.requests += 1;
      if (sample.costUsd !== null) {
        entry.running.costUsd = (entry.running.costUsd ?? 0) + sample.costUsd;
      }
      return true;
    },
    liveModels(): string[] {
      prune(options.now());
      return [...entries.entries()]
        .sort(([, a], [, b]) => b.lastOkAt - a.lastOkAt)
        .map(([model]) => model);
    },
    nextExpiryAt(): number | undefined {
      prune(options.now());
      let earliest: number | undefined;
      for (const entry of entries.values()) {
        const at = entry.lastOkAt + CLOUD_IDLE_MS;
        if (earliest === undefined || at < earliest) earliest = at;
      }
      return earliest;
    },
    block(model: string, provider: string, chatsRunning: number): CloudBlock | undefined {
      const entry = live(model, options.now());
      if (!entry) return undefined;
      const samples = entry.window;
      const last = samples[samples.length - 1];
      return {
        provider,
        tokS: figure(samples, last, (sample) => sample.tokS),
        ttftMs: figure(samples, last, (sample) => sample.ttftMs),
        reusePct: figure(samples, last, (sample) => sample.reusePct),
        reasoningTokens: { last: last?.reasoningTokens ?? null },
        costUsd: {
          last: last?.costUsd ?? null,
          today: addNullable(entry.base.cost_usd, entry.running.costUsd),
        },
        requestsToday: entry.base.requests + entry.running.requests,
        chatsRunning,
      };
    },
    clear(model: string): void {
      const entry = entries.get(model);
      if (!entry) return;
      entry.window = [];
      entry.running = { requests: 0, costUsd: null };
    },
    dispose(): void {
      entries.clear();
    },
  };
}

/** The per-request numbers, each derived once from the row the session log would hold. */
function sampleOf(capture: RequestCapture): CloudSample {
  const row = requestStatsRow(capture.stats, capture.model, capture.sentAtMs);
  const { client } = row;
  const firstToken = client.first_token_ms;
  const completion = row.completion_tokens;
  // Decode speed is measured from the first token, so the time before it is not counted.
  const tokS =
    completion !== undefined && firstToken !== undefined && client.total_ms > firstToken
      ? completion / ((client.total_ms - firstToken) / 1000)
      : null;
  const prompt = row.prompt_tokens;
  const reusePct =
    row.cached_tokens !== undefined && prompt !== undefined && prompt > 0
      ? (row.cached_tokens / prompt) * 100
      : null;
  return {
    tokS,
    ttftMs: firstToken ?? null,
    reusePct,
    reasoningTokens: row.reasoning_tokens ?? null,
    costUsd: row.cost_usd ?? null,
  };
}

/** "last" is the newest request's value; "avg10" averages the reported values in the window. */
function figure(
  samples: readonly CloudSample[],
  last: CloudSample | undefined,
  pick: (sample: CloudSample) => number | null,
): CloudFigure {
  const values = samples.map(pick).filter((value): value is number => value !== null);
  const avg10 = values.length
    ? values.reduce((total, value) => total + value, 0) / values.length
    : null;
  return { last: last ? pick(last) : null, avg10 };
}

/** The sum of two figures, where a null means "not reported" and only null + null is null. */
function addNullable(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}
