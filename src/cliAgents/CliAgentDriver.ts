import * as readline from 'readline';
import type { ChildProcess } from 'node:child_process';
import { getLogger } from '../util/logger';
import { getCliAdapter } from './adapters/index';
import { spawnCliProcess, terminateProcessTree, waitForCliProcessExit } from './cliProcess';
import type { CliAgentEvent, CliAgentName, CliAgentRunResult, CliParseContext } from './types';
import { logDetachedRejection } from '../util/detachedPromise';

const log = getLogger();

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/** Characters of CLI stderr a failed run keeps and reports. The single cap for
 *  every CLI-agent path — this driver and both warm chat sessions — so a
 *  verbose CLI cannot grow the retained tail without bound. */
const STDERR_TAIL_CHARS = 4000;

/** Drains a child's stderr into a bounded tail.
 *  A pipe nobody reads fills the OS buffer and stalls the writer, so every
 *  path that spawns a CLI has to consume stderr even when only the last few
 *  kilobytes are worth reporting. `sink` is the driver's live pass-through to
 *  its caller; the warm sessions pass none. Only the last STDERR_TAIL_CHARS
 *  characters survive. */
export function collectStderrTail(
  child: ChildProcess,
  sink?: (text: string) => void,
): { readonly tail: () => string } {
  let buffered = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    buffered = (buffered + chunk).slice(-STDERR_TAIL_CHARS);
    sink?.(chunk);
  });
  return { tail: () => buffered };
}

export interface CliAgentRunOptions {
  cliName: CliAgentName;
  /** Resolved executable (see resolveCliExecutable) — this driver never resolves PATH itself. */
  executable: string;
  /** Extra argv tokens spawned before the adapter-built CLI args. Test-only
   *  hook so fixtures can front-load e.g. `[fixturePath]` when `executable`
   *  is `process.execPath` — production callers never set this. */
  argsPrefix?: string[];
  task: string;
  sessionId?: string;
  createSessionId?: string;
  sessionTitle?: string;
  model?: string;
  effort?: string;
  /** Conversation store to run against (`agy --app_data_dir <name>`); forwarded
   *  to the adapter, which decides what to do with it. Antigravity only. */
  appDataDir?: string;
  cwd: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: CliAgentEvent) => void;
  /** Raw protocol capture for headless integrations; the adapter still owns parsing. */
  onStdoutLine?: (line: string) => void;
  onStderr?: (text: string) => void;
  onSessionId?: (sessionId: string) => void;
  onSpawned?: () => void;
}

/**
 * Spawns a configured CLI (claude/codex) as a full-rights external agent for
 * one task, streams its parsed progress, and returns the final result. Forge
 * injects no tools here — the CLI runs its own agentic loop with its own
 * tools; this driver only relays stdout/exit status.
 * Single owner of the CLI-agent spawn/parse/cancel/timeout lifecycle
 * (docs/plans/CONFIG_OVERHAUL_PLAN.md §4 step 7).
 */
export class CliAgentDriver {
  async run(options: CliAgentRunOptions): Promise<CliAgentRunResult> {
    const adapter = getCliAdapter(options.cliName);
    let finalText: string | undefined;
    let errorText: string | undefined;
    let sessionId: string | undefined = options.sessionId ?? options.createSessionId;
    let protocolError: string | undefined;

    const ctx: CliParseContext = {
      emitText: (text) => options.onEvent?.({ kind: 'text', text }),
      emitStatus: (text) => options.onEvent?.({ kind: 'status', text }),
      setFinal: (text) => {
        finalText = text;
      },
      appendFinal: (text) => {
        finalText = finalText ? `${finalText}\n${text}` : text;
      },
      setError: (text) => {
        errorText = text;
      },
      setSessionId: (value) => {
        sessionId = value;
        options.onSessionId?.(value);
      },
      // A one-shot run has no stored id to drop: nothing carries a flag out of
      // `toRunResult` (`askAgentRuntime.ts`), and no one-shot adapter calls
      // this. Phase 2's IDE route re-matches the CLI's own text with
      // `isAntigravityConversationNotFound` instead.
      markSessionGone: () => undefined,
    };

    const args = buildCliArgs(adapter, options);

    const child = await spawnCliProcess({
      executable: options.executable,
      args,
      cwd: options.cwd,
      ...(adapter.spawnEnv ? { env: adapter.spawnEnv } : {}),
    });
    options.onSpawned?.();
    const stderr = collectStderrTail(child, (text) => options.onStderr?.(text));

    const rl = child.stdout
      ? readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
      : undefined;
    rl?.on('line', (line) => {
      options.onStdoutLine?.(line);
      try {
        adapter.handleLine(line, ctx);
      } catch (error) {
        protocolError = error instanceof Error ? error.message : String(error);
        logDetachedRejection(
          terminateProcessTree(child),
          'cliAgents: terminate the CLI process tree',
        );
      }
    });

    let timedOut = false;
    let cancelled = false;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(() => {
      timedOut = true;
      logDetachedRejection(
        terminateProcessTree(child),
        'cliAgents: terminate the CLI process tree',
      );
    }, timeoutMs);

    const onAbort = (): void => {
      cancelled = true;
      logDetachedRejection(
        terminateProcessTree(child),
        'cliAgents: terminate the CLI process tree',
      );
    };
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });

    const exit = await waitForCliProcessExit(child);
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    rl?.close();

    const stderrTail = stderr.tail();
    return logRunOutcome(
      options.cliName,
      resolveRunOutcome({
        cliName: options.cliName,
        timeoutMs,
        exit,
        cancelled,
        timedOut,
        finalText,
        errorText,
        protocolError,
        stderrTail,
        sessionId,
      }),
    );
  }
}

function buildCliArgs(
  adapter: ReturnType<typeof getCliAdapter>,
  options: CliAgentRunOptions,
): string[] {
  return [
    ...(options.argsPrefix ?? []),
    ...adapter.buildArgs(options.task, {
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.createSessionId ? { createSessionId: options.createSessionId } : {}),
      ...(options.sessionTitle ? { sessionTitle: options.sessionTitle } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
      ...(options.appDataDir ? { appDataDir: options.appDataDir } : {}),
    }),
  ];
}

// Every terminal outcome is logged. Delegation used to fail in total silence:
// two consecutive failures left no output-channel line and no coordination
// event, so diagnosing them meant reading the model's private reasoning out
// of state.vscdb. A delegate that cannot run must say so out loud.
function logRunOutcome(cliName: CliAgentName, result: CliAgentRunResult): CliAgentRunResult {
  if (result.status === 'completed') {
    log.info(`[cli-agent] ${cliName} completed`);
  } else {
    log.warn(`[cli-agent] ${cliName} ${result.status}: ${result.error ?? 'no detail'}`);
  }
  return result;
}

interface CliRunOutcomeInput {
  cliName: CliAgentName;
  timeoutMs: number;
  exit: { code: number | null; error?: Error };
  cancelled: boolean;
  timedOut: boolean;
  finalText: string | undefined;
  errorText: string | undefined;
  protocolError: string | undefined;
  stderrTail: string;
  sessionId: string | undefined;
}

function resolveRunOutcome(input: CliRunOutcomeInput): CliAgentRunResult {
  const {
    cliName,
    timeoutMs,
    exit,
    cancelled,
    timedOut,
    finalText,
    errorText,
    protocolError,
    stderrTail,
    sessionId,
  } = input;
  const session = sessionId ? { sessionId } : {};
  if (exit.error) {
    return {
      status: 'failed',
      finalText: '',
      error: `${cliName} CLI failed to start: ${exit.error.message}`,
      ...session,
    };
  }
  if (cancelled) {
    return { status: 'cancelled', finalText: finalText ?? '', error: 'Cancelled.', ...session };
  }
  if (timedOut) {
    return {
      status: 'timed_out',
      finalText: finalText ?? '',
      error: `${cliName} CLI exceeded ${timeoutMs}ms timeout.`,
      ...session,
    };
  }
  if (errorText) {
    return { status: 'failed', finalText: finalText ?? '', error: errorText, ...session };
  }
  if (protocolError) {
    return {
      status: 'failed',
      finalText: finalText ?? '',
      error: `${cliName} CLI emitted an invalid protocol message: ${protocolError}`,
      ...session,
    };
  }
  if (exit.code !== 0) {
    return {
      status: 'failed',
      finalText: finalText ?? '',
      error: `${cliName} CLI exited with code ${exit.code ?? '?'}${stderrTail ? `: ${stderrTail}` : ''}`,
      ...session,
    };
  }
  return { status: 'completed', finalText: finalText ?? '', ...session };
}
