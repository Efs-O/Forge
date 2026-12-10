import { readOutput } from './backgroundOutput';
import type {
  BackgroundExecution,
  BackgroundExecutionCompletion,
  BackgroundExecutionObservation,
} from './backgroundExecutionTypes';

/**
 * The two read-only views of a background execution that its watchers and the
 * `execution` tool answer with. Both are pure: they turn retained state into a
 * result and never touch the child process, so they live apart from the code
 * that owns the process lifecycle.
 */

/** The job's outcome, with no output. */
export function completionOf(execution: BackgroundExecution): BackgroundExecutionCompletion {
  return {
    id: execution.id,
    status: execution.status,
    exitCode: execution.exitCode,
    error: execution.error,
    pid: execution.pid,
    startedAt: execution.startedAt,
    finishedAt: execution.finishedAt,
  };
}

/**
 * The job's state plus the output between the caller's cursors. `readOutput`
 * keeps the cursors in retained-buffer coordinates, so a caller that resumes
 * from `stdoutEnd` picks up exactly where it left off.
 */
export function snapshotOf(
  execution: BackgroundExecution,
  stdoutCursor: number,
  stderrCursor: number,
): BackgroundExecutionObservation {
  const stdout = readOutput(execution.stdout, execution.stdoutBase, stdoutCursor);
  const stderr = readOutput(execution.stderr, execution.stderrBase, stderrCursor);
  return {
    id: execution.id,
    command: execution.command,
    status: execution.status,
    pid: execution.pid,
    startedAt: execution.startedAt,
    finishedAt: execution.finishedAt,
    exitCode: execution.exitCode,
    error: execution.error,
    stdout: stdout.text,
    stderr: stderr.text,
    stdoutStart: stdout.start,
    stderrStart: stderr.start,
    stdoutEnd: execution.stdoutBase + execution.stdout.length,
    stderrEnd: execution.stderrBase + execution.stderr.length,
    stdoutOldest: execution.stdoutBase,
    stderrOldest: execution.stderrBase,
    stdoutDropped: stdout.dropped,
    stderrDropped: stderr.dropped,
    outputOptions: execution.outputOptions,
  };
}
