import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { isFailureResult } from '../tools/toolResultView';
import { readSessionLogRows } from '../sessions/sessionLogRows';
import type { ForgeConfig } from '../config/types';
import { resolveRequestModel } from '../config/ConfigResolver';
import { perSlotContext } from '../util/contextBudget';
import { sessionsDirectory } from '../sidebar/conversation/SessionLogger';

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
  });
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
}

function localDay(epochMs: number): string {
  const date = new Date(epochMs);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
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

/**
 * One walk of a session log for both turn counters, so they cannot drift apart:
 * how many turns started (`turns`), and how many of those openers were displaced by
 * another turn or a later run without a matching end row (`missing`).
 *
 * A `user` row opens a turn unless it is a tell delivered at a round gap
 * (`delivered: mid_turn`). Forge's own note (`internal: true` - a stop-while-thinking
 * nudge, a mid-turn compaction resume, a background-job notice) opens one only while no
 * opener is still pending, which is how a check-in or a job notice starts a turn; a
 * `session_start` does not clear a pending opener (see below), so a note the reloaded
 * process writes does not open a second turn there - both counters keep the same rule.
 *
 * A `session_start` row is NOT one of the ends that closes a missing turn. The process
 * that resumes a reloaded chat repairs the interrupted tool calls and then writes
 * `turn_error` plus `turn_end` for the turn that was open, seconds later, so counting
 * the opener at the boundary reported a turn that did end as missing one - three hunt
 * runs in a row had to hand-trace that number back through a session log. The opener is
 * kept pending across the boundary instead: a later `turn_end` closes it silently, a
 * later user row still counts it as displaced, and only a restart that left it behind
 * with nothing after it is counted when the file runs out, where no live process can
 * still be holding it.
 */
function countTurns(
  rows: Array<Record<string, unknown>>,
  day: string | undefined,
): { turns: number; missing: number } {
  // Older session logs have no end markers at all; they predate the missing counter.
  const hasEndMarker = rows.some((row) => row['type'] === 'turn_end');
  const inDay = (epochMs: number): boolean => day === undefined || localDay(epochMs) === day;

  let openedAt: number | undefined;
  // Set when a `session_start` arrives with an opener still pending: that opener
  // was left behind by a process that is gone, which is the crash case this
  // counter exists for, so it is counted once the file runs out.
  let leftBehindByRestart = false;
  let turns = 0;
  let missing = 0;
  const markMissing = (): void => {
    if (openedAt !== undefined && inDay(openedAt)) missing += 1;
    openedAt = undefined;
    leftBehindByRestart = false;
  };

  for (const row of rows) {
    const timestampMs = row['timestamp_ms'];
    if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs)) continue;
    if (row['type'] === 'session_start') {
      // Nothing was open: this boundary is a plain restart, not a lost turn.
      if (openedAt === undefined) continue;
      // A new process has started, so whatever was open cannot still be running
      // in it. Remember that, and let the end of the file decide.
      leftBehindByRestart = true;
    } else if (row['role'] === 'user' && row['delivered'] !== 'mid_turn') {
      if (row['internal'] === true && openedAt !== undefined) continue;
      markMissing();
      openedAt = timestampMs;
      if (inDay(timestampMs)) turns += 1;
    } else if (row['type'] === 'turn_end' && row['outcome'] !== 'blocked') {
      openedAt = undefined;
      leftBehindByRestart = false;
    }
  }
  // The tail. An opener still pending normally belongs to a turn that may still
  // be running, so it is not counted - unless a restart left it behind, in which
  // case no live process can be holding it and it is the crash case.
  if (openedAt !== undefined && leftBehindByRestart && inDay(openedAt)) missing += 1;
  return { turns, missing: hasEndMarker ? missing : 0 };
}

interface RowCounts {
  counts: CountedRows;
  lastRequestAtMs: number;
  turnsMissing: number;
}

function countRows(
  rows: Array<Record<string, unknown>>,
  day: string | undefined,
  contextLimitFor: (model: string) => number | null,
): RowCounts {
  const counts = emptyCounts();
  // Both turn counters come out of the one walk of the log.
  const walk = countTurns(rows, day);
  counts.turns = walk.turns;
  // `usage` rows are session-to-date totals (SessionUsage), so each row's share
  // is the delta from the previous usage row in the same file, whatever day
  // that row was written. A total that went backwards restarted from zero.
  let previousUsage = { requests: 0, input: 0, output: 0 };
  let lastRequestAtMs = -1;
  for (const row of rows) {
    const timestampMs = row['timestamp_ms'];
    if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs)) continue;
    const type = row['type'];
    const inDay = day === undefined || localDay(timestampMs) === day;
    if (!inDay) {
      if (type === 'usage') previousUsage = usageTotals(row);
      continue;
    }
    if (row['role'] === 'tool') {
      counts.tool_calls += 1;
      if (typeof row['content'] === 'string' && isFailureResult(row['content'])) {
        counts.tool_failures += 1;
      }
    }
    if (type === 'usage') {
      const totals = usageTotals(row);
      const delta = usageDelta(previousUsage, totals);
      previousUsage = totals;
      counts.requests += delta.requests;
      counts.input_tokens += delta.input;
      counts.output_tokens += delta.output;
      // Only a single-request delta is one prompt's size; a flush covering
      // several requests holds their sum, which is not a context reading.
      const model = typeof row['model'] === 'string' ? row['model'] : '';
      if (delta.requests === 1 && timestampMs > lastRequestAtMs) {
        lastRequestAtMs = timestampMs;
        counts.last_request = {
          model,
          input_tokens: delta.input,
          context_limit: model ? contextLimitFor(model) : null,
          at: Math.floor(timestampMs / 1_000),
        };
      }
    } else if (type === 'compaction') {
      counts.compactions += 1;
    } else if (type === 'compaction_attempt') {
      if (row['phase'] === 'suppressed') counts.compactions_suppressed += 1;
      else if (row['phase'] === 'finished' && row['outcome'] !== 'compacted') {
        counts.compaction_attempts_failed += 1;
      }
    } else if (type === 'turn_error') {
      counts.turn_errors += 1;
    }
  }
  return { counts, lastRequestAtMs, turnsMissing: walk.missing };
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

/** Builds a counts-only summary; persisted row text is never copied to the reply. */
export class ControlStatsBuilder {
  private readonly fileCache = new Map<string, FileCacheEntry>();
  private cachedReply: ControlStats | undefined;
  private cachedAtMs = 0;

  constructor(private readonly options: ControlStatsOptions) {}

  build(): ControlStats {
    const nowMs = this.options.now();
    const day = localDay(nowMs);
    if (
      this.cachedReply?.day === day &&
      nowMs >= this.cachedAtMs &&
      nowMs - this.cachedAtMs < 3_000
    ) {
      return this.cachedReply;
    }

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
      } = countRows(rows, day, this.options.contextLimitFor);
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
      result.session = this.sessionFor(lastRequestFile.path, lastRequestFile.rows);

    this.cachedAtMs = nowMs;
    this.cachedReply = controlStatsSchema.parse(result);
    return this.cachedReply;
  }

  /** Whole-log counts (every day, not just today) for one session file. */
  private sessionFor(
    filePath: string,
    rows: Array<Record<string, unknown>>,
  ): NonNullable<ControlStats['session']> {
    const firstTimestamp = rows[0]?.['timestamp_ms'];
    const { counts } = countRows(rows, undefined, this.options.contextLimitFor);
    return {
      conversation_id: path.basename(filePath, '.jsonl'),
      ...counts,
      started_at:
        typeof firstTimestamp === 'number' && Number.isFinite(firstTimestamp)
          ? Math.floor(firstTimestamp / 1_000)
          : null,
    };
  }

  private filesForDay(day: string): Array<{ path: string; size: number; mtimeMs: number }> {
    let names: string[];
    try {
      names = fs.readdirSync(this.options.sessionsDir);
    } catch {
      return [];
    }
    const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const filePath = path.join(this.options.sessionsDir, name);
      try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile() || localDay(stat.mtimeMs) !== day) continue;
        files.push({ path: filePath, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        // A disappearing or unreadable candidate is counted by the read path
        // only when it was successfully identified as today's file.
      }
    }
    return files;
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
