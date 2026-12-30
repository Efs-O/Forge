import * as readline from 'readline';
import { randomUUID } from 'crypto';
import type { ChildProcess } from 'node:child_process';
import { getStreamJsonProtocol } from './adapters/index';
import { collectStderrTail } from './CliAgentDriver';
import { spawnCliProcess, terminateProcessTree, waitForCliProcessExit } from './cliProcess';
import { cliProcessFailureLine, waitForCliSpawn } from './cliStartFailure';
import { getLogger } from '../util/logger';
import type {
  CliAgentEvent,
  CliAgentName,
  CliAgentRunResult,
  CliParseContext,
  StreamJsonProtocol,
} from './types';
import { logDetachedRejection } from '../util/detachedPromise';

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const log = getLogger();

export type CliAgentSessionState = 'starting' | 'idle' | 'running' | 'disposed';

export interface CliAgentSessionOptions {
  /** Which CLI this session speaks. Required: it decides the protocol the
   *  session builds, and there is no hidden default. `codex` appears here only
   *  because `CodexAppServerSession` shares this options type;
   *  `CliAgentSession` refuses it. */
  cliName: Exclude<CliAgentName, 'copilot'>;
  executable: string;
  argsPrefix?: string[];
  cwd: string;
  model?: string;
  /** Codex only: `agent_bus.codex_effort`, forwarded to `codexAppServerArgs`. */
  effort?: string;
  confirmedSessionId?: string;
  timeoutMs?: number;
}

export interface CliAgentSessionSendOptions {
  signal?: AbortSignal;
  onEvent?: (event: CliAgentEvent) => void;
}

interface ActiveTurn {
  resolve(result: CliAgentRunResult): void;
  finalText?: string;
  errorText?: string;
  observedSessionId?: string;
  /** Set by the protocol through `markSessionGone()`: the conversation this
   *  turn resumed no longer exists, so the stored id and this process go with
   *  it. */
  sessionGone?: boolean;
  cancelled: boolean;
  timedOut: boolean;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort(): void;
  onEvent?: (event: CliAgentEvent) => void;
}

/**
 * One warm stream-json process owned by one conversation/model registry entry.
 * The process lifecycle — the spawn gate, cancel, timeout, exit watcher, and
 * keeping the session id after a stop — is the same whatever CLI sits at the
 * other end of the pipe. Everything that belongs to one CLI (its argv, its
 * child environment, the shape of a user message, its parser) comes from the
 * `StreamJsonProtocol` this session builds from its required `cliName`.
 */
export class CliAgentSession {
  private currentState: CliAgentSessionState = 'starting';
  private child: ChildProcess | undefined;
  private lines: readline.Interface | undefined;
  private active: ActiveTurn | undefined;
  private confirmedId: string | undefined;
  /** The start-failure message. Failure reporting prefers it over any write or
   *  protocol error, because those are consequences of the same missing
   *  program; cleared whenever a new process starts. */
  private startError: string | undefined;
  /** The current child's start outcome, created once with the process and
   *  awaited by every send. `spawn` is reported once, so a later send cannot
   *  attach fresh listeners and wait for it again. */
  private spawnGate: Promise<string | undefined> | undefined;
  /** The start currently in flight. The registry read inside a cold start is
   *  awaited before the child exists, so a second send in that window shares
   *  this start instead of spawning a second process. */
  private startInFlight: Promise<ChildProcess> | undefined;
  /** Children whose termination we asked for (timeout, cancel, dispose, a
   *  protocol failure). The exit such a kill causes is the consequence of our
   *  own stop, not a CLI failure, so it must not add a second channel line to
   *  the message the turn already reports. */
  private readonly terminatedByUs = new WeakSet<ChildProcess>();
  /** The CLI-specific half of this run: argv, environment, user-message shape
   *  and parser, built once from `options.cliName`. */
  private readonly protocol: StreamJsonProtocol;

  constructor(private readonly options: CliAgentSessionOptions) {
    this.confirmedId = options.confirmedSessionId;
    this.protocol = getStreamJsonProtocol(options.cliName);
  }

  get state(): CliAgentSessionState {
    return this.currentState;
  }

  /** A method, not a comparison on `currentState` inline: TypeScript keeps a
   *  property's narrowing across the awaits in the cold start, so a direct
   *  check after the first one would read as impossible. */
  private isDisposed(): boolean {
    return this.currentState === 'disposed';
  }

  get confirmedSessionId(): string | undefined {
    return this.confirmedId;
  }

  async send(task: string, options: CliAgentSessionSendOptions = {}): Promise<CliAgentRunResult> {
    if (this.currentState === 'disposed') throw new Error('CLI agent session is disposed.');
    if (this.active) throw new Error('CLI agent session already has an active turn.');
    // An already-aborted send never starts a process: the cold start below is
    // the expensive part, and the turn would be cancelled the moment it began.
    if (!this.child && options.signal?.aborted)
      return { status: 'cancelled', finalText: '', error: 'Cancelled.' };
    const child = this.child ?? (await this.startProcess());
    // The cold start awaits the registry read and the spawn before the child is
    // usable. A second send that entered during that window resumes after the
    // send above has reserved its turn slot, and is refused here rather than
    // overwriting it. A dispose during the start is refused here too.
    if (this.isDisposed()) throw new Error('CLI agent session is disposed.');
    if (this.active) throw new Error('CLI agent session already has an active turn.');
    // startProcess() creates the gate together with the child, so it is set
    // whenever there is a child to write to.
    const gate = this.spawnGate;
    if (!child?.stdin?.writable || !gate) {
      const message = `${this.protocol.label} CLI stdin is unavailable.`;
      await this.handleTransportFailure(message);
      return { status: 'failed', finalText: '', error: message };
    }

    this.currentState = 'running';
    return new Promise<CliAgentRunResult>((resolve) => {
      const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const onAbort = (): void => {
        if (!this.active) return;
        this.active.cancelled = true;
        logDetachedRejection(this.stopActiveProcess(), 'cliAgents: stop the active CLI process');
      };
      const turn: ActiveTurn = {
        resolve,
        cancelled: false,
        timedOut: false,
        timer: setTimeout(() => {
          if (!this.active) return;
          this.active.timedOut = true;
          logDetachedRejection(this.stopActiveProcess(), 'cliAgents: stop the active CLI process');
        }, timeoutMs),
        ...(options.signal ? { signal: options.signal } : {}),
        onAbort,
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      };
      this.active = turn;
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener('abort', onAbort, { once: true });
      // The turn slot is reserved above, before this await, so a second send in
      // the same tick still sees `this.active` and is refused rather than
      // starting a second process or overwriting this turn.
      logDetachedRejection(
        this.writeWhenSpawned(turn, child, gate, task),
        'cliAgents: write the turn once the CLI spawns',
      );
    });
  }

  /** Writes the user message only once the child has reported `spawn`, so a
   *  missing executable produces the start failure and the write that would
   *  have reported `write EPIPE` never happens. The process-exit watcher owns
   *  the stop, the termination and the channel line, so this path adds no
   *  second terminate. */
  private async writeWhenSpawned(
    turn: ActiveTurn,
    child: ChildProcess,
    gate: Promise<string | undefined>,
    task: string,
  ): Promise<void> {
    const failure = await gate;
    if (this.active !== turn) return; // cancelled or stopped while the child was starting
    if (failure) return; // the exit watcher reports it; there is nothing to write
    if (!child.stdin?.writable) {
      logDetachedRejection(
        this.handleTransportFailure(`${this.protocol.label} CLI stdin is unavailable.`),
        'cliAgents: report a CLI transport failure',
      );
      return;
    }
    child.stdin.write(`${this.protocol.encodeUserMessage(task)}\n`, (error) => {
      if (error)
        logDetachedRejection(
          this.handleTransportFailure(`${this.protocol.label} CLI write failed: ${error.message}`),
          'cliAgents: report a CLI write failure',
        );
    });
  }

  async dispose(): Promise<void> {
    if (this.currentState === 'disposed') return;
    this.currentState = 'disposed';
    await this.stopActiveProcess('CLI agent session disposed.');
  }

  /** The child, or the start in flight: two sends during the registry read
   *  share one process. Cleared when the start settles, so a failed start is
   *  retried by the next send, as the synchronous start always was. */
  private startProcess(): Promise<ChildProcess> {
    if (this.startInFlight) return this.startInFlight;
    this.currentState = 'starting';
    this.startError = undefined;
    const inFlight = this.spawnAndWire().finally(() => {
      if (this.startInFlight === inFlight) this.startInFlight = undefined;
    });
    this.startInFlight = inFlight;
    return inFlight;
  }

  private async spawnAndWire(): Promise<ChildProcess> {
    const requestedId = this.confirmedId ?? randomUUID();
    const args = [
      ...(this.options.argsPrefix ?? []),
      ...this.protocol.buildArgs({
        ...(this.confirmedId ? { confirmedId: this.confirmedId } : {}),
        requestedId,
        ...(this.options.model ? { model: this.options.model } : {}),
      }),
    ];
    const child = await spawnCliProcess({
      executable: this.options.executable,
      args,
      cwd: this.options.cwd,
      env: this.protocol.env,
      stdin: 'pipe',
    });
    // dispose() ran while the spawn was pending: it found no child to stop, so
    // the child that just appeared is stopped here and the start is refused.
    // Nothing else is wired to the child yet, so a spawn error needs its
    // listener now, or it would reach the host as an uncaught error.
    if (this.isDisposed()) {
      child.on('error', () => undefined);
      await terminateProcessTree(child);
      throw new Error('CLI agent session is disposed.');
    }
    this.child = child;
    // Created with the process, not per send: `spawn` is reported once, so a
    // warm session's next send awaits this same promise and is answered at
    // once instead of waiting for an event that already happened.
    this.spawnGate = waitForCliSpawn(
      child,
      this.protocol.label,
      this.options.executable,
      (message) => {
        this.startError = message;
      },
    );
    // A pipe we write to needs an error handler: writing to a stdin whose
    // reader has already gone makes the stream emit `error`, and with no
    // listener that becomes an uncaught exception. The write callback reports
    // the same failure, so this only absorbs its duplicate.
    child.stdin?.on('error', () => undefined);
    this.lines = child.stdout
      ? readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
      : undefined;
    this.lines?.on('line', (line) => this.handleLine(line));
    // Nothing read stderr before this, so a chatty CLI could fill the OS pipe
    // buffer and stall writing to it, and none of it survived to be logged.
    const stderr = collectStderrTail(child);
    logDetachedRejection(
      waitForCliProcessExit(child).then((exit) => {
        if (this.child !== child) return;
        const label = this.protocol.label;
        const detail = exit.error
          ? `${label} CLI transport failed: ${exit.error.message}`
          : `${label} CLI exited with code ${exit.code ?? '?'}.`;
        // Exactly one channel line per failed process, and only for a failure the
        // CLI caused itself: a child we killed on timeout, cancel or dispose
        // already has its own message, and a clean exit is no failure at all.
        if (!this.terminatedByUs.has(child) && (exit.error || exit.code !== 0)) {
          log.warn(
            cliProcessFailureLine(
              this.protocol.logName,
              detail,
              this.options.executable,
              exit,
              child.signalCode,
              stderr.tail(),
            ),
          );
        }
        logDetachedRejection(
          this.handleTransportFailure(detail),
          'cliAgents: report a CLI transport failure',
        );
      }),
      'cliAgents: watch the CLI process exit',
    );
    // Nothing above awaits, so the session cannot have been disposed since the
    // check after the spawn; the guard keeps 'disposed' from being overwritten.
    if (!this.isDisposed()) this.currentState = 'idle';
    return child;
  }

  private handleLine(line: string): void {
    const turn = this.active;
    if (!turn) return;
    const ctx: CliParseContext = {
      emitText: (text) => turn.onEvent?.({ kind: 'text', text }),
      emitStatus: (text) => turn.onEvent?.({ kind: 'status', text }),
      setFinal: (text) => {
        turn.finalText = text;
        this.finishTurn('completed');
      },
      appendFinal: (text) => {
        turn.finalText = turn.finalText ? `${turn.finalText}\n${text}` : text;
      },
      setError: (text) => {
        turn.errorText = text;
        this.finishTurn('failed');
      },
      setSessionId: (sessionId) => {
        turn.observedSessionId = sessionId;
      },
      markSessionGone: () => {
        // The protocol must reach this before `setError`, which finishes the
        // turn and resolves the result at once.
        turn.sessionGone = true;
      },
    };
    try {
      this.protocol.handleLine(line, ctx);
    } catch (error) {
      logDetachedRejection(
        this.handleTransportFailure(
          `${this.protocol.label} CLI protocol failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
        'cliAgents: report a CLI transport failure',
      );
    }
  }

  private finishTurn(status: 'completed' | 'failed'): void {
    const turn = this.active;
    if (!turn) return;
    this.clearTurn(turn);
    if (status === 'completed' && turn.observedSessionId) {
      this.confirmedId = turn.observedSessionId;
    }
    if (turn.sessionGone) {
      // The stored id is dead. Clear it before the result is built, so the
      // result carries no `sessionId` and `CliTurn` cannot write the gone id
      // back into the conversation; then drop the process that was resumed
      // with it.
      this.confirmedId = undefined;
      this.dropGoneChild();
    }
    this.currentState = 'idle';
    turn.resolve({
      status,
      finalText: turn.finalText ?? '',
      ...(turn.errorText ? { error: turn.errorText } : {}),
      ...(this.confirmedId ? { sessionId: this.confirmedId } : {}),
      ...(turn.sessionGone ? { sessionGone: true } : {}),
    });
  }

  /** Forget the child spawned with the dead `--resume`, synchronously, and stop
   *  it in the background. The fields go first: `stopActiveProcess` clears
   *  `this.child` only after `terminateProcessTree` has waited for the exit
   *  (about 0.4 s in probe P6, longer when it escalates to `taskkill`), and in
   *  that window the next `send()` would write to the dying process. Marking
   *  the child ours keeps its own code-1 exit from adding a channel line
   *  beside the error the turn already reports. */
  private dropGoneChild(): void {
    const child = this.child;
    const lines = this.lines;
    this.child = undefined;
    this.spawnGate = undefined;
    this.lines = undefined;
    lines?.close();
    if (!child) return;
    this.terminatedByUs.add(child);
    logDetachedRejection(terminateProcessTree(child), 'cliAgents: drop a dead CLI process');
  }

  private async stopActiveProcess(error = 'Cancelled.'): Promise<void> {
    // Captured before the await: a timeout and the dying child's exit event
    // each start a stop, and the caller may send the next turn in between.
    // The later stop must not close that turn's reader or resolve it.
    const { child, lines, active: turn } = this;
    if (child) {
      // Recorded before the await, so the exit this termination causes is
      // recognised as ours and writes no channel line.
      this.terminatedByUs.add(child);
      await terminateProcessTree(child);
    }
    if (this.child === child) {
      this.child = undefined;
      this.spawnGate = undefined;
    }
    if (this.lines === lines) this.lines = undefined;
    lines?.close();
    if (!turn || this.active !== turn) return;
    this.clearTurn(turn);
    if (this.currentState !== 'disposed') this.currentState = 'idle';
    // Retain the session id even though the turn did not complete. The CLI
    // reports it in its init message, long before any timeout, and dropping it
    // here forced the next attempt to start a cold process — re-paying the
    // system prompt, tool schemas and CLAUDE.md as a prompt-cache miss. Keeping
    // it lets the next send() spawn with `--resume` and rejoin the transcript.
    // A dead id is a different case and goes in `finishTurn`.
    if (turn.observedSessionId) this.confirmedId = turn.observedSessionId;
    const status = turn.timedOut ? 'timed_out' : turn.cancelled ? 'cancelled' : 'failed';
    // A process that never started outranks every later message: the write
    // error, the protocol error and the exit message are all consequences of
    // the same missing program, and until now whichever handler ran first
    // decided which one the user saw.
    const reported = status === 'failed' ? (this.startError ?? error) : error;
    turn.resolve({
      status,
      finalText: turn.finalText ?? '',
      error: turn.timedOut
        ? `${this.protocol.label} CLI exceeded ${this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms timeout.`
        : reported,
      ...(this.confirmedId ? { sessionId: this.confirmedId } : {}),
    });
  }

  private async handleTransportFailure(error: string): Promise<void> {
    await this.stopActiveProcess(error);
  }

  private clearTurn(turn: ActiveTurn): void {
    clearTimeout(turn.timer);
    turn.signal?.removeEventListener('abort', turn.onAbort);
    if (this.active === turn) this.active = undefined;
  }
}
