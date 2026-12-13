import type { RegisteredTool, ToolHandlerContext } from './ToolRegistry';
import { z } from 'zod';
import { localTimeOfDay } from '../util/localClock';
import {
  MAX_OUTPUT_CHARS,
  MAX_OUTPUT_CHARS_CEILING,
  parseExecOutputOptions,
  stripAnsi,
} from './execHelpers';
import { DEFAULT_TOOL_OUTPUT_LIMITS } from './toolOutputLimits';
import {
  backgroundExecutionManager,
  type BackgroundExecutionObservation,
} from './BackgroundExecutionManager';
import { MAX_BACKGROUND_OUTPUT_CHARS } from './backgroundOutput';
import { parseJsonValue } from '../util/jsonInput';
import { optionalNumberArg } from './toolArgs';

/** Default wait for a fresh `watch` action, and the value backoff resets to. */
const DEFAULT_MONITOR_WAIT_MS = 10_000;
/** Schema ceiling for a single wait, and therefore the backoff ceiling. */
const MAX_MONITOR_WAIT_MS = 60_000;

/** Shared `notify_on_exit` guidance for both shell variants; it lists when no notice is sent so the model does not wait for one. */
export const NOTIFY_ON_EXIT_DESCRIPTION =
  'On by default with run_in_background: true; pass false to opt out (a server you do ' +
  'not want to hear about, for example). Setting it true is an error in two cases: ' +
  'without run_in_background: true, and in a call that has no chat to notify; omitting ' +
  'it in either case is fine and arms nothing. On exit, Forge posts ' +
  'status and last output into this chat, starting a new turn if idle. For a job ' +
  'you do not need now, or a watcher script that exits when what it watches ' +
  'changes: start it, tell the user, end your turn instead of polling — but stop it ' +
  'before you finish unless keeping it running is what the user asked for. No notice ' +
  'if the window reloads, you stop the job, an `execution` call with action "watch" already ' +
  'saw it end, or the owner stopped the turn — a stopped chat is never restarted by a job ' +
  'finishing, though its jobs keep running and action "list" still shows them.';

/** The `execution` tool combines list, watch, and stop with the same headless permission; it stays serial because watch waits and stop changes state. */
export function makeExecutionTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'execution',
        description:
          'Everything you can do with a background command this VS Code window is running, ' +
          'in one tool: list shows every run in this window, from every chat (this_chat marks ' +
          'yours), with its id and status, plus jobs another window owns and jobs whose window ' +
          'reloaded (their `note` says which); watch waits for new output and returns it with the ' +
          'status; and stop interrupts a run and returns its final status. A background job ' +
          'wakes the chat on its own when it ends, so watching one does not have to hold a turn ' +
          'open. For watch: send the returned next_stdout_cursor and next_stderr_cursor back as ' +
          'stdout_cursor and stderr_cursor, and the returned suggested_next_wait_ms value as ' +
          'wait_ms; *_dropped_chars means that output is gone. A running job with no output may ' +
          'be silent: inspect its artifact, including nearby or nested .part/.tmp files, instead ' +
          'of polling rapidly.',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['list', 'watch', 'stop'],
              description:
                'What to do: list the background runs in this window, watch one for new output, or stop one.',
            },
            execution_id: {
              type: 'string',
              description:
                'ID returned by shell with run_in_background: true; a unique prefix of a retained id resolves to it. Required for watch and stop.',
            },
            wait_ms: {
              type: 'integer',
              minimum: 0,
              maximum: 60000,
              description:
                "For watch only: max wait in ms (0 to 60000, default 10000). Set it to the last result's suggested_next_wait_ms value.",
            },
            stdout_cursor: {
              type: 'integer',
              minimum: 0,
              description: 'For watch only: cursor returned as next_stdout_cursor. Default 0.',
            },
            stderr_cursor: {
              type: 'integer',
              minimum: 0,
              description: 'For watch only: cursor returned as next_stderr_cursor. Default 0.',
            },
            max_output_chars: {
              type: 'integer',
              minimum: 1,
              maximum: MAX_OUTPUT_CHARS_CEILING,
              description:
                "For watch only: maximum new characters per returned stream. Default scales with the model's context.",
            },
            output_stream: {
              type: 'string',
              enum: ['both', 'stdout', 'stderr'],
              description: 'For watch only: which new output stream to return. Default both.',
            },
          },
          required: ['action'],
          additionalProperties: false,
        },
      },
    },
    permission: 'headless',
    autoApprove: true,
    handler: async (args, context) => {
      switch (args['action']) {
        case 'list':
          return listRuns(context);
        case 'watch':
          return watchRun(args, context);
        case 'stop':
          return stopRun(args);
        default:
          throw new Error(
            `execution: action must be list, watch or stop (got ${JSON.stringify(args['action'])}).`,
          );
      }
    },
  };
}

/** The `watch` action, which is what `monitor_execution` did. */
async function watchRun(
  args: Record<string, unknown>,
  context: ToolHandlerContext | undefined,
): Promise<string> {
  const requestedWaitMs = optionalNumberArg(args, 'wait_ms', 'execution') ?? 10_000;
  if (!Number.isInteger(requestedWaitMs) || requestedWaitMs < 0) {
    throw new Error('execution: wait_ms must be a non-negative integer.');
  }
  const waitMs = Math.min(requestedWaitMs, MAX_MONITOR_WAIT_MS);
  const requested = parseExecOutputOptions(
    args,
    context?.outputLimits?.execOutputChars ?? DEFAULT_TOOL_OUTPUT_LIMITS.execOutputChars,
  );
  // Measured, not requested. The wait resolves the moment the process
  // finishes or the turn is cancelled, so echoing wait_ms back reported a
  // full-length wait for a call that returned in a fraction of it.
  const startedWaitingAt = Date.now();
  const observation = await backgroundExecutionManager.observe(
    requireExecutionId('watch', args),
    waitMs,
    optionalNumberArg(args, 'stdout_cursor', 'execution') ?? 0,
    optionalNumberArg(args, 'stderr_cursor', 'execution') ?? 0,
    context?.abortSignal,
  );
  const formatted = formatBackgroundObservation(
    observation,
    Date.now() - startedWaitingAt,
    namesOutputOptions(args) ? requested : (observation.outputOptions ?? requested),
    waitMs,
  );
  if (requestedWaitMs <= MAX_MONITOR_WAIT_MS) return formatted;
  // The string was formatted by `formatBackgroundObservation` one line above,
  // so this is an in-process round trip — still parsed as unknown and checked,
  // like every other parse.
  const checked = z.record(z.string(), z.unknown()).safeParse(parseJsonValue(formatted));
  if (!checked.success)
    throw new Error(
      `execution: the watch result was not a JSON object (${checked.error.message}).`,
    );
  checked.data['note'] = `wait_ms clamped to ${String(MAX_MONITOR_WAIT_MS)}`;
  return JSON.stringify(checked.data);
}

/**
 * The `stop` action, which is what `stop_execution` did. Stopping a job the agent
 * itself started is less risky than starting it was — gating the stop harder than
 * the start only adds friction.
 */
async function stopRun(args: Record<string, unknown>): Promise<string> {
  const id = requireExecutionId('stop', args);
  const observation = await backgroundExecutionManager.stop(id);
  // A job that had already ended answers with its own outcome, and that
  // outcome reads like a stop went wrong: `status: failed, exit_code: 1` is
  // how the job finished, not what this call did. Only an interruption
  // reports `terminated` with a null exit code, so say which one this is.
  const alreadyEnded =
    observation.status !== 'terminated'
      ? 'this job had already ended on its own (exit_code: ' +
        `${String(observation.exitCode)}); execution action "stop" did not interrupt it. Only an ` +
        'interrupted job reports status "terminated" with exit_code null.'
      : undefined;
  // The kill walks the OS process tree, and that walk has been observed to
  // miss: a stopped CI run answered `terminated` while its npm, ci-lock and
  // vitest children ran on for six more minutes and held the CI lock. The
  // claim costs little to make checkable, so name the pid and the same kill
  // in a form the agent can run itself.
  const pid = observation.pid;
  const interrupted =
    observation.status === 'terminated' && pid !== undefined
      ? `interrupted pid ${String(pid)}; its process tree was signalled as a tree. ` +
        `If the command left anything running, the same kill is yours to repeat: ` +
        `taskkill /PID ${String(pid)} /T /F on Windows, or kill -${String(pid)} to signal ` +
        'the process group.'
      : undefined;
  const note = [alreadyEnded, interrupted].find((part) => part !== undefined);
  return formatBackgroundObservation(observation, 0, {}, undefined, note);
}

/**
 * The `list` action, which is what `list_executions` did. Jobs this window did
 * not start come from the durable ledger: another window's running job, or a
 * job whose window reloaded. They are listed so the agent learns what happened
 * to them, and `note` says which of the two it is; neither is watchable or
 * stoppable from here.
 */
async function listRuns(context: ToolHandlerContext | undefined): Promise<string> {
  const executions = backgroundExecutionManager.list();
  const crossWindow = await backgroundExecutionManager.listCrossWindow();
  return JSON.stringify({
    count: executions.length + crossWindow.length,
    executions: [
      ...executions.map((execution) => ({
        execution_id: execution.id,
        this_chat:
          context?.conversationId !== undefined &&
          execution.conversationId === context.conversationId,
        command: [execution.command, ...execution.args].join(' '),
        cwd: execution.cwd,
        status: execution.status,
        pid: execution.pid,
        // ISO timestamps are UTC and read as hours-wrong against the user's
        // clock, and "how long has this been running" is the actual question
        // — so answer it directly rather than making the caller subtract.
        ran_for_ms: (execution.finishedAt ?? Date.now()) - execution.startedAt,
        started_at_utc: new Date(execution.startedAt).toISOString(),
        finished_at_utc:
          execution.finishedAt === undefined ? null : new Date(execution.finishedAt).toISOString(),
        exit_code: execution.exitCode,
      })),
      ...crossWindow.map((record) => ({
        execution_id: record.id,
        this_chat: false,
        command: [record.command, ...record.args].join(' '),
        cwd: record.cwd,
        status: record.ownerState === 'lost' ? 'lost' : 'running',
        // The window that owns the job, not the job's own pid: a foreign job is
        // not this window's to kill.
        owner_pid: record.ownerPid,
        ran_for_ms: Date.now() - record.startedAt,
        started_at_utc: new Date(record.startedAt).toISOString(),
        finished_at_utc: null,
        exit_code: null,
        note: record.note,
      })),
    ],
  });
}

/**
 * `execution_id` is required for `watch` and `stop` and meaningless for `list`,
 * and a JSON Schema `required` list is per tool, not per action, so the handler
 * says it. Both tools this merged one required it in their schemas, so refusing
 * here is the behaviour they had.
 */
function requireExecutionId(action: string, args: Record<string, unknown>): string {
  const id = args['execution_id'];
  if (typeof id !== 'string' || id.length === 0) {
    throw new Error(
      `execution: ${action} needs execution_id, the id shell returned with ` +
        'run_in_background: true. Call execution with action "list" to see the ids.',
    );
  }
  return id;
}

/** Doubles the requested wait up to 60 seconds without per-job state; using requested rather than elapsed time keeps cancellation from shortening the next poll. */
function suggestNextWaitMs(requestedWaitMs: number, sawNewOutput: boolean): number {
  if (sawNewOutput) return DEFAULT_MONITOR_WAIT_MS;
  // A zero/short wait is a deliberate status peek, not a poll that came up
  // empty — start the ladder at the default rather than doubling nothing.
  const base = Math.max(requestedWaitMs, DEFAULT_MONITOR_WAIT_MS);
  return Math.min(base * 2, MAX_MONITOR_WAIT_MS);
}

function formatBackgroundObservation(
  observation: BackgroundExecutionObservation,
  waitedMs: number,
  outputOptions: ReturnType<typeof parseExecOutputOptions>,
  requestedWaitMs?: number,
  extraNote?: string,
): string {
  const stream = outputOptions.stream ?? 'both';
  const stdout = shapeBackgroundOutput(
    observation.stdout,
    outputOptions,
    observation.stdoutStart,
    observation.stdoutEnd,
  );
  const stderr = shapeBackgroundOutput(
    observation.stderr,
    outputOptions,
    observation.stderrStart,
    observation.stderrEnd,
  );
  const ranForMs = (observation.finishedAt ?? Date.now()) - observation.startedAt;
  const result: Record<string, unknown> = {
    execution_id: observation.id,
    status: observation.status,
    exit_code: observation.exitCode,
    waited_ms: waitedMs,
    ran_for_ms: ranForMs,
    // The wall clock alongside the durations. An agent parked on a long job
    // interleaves this tool with `wait`, and durations alone give it no
    // position in time to date a progress report from -- see localClock.ts.
    local_time: localTimeOfDay(),
    next_stdout_cursor: stdout.nextCursor,
    next_stderr_cursor: stderr.nextCursor,
  };
  if (stream !== 'stderr') {
    result['stdout'] = stdout.text;
    describeStream(result, 'stdout', stdout.nextCursor, observation.stdoutEnd, observation);
  }
  if (stream !== 'stdout') {
    result['stderr'] = stderr.text;
    describeStream(result, 'stderr', stderr.nextCursor, observation.stderrEnd, observation);
  }
  if (observation.error !== undefined) result['error'] = observation.error;
  if (outputOptions.maxCharsClamped) {
    result['note'] =
      `max_output_chars clamped to ${String(outputOptions.maxChars)} for this model's context.`;
  }
  // The whole result is JSON, so anything the caller wants the agent to read goes
  // in as a field: text concatenated after the closing brace breaks the next
  // `JSON.parse` (a test that parsed the stop result started failing on it).
  if (extraNote !== undefined) {
    const existing = typeof result['note'] === 'string' ? `${result['note']} ` : '';
    result['note'] = `${existing}${extraNote}`;
  }
  if (requestedWaitMs !== undefined && observation.status === 'running') {
    const sawNewOutput =
      stdout.nextCursor > observation.stdoutStart || stderr.nextCursor > observation.stderrStart;
    const suggested = suggestNextWaitMs(requestedWaitMs, sawNewOutput);
    result['suggested_next_wait_ms'] = suggested;
    // Only once the ladder has actually left the default — saying this on every
    // poll of a chatty job is noise, and the advice only applies to a silent one.
    if (!sawNewOutput && suggested > DEFAULT_MONITOR_WAIT_MS) {
      result['silence_note'] =
        'No new output while still running. Silence is not evidence the job is stuck — many ' +
        'programs draw progress with a carriage return, which never reaches a pipe. ' +
        `Pass ${String(suggested)} as wait_ms on your next call, and check progress ` +
        'by listing the destination directory recursively and watching a file GROW: downloads ' +
        'and archives write to a .part / .incomplete / .tmp file below the destination, not to ' +
        'the final path.';
    }
  }
  return JSON.stringify(result);
}

/**
 * One boolean used to mean two unrelated things: "this call was capped, ask
 * again" and "these characters are gone for good". An agent reading
 * `truncated: true` could not tell which, and the one that hit it in practice
 * concluded the cursor API was broken and stopped using it. Report them
 * separately, and when output really was lost, say how much and what to do.
 */
function describeStream(
  result: Record<string, unknown>,
  name: 'stdout' | 'stderr',
  nextCursor: number,
  end: number,
  observation: BackgroundExecutionObservation,
): void {
  const oldest = name === 'stdout' ? observation.stdoutOldest : observation.stderrOldest;
  const dropped = name === 'stdout' ? observation.stdoutDropped : observation.stderrDropped;
  result[`${name}_more_available`] = nextCursor < end;
  result[`${name}_oldest_available_cursor`] = oldest;
  if (dropped > 0) {
    result[`${name}_dropped_chars`] = dropped;
    result[`${name}_note`] =
      `${String(dropped)} characters before your cursor were discarded by the ` +
      `${String(MAX_BACKGROUND_OUTPUT_CHARS)}-character retention cap and cannot be recovered; ` +
      `reading resumed at ${String(oldest)}. Redirect the command's output to a file if you need ` +
      `it from the beginning.`;
  }
}

/**
 * Offset one past the end of the first `headLines` lines, terminator INCLUDED
 * (pinned convention, review finding 1, 2026-12-13): the cursor returned from
 * a `head_lines` read then points past the shown bytes, so resuming returns
 * exactly the next line with no leading delimiter. A lone `\r` is never a
 * boundary, matching `splitLines`, so CR-only output is untouched.
 */
export function headPrefixEnd(text: string, headLines: number): number {
  let index = 0;
  for (let line = 0; line < headLines; line++) {
    const newline = text.indexOf('\n', index);
    // Fewer lines than asked: the prefix is the whole text (and a `\r` before
    // the final `\n` is inside it, so both terminators end at `newline + 1`).
    if (newline === -1) return text.length;
    index = newline + 1;
  }
  return index;
}

/** Caps the raw stream before ANSI stripping so resume cursors stay in buffer coordinates; `tail_lines` consumes the stream and returns its terminal cursor. Exported so the cursor-convention regression test can call it directly. */
export function shapeBackgroundOutput(
  text: string,
  options: ReturnType<typeof parseExecOutputOptions>,
  start: number,
  end: number,
): { text: string; truncated: boolean; nextCursor: number } {
  const limit = options.maxChars ?? MAX_OUTPUT_CHARS;

  if (options.tailLines !== undefined) {
    const normalized = stripAnsi(text);
    const lines = splitLines(normalized);
    const selected = lines.slice(-options.tailLines);
    const shaped = selected.join('\n');
    return {
      text: shaped.slice(-limit),
      truncated: shaped.length > limit || selected.length < lines.length,
      nextCursor: end,
    };
  }

  // Offset-preserving prefix: rebuilding via splitLines collapsed CRLF to LF
  // and dropped the last terminator, so the cursor drifted one character back
  // per shown line (F2). `headPrefixEnd` keeps the raw bytes, terminators
  // included, so `nextCursor` matches the buffer for LF, CRLF and lone CR.
  const raw =
    options.headLines !== undefined ? text.slice(0, headPrefixEnd(text, options.headLines)) : text;
  const consumed = raw.slice(0, limit);
  return {
    text: stripAnsi(consumed),
    truncated: consumed.length < text.length,
    nextCursor: start + consumed.length,
  };
}

/** True when a monitor call shapes its own output instead of inheriting the start's. */
function namesOutputOptions(args: Record<string, unknown>): boolean {
  return ['head_lines', 'tail_lines', 'max_output_chars', 'output_stream'].some(
    (key) => args[key] !== undefined,
  );
}

function splitLines(text: string): string[] {
  return text.endsWith('\n') ? text.slice(0, -1).split(/\r?\n/u) : text.split(/\r?\n/u);
}
