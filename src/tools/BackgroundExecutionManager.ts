import { randomUUID } from 'crypto';
import { spawn, type ChildProcess } from 'child_process';
import { terminateProcessTree } from '../cliAgents/cliProcess';
import {
  hasPathKey,
  withFreshWindowsPath,
  withoutPathKeys,
  type WindowsUserPathDeps,
} from '../cliAgents/windowsUserPath';
import { protectProcessTree } from '../util/windowsJobKeeper';
import { assertSpawnCwd, normalizeSpawnCwd } from '../util/processSpawn';
import { getLogger } from '../util/logger';
import { backgroundRegistry, type BackgroundRegistry } from './backgroundRegistry';
import {
  executionLedger,
  type CrossWindowExecution,
  type ExecutionLedger,
} from './backgroundExecutionLedger';
import { completionOf, snapshotOf } from './backgroundExecutionSnapshot';
import { retainOutput, tailLines } from './backgroundOutput';
import { EXIT_DRAIN_GRACE_MS } from './execHelpers';
import { logDetachedRejection } from '../util/detachedPromise';

const MAX_BACKGROUND_EXECUTIONS = 32;
const FINISHED_EXECUTION_TTL_MS = 10 * 60 * 1000;

export type {
  BackgroundExecution,
  BackgroundExecutionStatus,
  BackgroundExecutionSummary,
  BackgroundExecutionStart,
  BackgroundExecutionObservation,
  BackgroundExecutionStartOptions,
  BackgroundExecutionCompletion,
  BackgroundExecutionExitNotice,
} from './backgroundExecutionTypes';
import type {
  BackgroundExecution,
  BackgroundExecutionCompletion,
  BackgroundExecutionExitNotice,
  BackgroundExecutionObservation,
  BackgroundExecutionStart,
  BackgroundExecutionStartOptions,
  BackgroundExecutionSummary,
  BackgroundExecutionStatus,
} from './backgroundExecutionTypes';

export class BackgroundExecutionManager {
  private readonly executions = new Map<string, BackgroundExecution>();
  // True once this window is tearing down: jobs that end then were never shown
  // to anyone, so their ledger records survive for the next window.
  private shuttingDown = false;
  private exitListener: ((notice: BackgroundExecutionExitNotice) => void) | undefined;
  private disposing: Promise<void> | undefined;

  constructor(
    private readonly registry: BackgroundRegistry = backgroundRegistry,
    /** Durable per-job records, so a new window can report a lost job. */
    private readonly ledger: ExecutionLedger = executionLedger,
    /**
     * The job-keeper call that makes a stop take the whole command tree.
     * Injectable because it is the one step between the spawn and the finished
     * record that production can refuse: `execHelpers` already takes the same
     * hook, and a test that wants the "a child exists but the start threw" path
     * has to be able to take it away.
     */
    private readonly protectTree: (proc: ChildProcess) => void = protectProcessTree,
    /**
     * The registry reader for the Windows PATH refresh below. Injectable because
     * the shell path already hands its own env to `start`: a unit test that wants
     * the refreshed PATH has to be able to answer the registry itself.
     */
    private readonly pathDeps: WindowsUserPathDeps = {},
  ) {}

  onNotifiedExit(listener: (notice: BackgroundExecutionExitNotice) => void): { dispose(): void } {
    this.exitListener = listener;
    return {
      dispose: () => {
        if (this.exitListener === listener) this.exitListener = undefined;
      },
    };
  }

  start(options: BackgroundExecutionStartOptions): BackgroundExecutionStart {
    this.pruneFinished();
    if (this.executions.size >= MAX_BACKGROUND_EXECUTIONS) {
      this.removeOldestFinished();
    }
    if (this.executions.size >= MAX_BACKGROUND_EXECUTIONS) {
      throw new Error(
        `background execution limit reached (${MAX_BACKGROUND_EXECUTIONS}); stop or wait for an existing execution first`,
      );
    }

    const cwd = normalizeSpawnCwd(options.cwd);
    assertSpawnCwd(cwd, options.command);
    // A CLI installed while VS Code was open is on the registry's PATH and not on
    // the host's. A caller that names PATH itself keeps its value: every casing of
    // the inherited one is dropped first, so exactly one PATH key reaches spawn and
    // no registry read is spent — the shell path refreshes its own env before it
    // gets here. A caller that names none (a media render) gets the inherited block
    // refreshed on Windows instead.
    const inherited = hasPathKey(options.env ?? {})
      ? withoutPathKeys(globalThis.process.env)
      : withFreshWindowsPath(globalThis.process.env, globalThis.process.platform, this.pathDeps);
    const child = spawn(options.command, [...options.args], {
      shell: false,
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(globalThis.process.platform !== 'win32' ? { detached: true } : {}),
      windowsHide: true,
      // The user env is spread before NO_COLOR/FORCE_COLOR so those still win
      // over a caller-supplied value, matching the foreground path.
      env: { ...inherited, ...options.env, NO_COLOR: '1', FORCE_COLOR: '0' },
    });
    const execution: BackgroundExecution = {
      id: `exec-${randomUUID()}`,
      command: options.command,
      args: [...options.args],
      cwd,
      pid: child.pid ?? undefined,
      startedAt: Date.now(),
      process: child,
      stdout: '',
      stderr: '',
      stdoutBase: 0,
      stderrBase: 0,
      status: 'running',
      exitCode: null,
      error: undefined,
      finishedAt: undefined,
      stopRequested: false,
      timeoutMs: options.timeoutMs,
      timeoutTimer: undefined,
      waiters: new Set(),
      notifyConversationId: options.notifyConversationId,
      exitSummary: options.exitSummary,
      // shellTool already passes the chat id in the child environment for every
      // background command, including jobs without notify_on_exit.
      conversationId: options.env?.FORGE_CONVERSATION_ID ?? options.notifyConversationId,
      outputOptions: options.outputOptions,
      terminalObserved: false,
    };
    try {
      // The caller may own a folder this child is already writing into, and every
      // throw below means the manager kills the child without ever returning it.
      // `terminateProcessTree` resolves whatever the kill achieves, so the caller
      // cannot learn the outcome afterwards: this line is its only chance to be
      // told a child exists at all.
      options.onSpawned?.(child.pid);
      // The reported defect this answers: `stop_execution` on a background bash
      // command killed the recorded pid and reported success, while the command's
      // own child kept running. The job object is what makes "stopped" mean gone.
      this.protectTree(child);
      this.executions.set(execution.id, execution);
      this.attachExecutionHandlers(execution, options.timeoutMs);
      this.registerExecutionPid(execution);
      // The durable half of "survive my death": the registry lets another window
      // kill the orphaned child, the ledger lets it tell the agent the job is
      // gone. Without the record, a reload answered `unknown execution id` and
      // the job vanished with no trace of what it was or who owned it.
      logDetachedRejection(
        this.ledger.write({
          id: execution.id,
          command: execution.command,
          args: [...execution.args],
          cwd: execution.cwd,
          startedAt: execution.startedAt,
          ...(execution.conversationId !== undefined
            ? { conversationId: execution.conversationId }
            : {}),
        }),
        'tools: record a background execution',
      );
    } catch (error) {
      this.abandonFailedStart(execution);
      throw error;
    }

    return {
      id: execution.id,
      status: execution.status,
      pid: execution.pid,
      startedAt: execution.startedAt,
    };
  }

  /**
   * A throw after the spawn — the caller's `onSpawned` hook refusing the child, the
   * job-keeper step, or the handler attaches — used to leave that child running with
   * nobody owning it. The media render path caught the error, released its GPU lease
   * and rethrew, so the orphan kept its VRAM while the next render thought the cards
   * were free; and the map entry it left behind was never reaped, because
   * `pruneFinished` and `removeOldestFinished` only take finished jobs, so one of the
   * 32 slots was lost for good. Kill the tree exactly as `stop` does, drop every trace
   * of the record, and let the caller's own error stand. The ledger record is written
   * last in `start`, so there is nothing to remove there. The timeout guard is there so
   * this cleanup does not depend on the order of the steps in `start`: whichever one
   * threw, an armed timer is cleared and one that was never armed is nothing to do.
   */
  private abandonFailedStart(execution: BackgroundExecution): void {
    if (execution.timeoutTimer) {
      clearTimeout(execution.timeoutTimer);
      execution.timeoutTimer = undefined;
    }
    // Non-running before the kill, so the child's own `close` handler returns early
    // and a job nobody was ever given cannot fire an exit wake.
    execution.stopRequested = true;
    execution.status = 'terminated';
    execution.finishedAt = Date.now();
    this.executions.delete(execution.id);
    if (execution.pid !== undefined) {
      this.registry.remove({ id: execution.id, ownerPid: process.pid });
    }
    logDetachedRejection(
      terminateProcessTree(execution.process),
      'tools: terminate a background execution that failed to start',
    );
  }

  private attachExecutionHandlers(
    execution: BackgroundExecution,
    timeoutMs: number | undefined,
  ): void {
    if (timeoutMs !== undefined) {
      execution.timeoutTimer = setTimeout(() => {
        if (execution.status !== 'running') return;
        execution.stopRequested = true;
        execution.error = `execution timed out after ${String(timeoutMs)}ms`;
        // Finish on the kill's own resolution: when the main process exited
        // earlier the job object was already released, so this kill can find no
        // token and `close` may never come (BL-111).
        logDetachedRejection(
          terminateProcessTree(execution.process).then(() => {
            if (execution.status !== 'running') return;
            this.finish(execution, 'terminated', null);
          }),
          'tools: terminate a background execution',
        );
      }, timeoutMs);
    }
    execution.process.stdout?.on('data', (chunk: Buffer) => {
      execution.stdout = retainOutput(execution.stdout, chunk.toString(), (base) => {
        execution.stdoutBase += base;
      });
    });
    execution.process.stderr?.on('data', (chunk: Buffer) => {
      execution.stderr = retainOutput(execution.stderr, chunk.toString(), (base) => {
        execution.stderrBase += base;
      });
    });
    execution.process.once('error', (error: Error) => {
      if (execution.status !== 'running') return;
      execution.error = error.message;
      this.finish(execution, execution.stopRequested ? 'terminated' : 'failed', null);
    });
    execution.process.once('close', (code) => {
      if (execution.status !== 'running') return;
      this.finish(
        execution,
        execution.stopRequested ? 'terminated' : code === 0 ? 'completed' : 'failed',
        code,
      );
    });
    // A child the command left running inherits the output pipes, so `close`
    // waits for that child: with no named timer the job stayed 'running' for
    // good (BL-111), the shape the foreground runner fixed with this grace.
    // Once the shell has exited, give the pipes the same drain, then finish
    // with the shell's own code; a stopped or timed-out job still reports
    // 'terminated' through the stopRequested mapping above.
    execution.process.once('exit', (code) => {
      if (execution.status !== 'running') return;
      const drain = setTimeout(() => {
        if (execution.status !== 'running') return;
        execution.process.stdout?.destroy();
        execution.process.stderr?.destroy();
        this.finish(
          execution,
          execution.stopRequested ? 'terminated' : code === 0 ? 'completed' : 'failed',
          code,
        );
      }, EXIT_DRAIN_GRACE_MS);
      drain.unref();
    });
  }

  private registerExecutionPid(execution: BackgroundExecution): void {
    if (execution.pid !== undefined) {
      logDetachedRejection(
        this.registry.register(
          {
            id: execution.id,
            pid: execution.pid,
            command: execution.command,
            args: [...execution.args],
          },
          () => execution.status === 'running' && !execution.stopRequested,
        ),
        'tools: register a background execution',
      );
      return;
    }
    getLogger().error(
      `[BackgroundExecutionManager] ${execution.id} has no PID; it will not be reaped if the extension host is killed.`,
    );
  }

  async observe(
    id: string,
    waitMs: number,
    stdoutCursor: number,
    stderrCursor: number,
    signal?: AbortSignal,
  ): Promise<BackgroundExecutionObservation> {
    const execution = this.get(id);
    if (execution.status === 'running' && waitMs > 0) {
      await this.waitForChange(execution, waitMs, signal);
    }
    const observation = snapshotOf(execution, stdoutCursor, stderrCursor);
    if (observation.status !== 'running') execution.terminalObserved = true;
    return observation;
  }

  /**
   * Every execution this session still knows about. The agent's own record of
   * an execution_id does not survive a /compact, so without this a running job
   * can become permanently unreachable and unstoppable.
   */
  list(): BackgroundExecutionSummary[] {
    this.pruneFinished();
    return [...this.executions.values()]
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((execution) => ({
        id: execution.id,
        command: execution.command,
        args: execution.args,
        cwd: execution.cwd,
        ...(execution.conversationId !== undefined
          ? { conversationId: execution.conversationId }
          : {}),
        status: execution.status,
        pid: execution.pid,
        startedAt: execution.startedAt,
        finishedAt: execution.finishedAt,
        exitCode: execution.exitCode,
      }));
  }

  /**
   * Background jobs this window did not start, read from the durable ledger:
   * the ones whose owning window is gone (shown once, as lost) and the ones
   * another live window still owns. See `backgroundExecutionLedger.ts`.
   */
  listCrossWindow(): Promise<CrossWindowExecution[]> {
    return this.ledger.readCrossWindow();
  }

  /** Running executions started by one chat, for its final turn notice. */
  listRunningForConversation(conversationId: string): BackgroundExecutionSummary[] {
    return this.list().filter(
      (summary) =>
        summary.status === 'running' &&
        this.executions.get(summary.id)?.conversationId === conversationId,
    );
  }

  /** Silences future exit wakes for running jobs in this chat without stopping them; already-finished notices keep their existing delivery state. */
  disarmNotify(conversationId: string): void {
    for (const execution of this.executions.values()) {
      if (execution.status === 'running' && execution.conversationId === conversationId)
        execution.notifyConversationId = undefined;
    }
  }

  /**
   * Resolve when this execution reaches a terminal state, WITHOUT marking its
   * exit notice seen — `observe` does, which would silence the wake the caller
   * started the job for. The media tools hang the GPU lease release on this, so
   * every exit path (clean, non-zero, child error, `stop`, a timeout kill) has
   * to resolve it, and an abort resolves it too rather than hanging the lease.
   */
  async waitFinished(id: string, signal?: AbortSignal): Promise<BackgroundExecutionCompletion> {
    const execution = this.get(id);
    if (execution.status !== 'running') return completionOf(execution);
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('background execution wait aborted'));
        return;
      }
      const awake = (): void => {
        signal?.removeEventListener('abort', abort);
        resolve();
      };
      const abort = (): void => {
        execution.waiters.delete(awake);
        reject(new Error('background execution wait aborted'));
      };
      // A waiter is cleared by `finish()` for every terminal path, including a
      // child that never started (`process.on('error')`) and a `stop()`.
      execution.waiters.add(awake);
      signal?.addEventListener('abort', abort, { once: true });
    });
    return completionOf(execution);
  }

  async stop(id: string): Promise<BackgroundExecutionObservation> {
    const execution = this.get(id);
    execution.terminalObserved = true;
    if (execution.status === 'running') {
      execution.stopRequested = true;
      await terminateProcessTree(execution.process);
      if (execution.status === 'running') this.finish(execution, 'terminated', null);
    }
    return snapshotOf(execution, execution.stdoutBase, execution.stderrBase);
  }

  dispose(): Promise<void> {
    if (this.disposing) return this.disposing;
    const disposing = this.disposeRunning().finally(() => {
      this.disposing = undefined;
    });
    this.disposing = disposing;
    return disposing;
  }

  private async disposeRunning(): Promise<void> {
    this.shuttingDown = true;
    const terminations: Promise<void>[] = [];
    for (const execution of this.executions.values()) {
      execution.terminalObserved = true;
      if (execution.timeoutTimer) {
        clearTimeout(execution.timeoutTimer);
        execution.timeoutTimer = undefined;
      }
      if (execution.status === 'running') {
        execution.stopRequested = true;
        terminations.push(terminateProcessTree(execution.process));
      }
    }
    // All trees are signalled concurrently; the host has a fixed shutdown budget.
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all(terminations),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, 5_000);
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    this.executions.clear();
  }

  private get(id: string): BackgroundExecution {
    // A unique job-id prefix resolves; ambiguous prefixes refuse, and the result names the resolved job.
    const exact = this.executions.get(id);
    const matches = exact ? [id] : [...this.executions.keys()].filter((key) => key.startsWith(id));
    if (matches.length > 1)
      throw new Error(
        `execution id "${id}" is a prefix of ${String(matches.length)} retained jobs (` +
          `${matches.slice(0, 4).join(', ')}). Pass the full id from \`execution\` action "list".`,
      );
    const execution = matches.length === 1 ? this.executions.get(matches[0] ?? '') : undefined;
    if (!execution)
      // A bare "unknown execution id" named nothing the agent could act on, so the
      // refusal says how an id dies and which tool lists the ids that do exist.
      throw new Error(
        `unknown execution id "${id}". Call \`execution\` with action "list" for the jobs retained in this window, including jobs from its other chats. A finished job is retained for up to 10 minutes; it may be evicted earlier when the 32-job limit is reached. Reloading the window clears this in-memory list. Jobs from another window are not listed here.`,
      );
    return execution;
  }

  private waitForChange(
    execution: BackgroundExecution,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        execution.waiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, waitMs);
      execution.waiters.add(finish);
      signal?.addEventListener('abort', finish, { once: true });
      if (signal?.aborted || execution.status !== 'running') finish();
    });
  }

  private finish(
    execution: BackgroundExecution,
    status: BackgroundExecutionStatus,
    exitCode: number | null,
  ): void {
    if (execution.timeoutTimer) {
      clearTimeout(execution.timeoutTimer);
      execution.timeoutTimer = undefined;
    }
    execution.status = status;
    execution.exitCode = exitCode;
    execution.finishedAt = Date.now();
    if (execution.pid !== undefined)
      this.registry.remove({ id: execution.id, ownerPid: process.pid });
    // This window now knows how the job ended, so its record has nothing left
    // to report — unless the end came from this window shutting down, in which
    // case nothing ever showed the outcome and the record stays for the next
    // window to report as lost.
    if (!this.shuttingDown) {
      logDetachedRejection(
        this.ledger.remove(execution.id),
        'tools: clear a background execution record',
      );
    }
    for (const waiter of execution.waiters) waiter();
    execution.waiters.clear();
    if (execution.notifyConversationId) {
      const completion = completionOf(execution);
      const notice: BackgroundExecutionExitNotice = {
        id: execution.id,
        conversationId: execution.notifyConversationId,
        command: execution.command,
        args: [...execution.args],
        status,
        exitCode,
        error: execution.error,
        durationMs: execution.finishedAt - execution.startedAt,
        stdoutTail: tailLines(execution.stdout, 20, 2_000),
        stderrTail: tailLines(execution.stderr, 20, 2_000),
      };
      // Let an observe() promise awakened above return its terminal snapshot
      // first; that call marks the execution seen before delivery is decided.
      queueMicrotask(() => {
        if (execution.terminalObserved) return;
        if (!execution.exitSummary) {
          this.exitListener?.(notice);
          return;
        }
        // The summary is read at exit, so a manifest the child wrote last is
        // on disk by then. A hook that throws or says nothing must not cost
        // the wake: the plain notice still goes out.
        let produced: string | Promise<string> | undefined;
        try {
          produced = execution.exitSummary(completion);
        } catch {
          this.exitListener?.(notice);
          return;
        }
        void Promise.resolve(produced).then(
          (summary) => {
            if (execution.terminalObserved) return;
            this.exitListener?.(
              typeof summary === 'string' && summary.trim() ? { ...notice, summary } : notice,
            );
          },
          () => {
            if (!execution.terminalObserved) this.exitListener?.(notice);
          },
        );
      });
    }
  }

  private pruneFinished(): void {
    for (const [id, execution] of this.executions) {
      if (
        execution.status !== 'running' &&
        execution.finishedAt !== undefined &&
        Date.now() - execution.finishedAt >= FINISHED_EXECUTION_TTL_MS
      ) {
        this.executions.delete(id);
      }
    }
  }

  private removeOldestFinished(): void {
    let oldest: BackgroundExecution | undefined;
    for (const execution of this.executions.values()) {
      if (
        execution.status !== 'running' &&
        execution.finishedAt !== undefined &&
        (oldest?.finishedAt === undefined || execution.finishedAt < oldest.finishedAt)
      ) {
        oldest = execution;
      }
    }
    if (oldest) this.executions.delete(oldest.id);
  }
}

export const backgroundExecutionManager = new BackgroundExecutionManager();
