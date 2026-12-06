import type { HostSending } from '../sidebar/hostFacadeRoles';
import type { ForgeRequestOutcome } from '../sidebar/turn/turnOutcome';
import { sleepOrThrow } from '../util/abortableSleep';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';

/** The job runner's default timer: resolves after `ms`, or rejects early if `signal` aborts. */
export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return sleepOrThrow(ms, signal, () => new Error('timer aborted'));
}

/**
 * Steps 5+6: send the prompt, racing it against the optional `max_minutes`
 * cap. On a cap hit, cancels the conversation and reports `timedOut`. The cap
 * timer is aborted on a normal finish so it never outlives the call; on a cap
 * hit the caller waits for the cancellation to settle before clearing the
 * marker and awake hold.
 */
export async function sendWithCap(
  host: HostSending,
  conversationId: string,
  prompt: string,
  capMs: number | undefined,
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
): Promise<{ result: ForgeRequestOutcome; timedOut: boolean }> {
  let timedOut = false;
  let capCancelled = false;
  // The cap timer and the controller that cancels it travel together: a
  // `max_minutes` cap gives both, and no cap gives neither.
  let cap: { promise: Promise<void>; controller: AbortController } | undefined;
  if (capMs !== undefined) {
    const controller = new AbortController();
    cap = {
      controller,
      promise: sleep(capMs, controller.signal)
        .then(async () => {
          if (capCancelled) return;
          timedOut = true;
          await host.cancel(conversationId);
        })
        .catch((error: unknown) => {
          // A normal finish aborts this timer, so its rejection is expected and
          // says nothing. A cap that failed while the job was still running is
          // a lost cancellation, and nothing else awaits this promise: said.
          if (!capCancelled) {
            getLogger().warn(
              `[agentTaskCap] the max_minutes cap for ${conversationId} failed: ${describeError(error)}`,
            );
          }
        }),
    };
  }
  let result;
  try {
    result = await host.send(conversationId, prompt, undefined, { origin: { kind: 'chat' } });
  } finally {
    if (cap) {
      if (timedOut) {
        // Do not clear the marker or awake hold until cancellation settles.
        await cap.promise;
      } else {
        capCancelled = true;
        cap.controller.abort();
      }
    }
  }
  return { result, timedOut };
}
