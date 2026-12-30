import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { isFailureResult } from '../tools/toolResultView';
import { readSessionLogRows } from '../sessions/sessionLogRows';
import type { ForgeConfig } from '../config/types';
import {
  expandAlias,
  resolveModelName,
  resolveRequestModel,
  splitModelProfile,
} from '../config/ConfigResolver';
import {
  addRequestStatsRow,
  localDay,
  mergeModelDayTotals,
  type ModelDayTotals,
} from '../sessions/requestStatsDayTotals';
import { perSlotContext } from '../util/contextBudget';
import { sessionsDirectory } from '../sidebar/conversation/SessionLogger';
import { SessionFileSnapshot } from './sessionFileSnapshot';

export const controlStatsSchema = z.object({
  forge_version: z.string(),
  day: z.string(),
  today: z.object({
    turns: z.number(),
    requests: z.number(),
    compactions: z.number(),
    compaction_attempts_failed: z.number(),
    compactions_suppressed: z.number(),
    tool_calls: z.number(),
    tool_failures: z.number(),
    input_tokens: z.number(),
    output_tokens: z.number(),
    turn_errors: z.number(),
    turns_without_end: z.number(),
    /** Today's ok requests and reported cost, per model (`request_stats` rows). Counts
     *  differ from `requests` above on purpose: `requests` sums the `usage` rows'
     *  request counter, failures included, while this counts only ok `request_stats`
     *  rows, the rows that carry a cost. */
    by_model: z.record(
      z.string(),
      z.object({ requests: z.number(), cost_usd: z.number().nullable() }),
    ),
  }),
  last_request: z
    .object({
      model: z.string(),
      input_tokens: z.number(),
      context_limit: z.number().nullable(),
      at: z.number(),
    })
    .nullable(),
  session: z
    .object({
      conversation_id: z.string(),
      turns: z.number(),
      requests: z.number(),
      compactions: z.number(),
      compaction_attempts_failed: z.number(),
      compactions_suppressed: z.number(),
      tool_calls: z.number(),
      tool_failures: z.number(),
      input_tokens: z.number(),
      output_tokens: z.number(),
      turn_errors: z.number(),
      started_at: z.number().nullable(),
      last_request: z
        .object({
          model: z.string(),
          input_tokens: z.number(),
          context_limit: z.number().nullable(),
          at: z.number(),
        })
        .nullable(),
    })
    .nullable(),
  computed_at: z.number(),
  skipped_files: z.number(),
});

export type ControlStats = z.infer<typeof controlStatsSchema>;

/** The in-process daily builder shared by the control server and Monitor panel. */
export function createForgeControlStatsBuilder(
  getConfig: () => ForgeConfig,
  forgeVersion: string,
): ControlStatsBuilder {
  return createControlStatsBuilder({
    sessionsDir: sessionsDirectory(),
    now: Date.now,
    forgeVersion,
    contextLimitFor: (model) => {
      try {
        const config = getConfig();
        const resolved = resolveRequestModel(config, model);
        return perSlotContext(resolved, config.llama_server, resolved.provider ?? 'llama.cpp');
      } catch {
        return null;
      }
    },
    normaliseModel: (model) => normaliseDayModel(getConfig(), model),
  });
}

/** The name a day-total row is filed under: alias and @profile folded, then the config's
 *  own name (so `Qwen` and `qwen-3.8-27b` land together). A name the config cannot resolve
 *  (a removed model, or an ambiguous short name) keeps its folded form, never an error. */
export function normaliseDayModel(config: ForgeConfig, model: string): string {
  const base = splitModelProfile(expandAlias(config, model)).base;
  try {
    return splitModelProfile(resolveModelName(config, base)).base;
  } catch {
    return base;
  }
}

interface FileCacheEntry {
  size: number;
  mtimeMs: number;
  rows: Array<Record<string, unknown>>;
}

export interface ControlStatsOptions {
  sessionsDir: string;
  now: () => number;
  contextLimitFor: (model: string) => number | null;
  forgeVersion: string;
  /** Filesystem stat reader; injectable so a disappearing or denied candidate can be tested. */
  statSync?: (filePath: string) => fs.Stats;
  /** Folds an alias or `name@profile` into the model's base name for the per-model tally. */
  normaliseModel?: (model: string) => string;
}

function finiteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

interface UsageTotals {
  requests: number;
  input: number;
  output: number;
}

interface CountedRows {
  turns: number;
  requests: number;
  compactions: number;
  compaction_attempts_failed: number;
  compactions_suppressed: number;
  tool_calls: number;
  tool_failures: number;
  input_tokens: number;
  output_tokens: number;
  turn_errors: number;
  last_request: ControlStats['last_request'];
}

function emptyCounts(): CountedRows {
  return {
    turns: 0,
    requests: 0,
    compactions: 0,
    compaction_attempts_failed: 0,
    compactions_suppressed: 0,
    tool_calls: 0,
    tool_failures: 0,
    input_tokens: 0,
    output_tokens: 0,
    turn_errors: 0,
    last_request: null,
  };
}

/** Resolve each distinct model once per call. The config walk behind a resolver
 *  (`contextLimitFor`, `normaliseModel`) is per-row cost times row count, and
 *  the same model repeats across hundreds of rows of one log. The Map lives in
 *  the build call, not module state: nothing survives a day roll or a config
 *  change, and every builder resolves for itself. */
function memoizePerBuild<T>(fn: (model: string) => T): (model: string) => T {
  const cache = new Map<string, { value: T }>();
  return (model: string): T => {
    const hit = cache.get(model);
    if (hit !== undefined) return hit.value;
    const value = fn(model);
    cache.set(model, { value });
    return value;
  };
}

/**
 * Count turn openers and displaced/missing turns, fed row by row inside the
 * count loop so a log is walked once (the old separate walk was a second pass
 * over every row of every file, about 80 ms of the stalled host on a live
 * chat). Mid-turn user notices do not open turns; internal notices open one
 * only with no pending opener. Preserve an opener across `session_start`,
 * since recovery may later close it; count it missing only if the log ends
 * without a matching end row.
 */
class TurnWalk {
  private openedAt: number | undefined;
  /** Set when a `session_start` arrives with an opener still pending: that
   *  opener was left behind by a process that is gone, which is the crash case
   *  this counter exists for, so it is counted once the file runs out. */
  private leftBehindByRestart = false;
  /** Older session logs have no end markers at all; they predate the missing
   *  counter, and then nothing is ever missing. */
  private hasEndMarker = false;
  private turns = 0;
  private missing = 0;

  constructor(private readonly day: string | undefined) {}

  feed(row: Record<string, unknown>): void {
    if (row['type'] === 'turn_end') this.hasEndMarker = true;
    const timestampMs = row['timestamp_ms'];
    if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs)) return;
    if (row['type'] === 'session_start') {
      // Nothing was open: this boundary is a plain restart, not a lost turn.
      if (this.openedAt === undefined) return;
      // A new process has started, so whatever was open cannot still be running
      // in it. Remember that, and let the end of the file decide.
      this.leftBehindByRestart = true;
    } else if (row['role'] === 'user' && row['delivered'] !== 'mid_turn') {
      if (row['internal'] === true && this.openedAt !== undefined) return;
      // The pending opener ended without its end row: displace it, counting
      // it missing when it was today's.
      if (this.openedAt !== undefined && this.inDay(this.openedAt)) this.missing += 1;
      this.leftBehindByRestart = false;
      this.openedAt = timestampMs;
      if (this.inDay(timestampMs)) this.turns += 1;
    } else if (row['type'] === 'turn_end' && row['outcome'] !== 'blocked') {
      this.openedAt = undefined;
      this.leftBehindByRestart = false;
    }
  }

  /** The tail. An opener still pending normally belongs to a turn that may
   *  still be running, so it is not counted - unless a restart left it behind,
   *  in which case no live process can be holding it and it is the crash case. */
  finish(): { turns: number; missing: number } {
    if (this.openedAt !== undefined && this.leftBehindByRestart && this.inDay(this.openedAt))
      this.missing += 1;
    return { turns: this.turns, missing: this.hasEndMarker ? this.missing : 0 };
  }

  private inDay(epochMs: number): boolean {
    return this.day === undefined || localDay(epochMs) === this.day;
  }
}

interface RowCounts {
  counts: CountedRows;
  lastRequestAtMs: number;
  turnsMissing: number;
  modelTotals: ModelDayTotals;
}

function recordInDayRow(
  row: Record<string, unknown>,
  timestampMs: number,
  counts: CountedRows,
  previousUsage: UsageTotals,
  lastRequestAtMs: number,
  contextLimitFor: (model: string) => number | null,
): { previousUsage: UsageTotals; lastRequestAtMs: number } {
  if (row['role'] === 'tool') {
    counts.tool_calls += 1;
    if (typeof row['content'] === 'string' && isFailureResult(row['content'])) {
      counts.tool_failures += 1;
    }
  }
  const type = row['type'];
  if (type === 'usage') {
    const totals = usageTotals(row);
    const delta = usageDelta(previousUsage, totals);
    counts.requests += delta.requests;
    counts.input_tokens += delta.input;
    counts.output_tokens += delta.output;
    // Only a single-request delta is one prompt's size; a flush covering
    // several requests holds their sum, which is not a context reading.
    const model = typeof row['model'] === 'string' ? row['model'] : '';
    let nextLastRequestAtMs = lastRequestAtMs;
    if (delta.requests === 1 && timestampMs > lastRequestAtMs) {
      nextLastRequestAtMs = timestampMs;
      counts.last_request = {
        model,
        input_tokens: delta.input,
        context_limit: model ? contextLimitFor(model) : null,
        at: Math.floor(timestampMs / 1_000),
      };
    }
    return { previousUsage: totals, lastRequestAtMs: nextLastRequestAtMs };
  }
  if (type === 'compaction') {
    counts.compactions += 1;
  } else if (type === 'compaction_attempt') {
    if (row['phase'] === 'suppressed') counts.compactions_suppressed += 1;
    else if (row['phase'] === 'finished' && row['outcome'] !== 'compacted') {
      counts.compaction_attempts_failed += 1;
    }
  } else if (type === 'turn_error') {
    counts.turn_errors += 1;
  }
  return { previousUsage, lastRequestAtMs };
}

function countRows(
  rows: Array<Record<string, unknown>>,
  day: string | undefined,
  contextLimitFor: (model: string) => number | null,
  normaliseModel: (model: string) => string,
): RowCounts {
  const counts = emptyCounts();
  const modelTotals: ModelDayTotals = {};
  // Both turn counters and every row count come out of the one walk of the log.
  const walk = new TurnWalk(day);
  // `usage` rows are session-to-date totals (SessionUsage), so each row's share
  // is the delta from the previous usage row in the same file, whatever day
  // that row was written. A total that went backwards restarted from zero.
  let previousUsage = { requests: 0, input: 0, output: 0 };
  let lastRequestAtMs = -1;
  for (const row of rows) {
    walk.feed(row);
    const timestampMs = row['timestamp_ms'];
    if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs)) continue;
    const type = row['type'];
    const inDay = day === undefined || localDay(timestampMs) === day;
    if (!inDay) {
      if (type === 'usage') previousUsage = usageTotals(row);
      continue;
    }
    addRequestStatsRow(modelTotals, row, normaliseModel);
    const updated = recordInDayRow(
      row,
      timestampMs,
      counts,
      previousUsage,
      lastRequestAtMs,
      contextLimitFor,
    );
    previousUsage = updated.previousUsage;
    lastRequestAtMs = updated.lastRequestAtMs;
  }
  const tail = walk.finish();
  counts.turns = tail.turns;
  return { counts, lastRequestAtMs, turnsMissing: tail.missing, modelTotals };
}

function usageTotals(row: Record<string, unknown>): UsageTotals {
  return {
    requests: finiteNumber(row['model_request_count']),
    input: finiteNumber(row['input_tokens']),
    output: finiteNumber(row['output_tokens']),
  };
}

function usageDelta(previous: UsageTotals, current: UsageTotals): UsageTotals {
  if (current.requests < previous.requests || current.input < previous.input) return current;
  return {
    requests: current.requests - previous.requests,
    input: current.input - previous.input,
    output: Math.max(0, current.output - previous.output),
  };
}

/** Builds a counts-only summary; persisted row text is never copied to the reply.
 *
 * This file is past the 350-line soft threshold by choice: it has one concern, reading
 * today's session logs into `ControlStats`, and the schema, file cache and row counting
 * share its types. */
export class ControlStatsBuilder {
  private readonly fileCache = new Map<string, FileCacheEntry>();
  /** The sessions folder's listing; `build()` reads it without a stat per log on the hot path. */
  private readonly listing: SessionFileSnapshot;
  private cachedReply: ControlStats | undefined;
  private cachedAtMs = 0;
  /** The listing revision the cached reply was built from; a new append makes it stale at once. */
  private cachedRevision = -1;
  private readonly normaliseModel: (model: string) => string;

  constructor(private readonly options: ControlStatsOptions) {
    this.normaliseModel = options.normaliseModel ?? ((model) => splitModelProfile(model).base);
    this.listing = new SessionFileSnapshot({
      sessionsDir: options.sessionsDir,
      now: options.now,
      dayOf: localDay,
      statSync: options.statSync,
    });
  }

  /** The same snapshot with the 3-second reply cache skipped. Each file is still read
   *  through the file cache, which re-reads only a file whose size or mtime moved, so a
   *  row written a moment ago is in the result. For a caller that must not see a stale
   *  count (the Monitor's cloud day base), not for the page's own polls. */
  buildFresh(): ControlStats {
    this.cachedReply = undefined;
    this.listing.rescanSync();
    return this.build();
  }

  build(): ControlStats {
    const nowMs = this.options.now();
    const day = localDay(nowMs);
    if (
      this.cachedReply?.day === day &&
      this.cachedRevision === this.listing.revision &&
      nowMs >= this.cachedAtMs &&
      nowMs - this.cachedAtMs < 3_000
    ) {
      return this.cachedReply;
    }

    // The same model repeats across hundreds of rows, and resolving one walks
    // the whole config (aliases, groups, engine, profiles). One Map per build
    // resolves each distinct model once, no matter how many rows or files carry
    // it; module state would carry stale resolutions across a day roll or a
    // config change.
    const contextLimitFor = memoizePerBuild(this.options.contextLimitFor);
    const normaliseModel = memoizePerBuild(this.normaliseModel);

    const files = this.filesForDay(day);
    const todayPaths = new Set(files.map((file) => file.path));
    for (const cachedPath of this.fileCache.keys()) {
      if (!todayPaths.has(cachedPath)) this.fileCache.delete(cachedPath);
    }

    const result: ControlStats = {
      forge_version: this.options.forgeVersion,
      day,
      today: {
        turns: 0,
        requests: 0,
        compactions: 0,
        compaction_attempts_failed: 0,
        compactions_suppressed: 0,
        tool_calls: 0,
        tool_failures: 0,
        input_tokens: 0,
        output_tokens: 0,
        turn_errors: 0,
        turns_without_end: 0,
        by_model: {},
      },
      last_request: null,
      session: null,
      computed_at: Math.floor(nowMs / 1_000),
      skipped_files: 0,
    };
    let lastRequestAtMs = -1;
    let lastRequestFile: { path: string; rows: Array<Record<string, unknown>> } | undefined;
    for (const file of files) {
      let rows: Array<Record<string, unknown>>;
      try {
        rows = this.rowsForFile(file.path, file.size, file.mtimeMs);
      } catch {
        result.skipped_files += 1;
        this.fileCache.delete(file.path);
        continue;
      }

      // SessionLogger owns flat *.jsonl names, but other producers may share
      // this directory. Requiring the logger's session_start marker excludes
      // files such as voice.jsonl without relying on a filename convention.
      if (!rows.some((row) => row['type'] === 'session_start')) continue;

      const {
        counts: counted,
        lastRequestAtMs: requestAtMs,
        turnsMissing,
        modelTotals,
      } = countRows(rows, day, contextLimitFor, normaliseModel);
      mergeModelDayTotals(result.today.by_model, modelTotals);
      result.today.turns_without_end += turnsMissing;
      result.today.turns += counted.turns;
      result.today.requests += counted.requests;
      result.today.compactions += counted.compactions;
      result.today.compaction_attempts_failed += counted.compaction_attempts_failed;
      result.today.compactions_suppressed += counted.compactions_suppressed;
      result.today.tool_calls += counted.tool_calls;
      result.today.tool_failures += counted.tool_failures;
      result.today.input_tokens += counted.input_tokens;
      result.today.output_tokens += counted.output_tokens;
      result.today.turn_errors += counted.turn_errors;
      if (counted.last_request && requestAtMs > lastRequestAtMs) {
        lastRequestAtMs = requestAtMs;
        result.last_request = counted.last_request;
        lastRequestFile = { path: file.path, rows };
      }
    }

    // `session` is the run that made today's newest request, whichever window
    // or chat it came from: the "last Forge run" a monitor wants to show.
    if (lastRequestFile)
      result.session = this.sessionFor(
        lastRequestFile.path,
        lastRequestFile.rows,
        contextLimitFor,
        normaliseModel,
      );

    this.cachedAtMs = nowMs;
    this.cachedRevision = this.listing.revision;
    this.cachedReply = controlStatsSchema.parse(result);
    return this.cachedReply;
  }

  /** Whole-log counts (every day, not just today) for one session file. The
   *  resolvers are the build's memoized ones: a model met here resolves once. */
  private sessionFor(
    filePath: string,
    rows: Array<Record<string, unknown>>,
    contextLimitFor: (model: string) => number | null,
    normaliseModel: (model: string) => string,
  ): NonNullable<ControlStats['session']> {
    const firstTimestamp = rows[0]?.['timestamp_ms'];
    const { counts } = countRows(rows, undefined, contextLimitFor, normaliseModel);
    return {
      conversation_id: path.basename(filePath, '.jsonl'),
      ...counts,
      started_at:
        typeof firstTimestamp === 'number' && Number.isFinite(firstTimestamp)
          ? Math.floor(firstTimestamp / 1_000)
          : null,
    };
  }

  /** Today's logs, read from the listing: no stat per log on the hot path (see `SessionFileSnapshot`). */
  private filesForDay(day: string): Array<{ path: string; size: number; mtimeMs: number }> {
    return this.listing
      .files()
      .filter((file) => file.day === day)
      .map((file) => ({ path: file.path, size: file.size, mtimeMs: file.mtimeMs }));
  }

  private rowsForFile(
    filePath: string,
    size: number,
    mtimeMs: number,
  ): Array<Record<string, unknown>> {
    const cached = this.fileCache.get(filePath);
    if (cached?.size === size && cached.mtimeMs === mtimeMs) return cached.rows;
    const rows = readSessionLogRows(filePath);
    this.fileCache.set(filePath, { size, mtimeMs, rows });
    return rows;
  }
}

export function createControlStatsBuilder(options: ControlStatsOptions): ControlStatsBuilder {
  return new ControlStatsBuilder(options);
}
