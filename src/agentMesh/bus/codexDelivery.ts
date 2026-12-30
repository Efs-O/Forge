import * as os from 'os';
import { buildCliProcessInvocation } from '../../cliAgents/cliInvocation';
import {
  spawnCliProcess,
  terminateProcessTree,
  waitForCliProcessExit,
} from '../../cliAgents/cliProcess';
import { resolveCliExecutable } from '../../cliAgents/resolveCliExecutable';
import { logDetachedRejection } from '../../util/detachedPromise';

/** `codex queue` only hands the message to the open session; it returns fast. */
const QUEUE_TIMEOUT_MS = 30_000;
/** The reject text for an abort that lands before the queue child is spawned or listened to. */
const WITHDRAWN_BEFORE_SEND = 'The request was withdrawn before it was sent.';
const STDERR_TAIL_CHARS = 600;

/**
 * The text Codex receives. It has no watcher and no README in its context, so
 * the reply contract travels with every question. Paths use forward slashes,
 * which both PowerShell and bash accept.
 */
export function codexMessage(
  replyPath: string,
  id: string,
  subject: string,
  question: string,
): string {
  const reply = replyPath.replace(/\\/g, '/');
  return (
    `[Forge agent bus, question ${id}] ${subject}\n\n${question}\n\n` +
    `Answer by writing your reply to ${reply}.tmp and then renaming it to ${reply} ` +
    '(the rename matters: the asker reads the file as soon as it exists). ' +
    'Also show your answer in this chat, prefixed "Codex says:".'
  );
}

/**
 * Deliver a message into an OPEN Codex session with `codex queue`. Proven with
 * Codex CLI 0.153.2: it arrives as a visible user message. It needs the session
 * open in a terminal with a writable sandbox that includes the bus folder;
 * nothing here can check that, so the caller can only report "no answer".
 * Throws with the CLI's own stderr when the queue call itself fails.
 */
export async function queueToCodex(
  cli: string,
  thread: string,
  message: string,
  signal?: AbortSignal,
): Promise<void> {
  const executable = await resolveCliExecutable(cli, 'codex');
  // An abort that arrived before this call has to be seen here as well: the
  // listener below only fires on a *later* abort, so a Stop that landed while
  // the executable was still being resolved was missed entirely — the message
  // was delivered to the session anyway and the call sat on `codex queue` for
  // its whole 30-second bound, which is how `/agent/stop` stayed open past the
  // caller's 20 seconds (audit F5). Withdrawing is not delivering.
  if (signal?.aborted) throw new Error(WITHDRAWN_BEFORE_SEND);
  const options = {
    executable,
    args: ['queue', '--thread', thread, '--message', message],
    cwd: os.homedir(),
  };
  // An npm shim is run directly (unwrapNpmCmdShim); any other .cmd goes through
  // cmd.exe, which refuses the multi-line message rather than truncate it.
  // The PATH refresh is awaited before the child exists, so a Stop that lands
  // during it is checked again right before the spawn (the same F5 rule).
  const invocation = await buildCliProcessInvocation(options);
  if (signal?.aborted) throw new Error(WITHDRAWN_BEFORE_SEND);
  const proc = await spawnCliProcess(options, invocation);
  let stderr = '';
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL_CHARS);
  });
  proc.stdout?.resume();
  const kill = (): void =>
    logDetachedRejection(terminateProcessTree(proc), 'agentMesh: kill the Codex delivery process');
  const timer = setTimeout(kill, QUEUE_TIMEOUT_MS);
  signal?.addEventListener('abort', kill, { once: true });
  try {
    // A Stop that landed between the spawn and the listener above was not seen
    // by `kill`: stop the process now and withdraw with the same message.
    if (signal?.aborted) {
      kill();
      throw new Error(WITHDRAWN_BEFORE_SEND);
    }
    const exit = await waitForCliProcessExit(proc);
    if (exit.error) throw exit.error;
    if (exit.code !== 0) {
      throw new Error(`codex queue exited with ${exit.code ?? 'no code'}: ${stderr.trim()}`);
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', kill);
  }
}
