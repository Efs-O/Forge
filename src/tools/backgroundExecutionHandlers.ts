import { terminateProcessTree } from '../cliAgents/cliProcess';
import { logDetachedRejection } from '../util/detachedPromise';
import { retainOutput } from './backgroundOutput';
import { EXIT_DRAIN_GRACE_MS } from './execHelpers';
import type { BackgroundExecution, BackgroundExecutionStatus } from './backgroundExecutionTypes';

/**
 * Wires the child-process events onto one execution record: the timeout kill,
 * the output pipes, the spawn error, the close mapping and the inherited-child
 * drain. Split out of `BackgroundExecutionManager` when the class grew past the
 * 450-line cap; every path ends in the manager's own private `finish`, which the
 * caller passes in so the class keeps its state private.
 */
export function attachExecutionHandlers(
  execution: BackgroundExecution,
  timeoutMs: number | undefined,
  finish: (
    execution: BackgroundExecution,
    status: BackgroundExecutionStatus,
    exitCode: number | null,
  ) => void,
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
          finish(execution, 'terminated', null);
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
    finish(execution, execution.stopRequested ? 'terminated' : 'failed', null);
  });
  execution.process.once('close', (code) => {
    if (execution.status !== 'running') return;
    finish(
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
      finish(
        execution,
        execution.stopRequested ? 'terminated' : code === 0 ? 'completed' : 'failed',
        code,
      );
    }, EXIT_DRAIN_GRACE_MS);
    drain.unref();
  });
}
