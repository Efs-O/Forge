import * as readline from 'readline';
import type { ChildProcess } from 'child_process';
import { spawnCliProcess, terminateProcessTree, waitForCliProcessExit } from './cliProcess';
import { decideCodexApproval } from './CodexApprovalPolicy';
import type {
  CliAgentSessionOptions,
  CliAgentSessionSendOptions,
  CliAgentSessionState,
} from './CliAgentSession';
import { cliProcessFailureLine, waitForCliSpawn } from './cliStartFailure';
import { collectStderrTail } from './CliAgentDriver';
import { getLogger } from '../util/logger';
import type { CliAgentRunResult } from './types';
import { JsonRpcPending, routeJsonRpcLine } from './jsonRpcStdio';
import {
  codexAppServerArgs,
  codexThreadResumeParams,
  codexThreadStartParams,
} from './codexAppServerArgs';
import {
  appendAgentText,
  captureCompletedAgentMessage,
  captureTerminalTurnMessages,
  type ActiveTurn,
} from './codexTurnText';
import { logDetachedRejection } from '../util/detachedPromise';
import { isJsonObject } from '../util/jsonInput';

const log = getLogger();

/** Warm Codex `app-server --stdio` JSON-RPC session. */
export class CodexAppServerSession {
  private currentState: CliAgentSessionState = 'starting';
  private child: ChildProcess | undefined;
  private input: readline.Interface | undefined;
  private active: ActiveTurn | undefined;
  private threadId: string | undefined;
  private readonly pending = new JsonRpcPending();
  private startPromise: Promise<void> | undefined;
  /** The start-failure message. `stop()` prefers it over any write or protocol
   *  error, because those are consequences of the same missing program; it is
   *  cleared whenever a new app-server starts. */
  private startError: string | undefined;

  constructor(private readonly options: CliAgentSessionOptions) {
    this.threadId = options.confirmedSessionId;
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
    return this.threadId;
  }

  /** The child process pid, when the app-server is running (ownership records). */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  async send(task: string, options: CliAgentSessionSendOptions = {}): Promise<CliAgentRunResult> {
    if (this.currentState === 'disposed') throw new Error('CLI agent session is disposed.');
    if (this.active) throw new Error('CLI agent session already has an active turn.');
    // Reserve the active slot before the cold-start await. Without this,
    // concurrent first sends both pass the check while initialize/thread-start
    // is in flight and then issue two turn/start requests on one thread.
    const placeholder: ActiveTurn = {
      text: '',
      agentMessageText: new Map(),
      sawCommandExecution: false,
      interrupted: false,
      interruptSent: false,
      resolve: () => undefined,
      onAbort: () => undefined,
    };
    this.active = placeholder;
    try {
      await this.ensureStarted(options.signal);
    } catch (err) {
      if (this.active === placeholder) this.active = undefined;
      // The abort arrived during the cold start, so no turn of Codex's ever
      // began: that is the outcome Stop produces for a turn that did, and
      // reporting it as `cancelled` rather than rethrowing is what lets the
      // calling turn unwind. `send()` used to await the start with no abort
      // listener at all — `ensureStarted()` took no signal, and the listener
      // was only attached afterwards — so an app-server that never answered
      // `initialize` held the caller open for as long as it lived (audit F5).
      if (options.signal?.aborted)
        return { status: 'cancelled', finalText: '', error: 'Cancelled.' };
      throw err;
    }
    this.currentState = 'running';
    return new Promise<CliAgentRunResult>((resolve) => {
      const onAbort = (): void => {
        if (!this.active) return;
        this.active.interrupted = true;
        this.sendInterrupt(this.active);
      };
      const active: ActiveTurn = {
        text: '',
        agentMessageText: new Map(),
        sawCommandExecution: false,
        interrupted: placeholder.interrupted,
        interruptSent: false,
        resolve,
        ...(options.signal ? { signal: options.signal } : {}),
        onAbort,
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      };
      this.active = active;
      if (options.signal?.aborted) onAbort();
      else options.signal?.addEventListener('abort', onAbort, { once: true });
      void this.request('turn/start', {
        threadId: this.threadId,
        input: [{ type: 'text', text: task, text_elements: [] }],
      })
        .then((result) => {
          if (this.active === active) this.captureTurnId(result);
        })
        .catch((error) => this.failProtocol(error.message));
    });
  }

  async dispose(): Promise<void> {
    if (this.currentState === 'disposed') return;
    this.currentState = 'disposed';
    await this.stop('CLI agent session disposed.');
  }

  /** Start and initialize once so callers learn resume status before first send.
   * Refuse after disposal; aborting `signal` terminates a child stuck awaiting its first reply.
   */
  async ensureStarted(signal?: AbortSignal): Promise<void> {
    if (this.currentState === 'disposed') throw new Error('CLI agent session is disposed.');
    if (!this.startPromise) this.startPromise = this.start();
    const start = this.startPromise;
    if (!signal) {
      await start;
      return;
    }
    let onAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const cancelStart = (): void => {
          // End the start, do not merely stop waiting for it: a caller that
          // gives up while the child keeps running leaves an app-server nobody
          // owns. `stop()` terminates it and fails the requests it was waiting
          // on, so the start itself unwinds.
          logDetachedRejection(
            this.stop('Codex app-server start was cancelled.'),
            'cliAgents: stop the Codex app-server',
          );
          reject(new Error('Cancelled.'));
        };
        if (signal.aborted) {
          cancelStart();
          return;
        }
        onAbort = cancelStart;
        signal.addEventListener('abort', onAbort, { once: true });
        start.then(
          () => resolve(),
          (error: unknown) => reject(error instanceof Error ? error : new Error(String(error))),
        );
      });
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  private async start(): Promise<void> {
    const child = await spawnCliProcess({
      executable: this.options.executable,
      args: codexAppServerArgs(this.options),
      cwd: this.options.cwd,
      stdin: 'pipe',
    });
    // dispose() ran while the app-server was spawning: it found no child to
    // stop, so this one is stopped here and the start is refused, rather than
    // left running with nothing that owns it.
    if (this.isDisposed()) {
      child.on('error', () => undefined);
      await terminateProcessTree(child);
      throw new Error('CLI agent session is disposed.');
    }
    this.child = child;
    this.startError = undefined;
    this.input = child.stdout
      ? readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
      : undefined;
    this.input?.on('line', (line) => this.handleLine(line));
    // Nothing read stderr before this, so a chatty app-server could fill the OS
    // pipe buffer and stall, and none of it survived to be logged.
    const stderr = collectStderrTail(child);
    logDetachedRejection(
      waitForCliProcessExit(child).then((exit) => {
        if (this.child !== child) return;
        const detail = exit.error
          ? `Codex app-server transport failed: ${exit.error.message}`
          : `Codex app-server exited with code ${exit.code ?? '?'}.`;
        // Exactly one channel line per failed process. A child this class ended
        // itself already has its message, and a clean exit is no failure: `stop()`
        // clears the child synchronously, so neither case reaches here.
        if (exit.error || exit.code !== 0) {
          log.warn(
            cliProcessFailureLine(
              'codex app-server',
              detail,
              this.options.executable,
              exit,
              child.signalCode,
              stderr.tail(),
            ),
          );
        }
        logDetachedRejection(
          this.failProtocol(detail),
          'cliAgents: fail the Codex app-server protocol',
        );
      }),
      'cliAgents: watch the Codex app-server exit',
    );
    // Gate the first write on the start outcome, so a missing executable is
    // reported as one instead of as the `write EPIPE` a write to a stream with
    // no reader produces. The exit watcher above owns the stop, the termination
    // and the channel line, so this path adds no second terminate.
    const failure = await waitForCliSpawn(child, 'Codex', this.options.executable, (message) => {
      this.startError = message;
    });
    if (failure) throw new Error(failure);
    await this.request('initialize', {
      clientInfo: { name: 'forge', title: 'Forge', version: '1' },
      capabilities: null,
    });
    this.notify('initialized');
    if (this.threadId) {
      const result = await this.request(
        'thread/resume',
        codexThreadResumeParams(this.threadId, this.options.model, this.options.effort),
      );
      this.validateThreadResult(result, 'thread/resume');
    } else {
      const result = await this.request(
        'thread/start',
        codexThreadStartParams(this.options.cwd, this.options.model),
      );
      this.threadId = this.validateThreadResult(result, 'thread/start');
    }
    // dispose() fails every pending request, so reaching here means the session
    // is still live; the guard keeps 'disposed' from being overwritten anyway.
    if (!this.isDisposed()) this.currentState = 'idle';
  }

  private request(method: string, params: object): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.pending.open(method, resolve, reject);
      this.write({ id, method, params });
    });
  }

  private notify(method: string): void {
    this.write({ method });
  }

  private write(message: object): void {
    if (!this.child?.stdin?.writable) {
      logDetachedRejection(
        this.failProtocol('Codex app-server stdin is unavailable.'),
        'cliAgents: fail the Codex app-server protocol',
      );
      return;
    }
    this.child.stdin.write(
      `${JSON.stringify(message)}
`,
      (error) => {
        if (error)
          logDetachedRejection(
            this.failProtocol(`Codex app-server write failed: ${error.message}`),
            'cliAgents: fail the Codex app-server write',
          );
      },
    );
  }

  private handleLine(line: string): void {
    routeJsonRpcLine(line, this.pending, {
      onRequest: (id, method, params) => this.handleServerRequest(id, method, params),
      onNotification: (method, params) => this.handleNotification(method, params),
      onProtocolError: (message) =>
        logDetachedRejection(
          this.failProtocol(message),
          'cliAgents: fail the Codex app-server protocol',
        ),
    });
  }

  /**
   * Codex app-server sends approval elicitations as server-initiated JSON-RPC
   * requests. Forge answers them automatically, as the unrestricted session
   * implies (see CodexApprovalPolicy): commands, file changes and permission
   * requests are accepted, anything else is declined. No modal prompts.
   */
  private handleServerRequest(id: number, method: string, rawParams: unknown): void {
    const params = isJsonObject(rawParams) ? rawParams : undefined;
    const active = this.active;
    if (!params || !active || params['threadId'] !== this.threadId) {
      logDetachedRejection(
        this.failProtocol(`Codex ${method} did not match the active thread.`),
        'cliAgents: fail the Codex app-server protocol',
      );
      return;
    }

    const approval = decideCodexApproval(method, params);
    active.onEvent?.({ kind: 'status', text: `[codex policy: ${approval.status}]` });
    this.write({ id, result: approval.result });
  }

  private handleNotification(method: string, rawParams: unknown): void {
    if (!method.startsWith('turn/') && !method.startsWith('item/')) return;
    const params = isJsonObject(rawParams) ? rawParams : undefined;
    const active = this.active;
    if (!params || !active || params['threadId'] !== this.threadId) {
      logDetachedRejection(
        this.failProtocol(`Codex ${method} did not match the active thread.`),
        'cliAgents: fail the Codex app-server protocol',
      );
      return;
    }
    if (method === 'turn/started') {
      const turn = isJsonObject(params['turn']) ? params['turn'] : undefined;
      const id = turn?.['id'];
      if (typeof id !== 'string') {
        logDetachedRejection(
          this.failProtocol('Codex turn/started returned no turn id.'),
          'cliAgents: fail the Codex app-server protocol',
        );
        return;
      }
      this.setTurnId(id);
      return;
    }
    const eventTurnId = params['turnId'];
    if (typeof eventTurnId === 'string' && active.turnId && eventTurnId !== active.turnId) {
      logDetachedRejection(
        this.failProtocol(`Codex ${method} did not match the active turn.`),
        'cliAgents: fail the Codex app-server protocol',
      );
      return;
    }
    this.dispatchTurnNotification(method, params, active);
  }

  private dispatchTurnNotification(
    method: string,
    params: Record<string, unknown>,
    active: ActiveTurn,
  ): void {
    if (method === 'item/agentMessage/delta') {
      if (typeof params['delta'] !== 'string') {
        logDetachedRejection(
          this.failProtocol('Codex agent-message delta had no text.'),
          'cliAgents: fail the Codex app-server protocol',
        );
        return;
      }
      const itemId = params['itemId'];
      appendAgentText(active, typeof itemId === 'string' ? itemId : undefined, params['delta']);
      return;
    }
    if (method === 'item/started') {
      const item = isJsonObject(params['item']) ? params['item'] : undefined;
      const type = item?.['type'];
      if (type === 'commandExecution') active.sawCommandExecution = true;
      active.onEvent?.({ kind: 'status', text: `[codex: ${String(type ?? 'item')}]` });
      return;
    }
    if (method === 'item/completed') {
      captureCompletedAgentMessage(active, params);
      return;
    }
    if (method === 'turn/completed')
      logDetachedRejection(this.finishFromTerminal(params), 'cliAgents: finish a Codex turn');
  }

  private captureTurnId(result: unknown): void {
    if (!isJsonObject(result)) return;
    const turn = isJsonObject(result['turn']) ? result['turn'] : undefined;
    const id = turn?.['id'];
    if (typeof id === 'string') this.setTurnId(id);
  }

  private setTurnId(id: string): void {
    const active = this.active;
    if (!active) return;
    if (active.turnId && active.turnId !== id) {
      logDetachedRejection(
        this.failProtocol('Codex returned mismatched turn ids.'),
        'cliAgents: fail the Codex app-server protocol',
      );
      return;
    }
    active.turnId = id;
    if (active.interrupted) this.sendInterrupt(active);
  }

  private sendInterrupt(active: ActiveTurn): void {
    if (!active.turnId || active.interruptSent) return;
    active.interruptSent = true;
    void this.request('turn/interrupt', {
      threadId: this.threadId,
      turnId: active.turnId,
    }).catch((error) => this.failProtocol(error.message));
  }

  private async finishFromTerminal(params: Record<string, unknown>): Promise<void> {
    const record = isJsonObject(params['turn']) ? params['turn'] : undefined;
    const id = record?.['id'];
    const status = record?.['status'];
    if (typeof id !== 'string' || id !== this.active?.turnId || typeof status !== 'string') {
      logDetachedRejection(
        this.failProtocol('Codex terminal event did not match the active turn.'),
        'cliAgents: fail the Codex app-server protocol',
      );
      return;
    }
    const active = this.active;
    if (active.sawCommandExecution && this.threadId) {
      try {
        const result = await this.request('thread/read', {
          threadId: this.threadId,
          includeTurns: true,
        });
        captureTerminalTurnMessages(active, result);
      } catch (error) {
        // The streamed response remains usable, but missing history can omit
        // command output that was never streamed as an agent message.
        log.warn(
          `[CodexAppServerSession] thread/read failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (this.active !== active) return;
    this.clearActive(active);
    this.currentState = 'idle';
    active.resolve({
      status:
        status === 'completed' ? 'completed' : status === 'interrupted' ? 'cancelled' : 'failed',
      finalText: active.text,
      ...(status !== 'completed'
        ? { error: status === 'interrupted' ? 'Cancelled.' : `Codex turn ${status}.` }
        : {}),
      ...(this.threadId ? { sessionId: this.threadId } : {}),
    });
  }

  private validateThreadResult(result: unknown, method: string): string {
    const value = isJsonObject(result) ? result : undefined;
    const thread = isJsonObject(value?.['thread']) ? value?.['thread'] : undefined;
    const id = thread?.['id'];
    if (typeof id !== 'string' || (this.threadId && id !== this.threadId)) {
      throw new Error(`Codex ${method} returned a mismatched thread id.`);
    }
    return id;
  }

  private async failProtocol(message: string): Promise<void> {
    await this.stop(message);
  }

  private async stop(message: string): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.startPromise = undefined;
    this.input?.close();
    this.input = undefined;
    // A process that never started outranks every later message: the write
    // error, the protocol error and the exit message are all consequences of
    // the same missing program, and until now whichever handler ran first
    // decided which one the user saw.
    const reported = this.startError ?? message;
    this.pending.rejectAll(new Error(reported));
    const active = this.active;
    if (active) {
      this.clearActive(active);
      active.resolve({
        status: 'failed',
        finalText: active.text,
        error: reported,
        ...(this.threadId ? { sessionId: this.threadId } : {}),
      });
    }
    if (child) await terminateProcessTree(child);
    if (this.currentState !== 'disposed') this.currentState = 'idle';
  }

  private clearActive(active: ActiveTurn): void {
    active.signal?.removeEventListener('abort', active.onAbort);
    if (this.active === active) this.active = undefined;
  }
}
