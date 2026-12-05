/** Shares startup gating and failure reporting for the warm Claude and Codex sessions. */

import type { ChildProcess } from 'node:child_process';
import type { CliProcessExit } from './cliProcess';
import { errorCode } from '../util/errorCode';

/** The message both warm sessions report for a child that never started, built
 *  from the OS error code and message plus the executable Forge asked to run.
 *  `write EPIPE` is only what a write to a stdin with no reader looks like: it
 *  made a missing CLI look like a stream bug, while the real reason — the
 *  program was never found — was computed and thrown away. */
export function cliSpawnFailureMessage(label: string, executable: string, error: Error): string {
  const code = errorCode(error);
  return (
    `Couldn't start ${label}: ` +
    `${code ? `${code} (${error.message})` : error.message}. ` +
    `Executable: ${executable}`
  );
}

/** Gate a warm session's first stdin write on the single `spawn` or `error` event.
 * Create once and reuse the promise; later sends cannot observe a second spawn event.
 */
export function waitForCliSpawn(
  child: ChildProcess,
  label: string,
  executable: string,
  onStartFailure: (message: string) => void,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const settle = (): void => {
      child.removeListener('spawn', onSpawn);
      child.removeListener('error', onError);
    };
    const onSpawn = (): void => {
      settle();
      resolve(undefined);
    };
    const onError = (error: Error): void => {
      settle();
      const message = cliSpawnFailureMessage(label, executable, error);
      onStartFailure(message);
      resolve(message);
    };
    child.once('spawn', onSpawn);
    child.once('error', onError);
    // Neither event can already have fired — Node emits both on a later tick,
    // and the caller attaches these listeners straight after `spawn()` — but an
    // exited child has nothing left to gate on, and its exit watcher,
    // registered before this one, reported why.
    if (child.exitCode !== null || child.signalCode !== null) onSpawn();
  });
}

/** The one channel line a warm session writes when its CLI process fails on
 *  its own: the reason, the exit code or signal, the executable and the bounded
 *  stderr tail. It carries no environment value — the child environment is
 *  where the user's tokens sit, and this channel is mirrored into
 *  `.forge/sessions/*.jsonl`. */
export function cliProcessFailureLine(
  label: string,
  detail: string,
  executable: string,
  exit: CliProcessExit,
  signal: NodeJS.Signals | null,
  stderrTail: string,
): string {
  return (
    `[cli-agent] ${label} failed: ${detail}` +
    ` code=${exit.code ?? 'null'}` +
    ` signal=${signal ?? 'none'}` +
    ` exe=${executable}` +
    (stderrTail ? ` stderr=${stderrTail}` : '')
  );
}
