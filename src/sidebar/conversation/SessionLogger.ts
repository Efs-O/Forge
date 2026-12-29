import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import type { ChatMessage } from '../../llm/types';
import { requestPrefixRow, type RequestFingerprint } from '../../sessions/requestFingerprint';
import {
  requestStatsRow,
  type RequestStatsInput,
  type RequestStatsRow,
} from '../../sessions/requestStats';
import type { ForgeTurnEndKind } from '../turn/turnOutcome';
import type {
  CompactionAttemptLogEntry,
  CompactionLogEntry,
} from '../compaction/compactionLogTypes';
import { buildGateRefusalRow, type GateEventRow } from '../gateEventLog';
import { readResumeCursor } from '../../sessions/sessionCursor';
import { retryContendedSync } from '../../util/atomicWrite';
import { getLogger } from '../../util/logger';
import { parseJsonValue } from '../../util/jsonInput';
import { describeError } from '../../util/describeError';
import { noteSessionLogAppended } from '../../backend/sessionFileSnapshot';

const log = getLogger();

const SESSIONS_DIR = path.join(os.homedir(), '.forge', 'sessions');

/** Canonical location shared by the session writer and local readers. */
export function sessionsDirectory(): string {
  return SESSIONS_DIR;
}

export type {
  CompactionAttemptLogEntry,
  CompactionLogEntry,
} from '../compaction/compactionLogTypes';

/**
 * Session-to-date token totals, as accumulated on the conversation by
 * `applyUsage`. Cumulative rather than per-turn: they survive a window reload
 * (`sessionPersistence` round-trips them), so a reader can take the last
 * `usage` line in the file and have the whole session's total.
 */
export interface SessionUsage {
  inputTokens: number;
  outputTokens: number;
  requestCount: number;
  /**
   * Accumulated model work + tool execution, excluding approval waits. Not
   * recoverable from the line timestamps, which cannot tell a turn that took
   * ten minutes from one that sat waiting for a confirmation click.
   */
  activeTimeMs?: number;
}

/**
 * Written once into `session_start`. `~/.forge/sessions` is flat, so a reader
 * has no parent folder to attribute a session to the way one file per project
 * would give it — without the workspace recorded here every Forge session is
 * indistinguishable from every other. `forgeVersion` is for the reader that
 * meets a format change years from now.
 */
export interface SessionContext {
  workspaceName?: string;
  workspacePath?: string;
  workFolder?: string;
  forgeVersion?: string;
}

export class SessionLogger {
  private readonly filePath: string;
  private writtenCount: number;
  private headerWritten = false;
  private lastUsage: SessionUsage | null = null;
  private lastToolsOfferedHash: string | undefined;
  private lastRequestFingerprint: RequestFingerprint | undefined;

  constructor(
    private readonly sessionId: string,
    private title: string,
    _model: string,
    private readonly context: SessionContext = {},
  ) {
    try {
      fs.mkdirSync(sessionsDirectory(), { recursive: true });
    } catch (err) {
      // Without the sessions directory the log file cannot be created at all,
      // so every row this conversation would write is at risk.
      log.warn(`[SessionLogger] sessions directory create failed: ${describeError(err)}`);
    }
    this.filePath = path.join(sessionsDirectory(), `${sessionId}.jsonl`);
    // Seed from disk because reload reuses the same append-only transcript file.
    // Compaction records a summary/cut index without shrinking `conv.messages`.
    this.writtenCount = readResumeCursor(this.filePath);
  }

  updateTitle(title: string): void {
    this.title = title;
  }

  /**
   * Writes `session_start` once per run. Extracted from `flush` because a
   * compaction row can be the first thing this run appends, and a file whose
   * first row for a run carries no `forge_version` cannot be attributed to a
   * build afterwards.
   */
  private ensureHeader(model: string): void {
    if (this.headerWritten) return;
    const { workspaceName, workspacePath, workFolder, forgeVersion } = this.context;
    this.append({
      type: 'session_start',
      session_id: this.sessionId,
      title: this.title,
      model,
      timestamp_ms: Date.now(),
      ...(workspaceName ? { workspace_name: workspaceName } : {}),
      ...(workspacePath ? { workspace_path: workspacePath } : {}),
      ...(workFolder ? { work_folder: workFolder } : {}),
      ...(forgeVersion ? { forge_version: forgeVersion } : {}),
    });
    this.headerWritten = true;
  }

  /** Record exact pre-compaction usage and the configured threshold at the event.
   * Post-compaction usage is not available yet; pair this row with the next usage row.
   */
  logCompaction(entry: CompactionLogEntry, model: string): void {
    this.ensureHeader(model);
    this.append({
      type: 'compaction',
      generation: entry.generation,
      from_index: entry.fromIndex,
      used_tokens: entry.usedTokens,
      max_tokens: entry.maxTokens,
      summary_chars: entry.summaryChars,
      summary: entry.summary,
      trigger: entry.trigger,
      ...(entry.threshold !== undefined ? { threshold: entry.threshold } : {}),
      ...(entry.decisionTokens !== undefined ? { decision_tokens: entry.decisionTokens } : {}),
      timestamp_ms: Date.now(),
      model,
    });
  }

  /**
   * One row per phase of a compaction attempt. Deliberately free of summary or
   * source text: the `compaction` row owns the summary, and a failed attempt
   * must be diagnosable without copying conversation content a second time.
   */
  logCompactionAttempt(entry: CompactionAttemptLogEntry, model: string): void {
    this.ensureHeader(model);
    // Not `append`: a write failure here must reach the caller so it can warn,
    // since an unrecorded attempt is exactly what this row exists to prevent.
    fs.appendFileSync(
      this.filePath,
      JSON.stringify({
        type: 'compaction_attempt',
        attempt_id: entry.attemptId,
        phase: entry.phase,
        trigger: entry.trigger,
        ...(entry.outcome !== undefined ? { outcome: entry.outcome } : {}),
        ...(entry.category !== undefined ? { category: entry.category } : {}),
        ...(entry.finishReason !== undefined ? { finish_reason: entry.finishReason } : {}),
        ...(entry.calls !== undefined ? { calls: entry.calls } : {}),
        used_tokens: entry.usedTokens,
        max_tokens: entry.maxTokens,
        ...(entry.decisionTokens !== undefined ? { decision_tokens: entry.decisionTokens } : {}),
        ...(entry.windowChars !== undefined ? { window_chars: entry.windowChars } : {}),
        ...(entry.candidateChars !== undefined ? { candidate_chars: entry.candidateChars } : {}),
        ...(entry.hostChars !== undefined ? { host_chars: entry.hostChars } : {}),
        ...(entry.hostMaxChars !== undefined ? { host_max_chars: entry.hostMaxChars } : {}),
        ...(entry.charsPerToken !== undefined ? { chars_per_token: entry.charsPerToken } : {}),
        ...(entry.counter !== undefined ? { counter: entry.counter } : {}),
        ...(entry.components !== undefined ? { components: entry.components } : {}),
        ...(entry.shed !== undefined ? { shed: entry.shed } : {}),
        ...(entry.floorMode ? { floor_mode: true } : {}),
        ...(entry.salvagedFromLength ? { salvaged_from_length: true } : {}),
        ...(entry.repairedSections ? { repaired_sections: entry.repairedSections } : {}),
        ...entry.invalidSummary,
        timestamp_ms: Date.now(),
        model,
      }) + '\n',
      'utf8',
    );
    noteSessionLogAppended(this.filePath);
  }

  /** Record the model-facing tools only when this run's advertised set changes. */
  logToolsOffered(names: readonly string[], model: string): void {
    const sortedNames = [...names].sort();
    const hash = createHash('sha256').update(sortedNames.join('\n')).digest('hex').slice(0, 12);
    if (hash === this.lastToolsOfferedHash) return;
    this.ensureHeader(model);
    this.append({
      type: 'tools_offered',
      names: sortedNames,
      hash,
      timestamp_ms: Date.now(),
      model,
    });
    this.lastToolsOfferedHash = hash;
  }

  /** One row per round whose text gave tool calls: the names it used, and which
   *  of them this request had not listed. Written whatever the mode is, so the
   *  marker calls Forge already parses today are counted too. */
  logTextToolCalls(names: readonly string[], unlisted: readonly string[], model: string): void {
    this.ensureHeader(model);
    this.append({
      type: 'text_tool_calls',
      names,
      unlisted,
      timestamp_ms: Date.now(),
      model,
    });
  }

  /** One row per model request: what its head looked like, as hashes and counts. */
  logRequestPrefix(fingerprint: RequestFingerprint, model: string): void {
    this.ensureHeader(model);
    this.append({
      ...requestPrefixRow(this.lastRequestFingerprint, fingerprint),
      timestamp_ms: Date.now(),
      model,
    });
    this.lastRequestFingerprint = fingerprint;
  }

  /** One numbers-only completion row for each request-prefix row. */
  logRequestStats(stats: RequestStatsInput, model: string): RequestStatsRow {
    this.ensureHeader(model);
    const row = requestStatsRow(stats, model, Date.now());
    this.append({ ...row });
    return row;
  }

  /**
   * Records a turn that ended in an error.
   *
   * Without this, a failed turn looks like a healthy turn that simply stopped because `flush` writes only the messages that exist.
   *
   * `message` is the described error, cause chain included, because that is
   * what makes one transport fault distinguishable from another after the fact.
   */
  logTurnError(message: string, model: string): void {
    this.ensureHeader(model);
    const marker = message.match(/\s+\[forge_stall=(\{[^\n]*\})\]$/u);
    let stall: unknown;
    let visibleMessage = message;
    if (marker?.[1]) {
      try {
        stall = parseJsonValue(marker[1]);
        visibleMessage = message.slice(0, marker.index).trimEnd();
      } catch {
        // Cannot matter: a malformed marker remains part of the message rather
        // than being lost, and the turn error is still logged below.
      }
    }
    this.append({
      type: 'turn_error',
      message: visibleMessage,
      ...(stall !== undefined ? { stall } : {}),
      timestamp_ms: Date.now(),
      model,
    });
  }

  /**
   * Records a turn that was cancelled or interrupted. Like a failed turn it
   * writes no messages of its own, so without this row the file ends on the
   * prompt and reads as a turn that is still running, or never ran.
   */
  logTurnStopped(kind: 'cancelled' | 'interrupted', model: string, reason?: string): void {
    this.ensureHeader(model);
    this.append({
      type: 'turn_stopped',
      kind,
      ...(reason ? { stop_reason: reason } : {}),
      timestamp_ms: Date.now(),
      model,
    });
  }

  /** Records the terminal outcome for one provider turn or blocked admission. */
  logTurnEnd(
    outcome: ForgeTurnEndKind,
    rounds: number,
    finishReason: string | null | undefined,
    model: string,
  ): void {
    this.ensureHeader(model);
    this.append({
      type: 'turn_end',
      outcome,
      rounds,
      ...(finishReason !== undefined ? { finish_reason: finishReason } : {}),
      timestamp_ms: Date.now(),
      model,
    });
  }

  private formatToolCallsForLog(
    toolCalls: NonNullable<ChatMessage['tool_calls']>,
  ): Record<string, unknown>[] {
    return toolCalls.map((tc) => {
      let parsed: unknown;
      try {
        parsed = parseJsonValue(tc.function.arguments);
      } catch {
        parsed = undefined;
      }
      const objectArgs = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
      return {
        id: tc.id,
        name: tc.function.name,
        raw_arguments: tc.function.arguments,
        input: objectArgs ? parsed : {},
      };
    });
  }

  private extractLogContent(msg: ChatMessage): string | null {
    if (typeof msg.content === 'string') return msg.content;
    if (!Array.isArray(msg.content)) return null;
    return msg.content
      .filter((p) => p.type === 'text')
      .map((p) => ('text' in p ? p.text : ''))
      .join('\n');
  }

  private flushToolCallMessage(msg: ChatMessage, model: string): void {
    const toolCalls = msg.tool_calls;
    if (!toolCalls?.length) return;
    const toolLine: Record<string, unknown> = {
      role: msg.role,
      content: typeof msg.content === 'string' && msg.content ? msg.content : null,
      tool_calls: this.formatToolCallsForLog(toolCalls),
      timestamp_ms: Date.now(),
      model,
    };
    if (msg.reasoning) toolLine['reasoning'] = msg.reasoning;
    this.append(toolLine);
  }

  private appendRoleLogFields(
    line: Record<string, unknown>,
    msg: ChatMessage,
    toolName: string | undefined,
  ): void {
    if (msg.reasoning) line['reasoning'] = msg.reasoning;
    if (msg.role === 'assistant' && msg.nextSuggestion)
      line['next_suggestion'] = msg.nextSuggestion;
    if (msg.role === 'user') {
      if (msg.internal === true) line['internal'] = true;
      if (msg.midTurn === true) line['delivered'] = 'mid_turn';
      if (typeof msg.turnContext === 'string') line['turn_context'] = msg.turnContext;
    }
    if (msg.role === 'tool') {
      if (msg.tool_call_id) line['tool_call_id'] = msg.tool_call_id;
      if (toolName) line['name'] = toolName;
    }
  }

  private flushSingleMessage(
    msg: ChatMessage,
    model: string,
    toolNames: Map<string, string>,
  ): void {
    if (msg.role === 'system') return;
    if (msg.tool_calls?.length) {
      this.flushToolCallMessage(msg, model);
      return;
    }
    const content = this.extractLogContent(msg);
    // A turn that produced only reasoning still says why.
    if (!content && !msg.reasoning) return;
    const toolName = msg.name ?? (msg.tool_call_id ? toolNames.get(msg.tool_call_id) : undefined);
    const line: Record<string, unknown> = {
      role: msg.role,
      content: content ?? '',
      timestamp_ms: Date.now(),
      model,
    };
    this.appendRoleLogFields(line, msg, toolName);
    this.append(line);
    if (msg.role === 'tool') {
      const refusal = buildGateRefusalRow(toolName ?? '', content ?? '', this.sessionId, model);
      if (refusal) this.append({ ...refusal });
    }
  }

  flush(messages: ChatMessage[], model: string, usage?: SessionUsage): void {
    const startedAt = this.writtenCount;
    this.ensureHeader(model);

    const newMessages = messages.slice(this.writtenCount);
    // Resumed legacy transcripts can omit result names. Recover only from this
    // transcript's exact call id, never from result text or row position.
    const toolNames = new Map(
      messages
        .slice(0, this.writtenCount)
        .flatMap((message) =>
          (message.tool_calls ?? []).map((call) => [call.id, call.function.name] as const),
        ),
    );
    for (const msg of newMessages) {
      for (const call of msg.tool_calls ?? []) toolNames.set(call.id, call.function.name);
      this.writtenCount++;
      this.flushSingleMessage(msg, model, toolNames);
    }

    this.appendUsage(usage, model);
    // Written last so the value is only durable once the lines it accounts for are.
    if (this.writtenCount !== startedAt) {
      this.appendCursor({
        type: 'cursor',
        written_count: this.writtenCount,
        timestamp_ms: Date.now(),
      });
    }
  }

  /**
   * The cursor row, appended through the shared transient-contention retry
   * (EPERM/EBUSY/EACCES, the ~2.5 s budget `atomicWrite` owns) instead of the
   * plain swallow-everything append: a lost cursor row makes every reload fall
   * back to the whole-file scan in `readResumeCursor` (F1). When the budget is
   * spent the failure is logged at `error`, not `warn`, so the loss stays
   * visible (review finding 4). The retry is synchronous and creates no timer
   * or child process, so there is nothing to cancel; a persistently contended
   * append can delay this flush by up to the budget (Known limitations).
   */
  private appendCursor(row: Record<string, unknown>): void {
    try {
      retryContendedSync(
        () => fs.appendFileSync(this.filePath, JSON.stringify(row) + '\n', 'utf8'),
        this.filePath,
        `append the session cursor to ${this.filePath}`,
      );
      noteSessionLogAppended(this.filePath);
    } catch (err) {
      log.error(`[SessionLogger] session log cursor append failed: ${describeError(err)}`);
    }
  }

  /** Persist exact server usage when totals change so transcript readers need not estimate tokens.
   * Skip identical rows on idle flushes.
   */
  private appendUsage(usage: SessionUsage | undefined, model: string): void {
    if (!usage) return;
    if (usage.outputTokens <= 0 && usage.inputTokens <= 0) return;
    if (
      this.lastUsage &&
      this.lastUsage.inputTokens === usage.inputTokens &&
      this.lastUsage.outputTokens === usage.outputTokens &&
      this.lastUsage.requestCount === usage.requestCount
    ) {
      return;
    }
    this.lastUsage = { ...usage };
    this.append({
      type: 'usage',
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      model_request_count: usage.requestCount,
      // Carried on the line but deliberately not part of the change check
      // above: active time moves continuously, and gating on it would append a
      // line every flush whether or not the model did anything.
      ...(usage.activeTimeMs !== undefined ? { active_time_ms: usage.activeTimeMs } : {}),
      timestamp_ms: Date.now(),
      model,
    });
  }

  /**
   * One row of the gate ledger (`gateEventLog.ts`): a card and who answered it,
   * or the guard refusal that stopped a call. Written through the same append as
   * the turns, so a card, the refusal that replaced it, and the tool call it
   * stopped are in one file in the order they happened — which is the only way a
   * reader can tell a two-minute wait from a two-hour one.
   */
  logGate(row: GateEventRow, model: string): void {
    this.ensureHeader(model);
    this.append({ ...row, model: row.model ?? model });
  }

  private append(obj: Record<string, unknown>): void {
    try {
      fs.appendFileSync(this.filePath, JSON.stringify(obj) + '\n', 'utf8');
      noteSessionLogAppended(this.filePath);
    } catch (err) {
      // The row is gone: this append is the only record of the turn, the gate
      // card, or the usage that failed to land.
      log.warn(`[SessionLogger] session log append failed: ${describeError(err)}`);
    }
  }
}
