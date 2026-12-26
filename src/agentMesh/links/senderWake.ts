/**
 * Wake a CLI sender with its answer: when an answer cannot be delivered live
 * because the asker's turn is over, resume that session headless with the
 * answer (`startDirectAsk`, roles swapped). One hop: the wake's own answer is
 * delivered live or retained, never woken (`noFurtherWake`).
 *
 * A refusal that will not clear is reported with a notice. A retry first checks
 * that the answer has not been acknowledged in the meantime.
 *
 * A busy asker (headless guard held, CLI capacity full) is retried every minute
 * until `agent_bus.cli_timeout_ms` has passed. The timers live in memory only;
 * the answer stays retained for `read-verdict` whatever happens here.
 */
import * as fs from 'fs';
import { describeError } from '../../util/describeError';
import { getLogger } from '../../util/logger';
import { appendEvent, exchangeLogPaths } from '../state/exchangeLog';
import { RETAINED_DETAIL, verdictArtifactPath } from '../state/verdictArtifact';
import { startDirectAsk, type DirectAskHost } from './directAgentAsk';
import type { SenderWake, SenderWakeRequest, WakeExchange } from './senderWakeRequest';

const log = getLogger();

export const WAKE_RETRY_MS = 60_000;

export interface SenderWakeHost extends DirectAskHost {
  notify(message: string, conversationId?: string): void;
}

async function writeVerdictRows(
  host: SenderWakeHost,
  exchanges: readonly WakeExchange[],
  eventPrefix: string,
  wakeId: string,
  detail: string,
): Promise<void> {
  for (const exchange of exchanges) {
    try {
      const written = await appendEvent(exchangeLogPaths(host.root), {
        ...exchange,
        eventId: `${eventPrefix}-${exchange.exchangeId}-${wakeId}`,
        ts: (host.now ?? Date.now)(),
        type: 'verdict',
        state: 'completed',
        detail,
      });
      if (!written) {
        log.warn(
          `[senderWake] verdict row refused for ${exchange.exchangeId}: the exchange already ended`,
        );
      }
    } catch (error) {
      log.warn(
        `[senderWake] verdict row failed for ${exchange.exchangeId}: ${describeError(error)}`,
      );
    }
  }
}

function namedExchanges(request: SenderWakeRequest): string {
  return request.exchanges.map((exchange) => exchange.exchangeId).join(', ');
}

/** One start attempt. Returns true when it was refused for a reason that
 *  passes on its own, so the caller may try again. */
async function attemptWake(
  host: SenderWakeHost,
  request: SenderWakeRequest,
): Promise<{ retry: false } | { retry: true; error: string }> {
  const target = { agent: request.asker.kind, sessionId: request.asker.sessionId };
  let rowsWritten = (): void => undefined;
  const written = new Promise<void>((resolve) => {
    rowsWritten = resolve;
  });
  const result = await startDirectAsk(host, request.answerer, target, request.message, {
    collect: false,
    noFurtherWake: true,
    ...(request.conversationId ? { originConversation: request.conversationId } : {}),
    // A wake turn that dies, or is withdrawn with this window, must not leave
    // the log saying "woken".
    onFailed: (wakeId) => {
      written
        .then(() =>
          writeVerdictRows(
            host,
            request.exchanges,
            'wake-failed',
            wakeId,
            `sender not live; wake (exchange ${wakeId}) failed; answer ${RETAINED_DETAIL}`,
          ),
        )
        .catch((error: unknown) => {
          log.warn(`[senderWake] ${wakeId} failure row: ${describeError(error)}`);
        });
    },
  });
  if (!result.ok) {
    if (result.retryable) return { retry: true, error: result.error };
    const refused = `Forge could not wake ${target.agent}:${target.sessionId} for exchange ${namedExchanges(request)}: ${result.error} The answer is retained; read it with forge.sh read-verdict.`;
    log.warn(`[senderWake] ${refused}`);
    host.notify(refused, request.conversationId);
    return { retry: false };
  }
  await writeVerdictRows(
    host,
    request.exchanges,
    'wake-verdict',
    result.exchangeId,
    `sender not live; woken with the answer (exchange ${result.exchangeId})`,
  );
  rowsWritten();
  return { retry: false };
}

/** The request without the exchanges whose answer was acknowledged since it was
 *  made, or undefined when nobody is owed anything. */
function stillOwed(root: string, request: SenderWakeRequest): SenderWakeRequest | undefined {
  const exchanges = request.exchanges.filter((exchange) =>
    fs.existsSync(verdictArtifactPath(root, exchange.exchangeId)),
  );
  return exchanges.length > 0 ? { ...request, exchanges } : undefined;
}

export function createSenderWake(host: SenderWakeHost): { wake: SenderWake; dispose(): void } {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const now = host.now ?? Date.now;
  let disposed = false;

  // Also read before each retry: turning the bus off stops a wake in waiting.
  const busOn = (): boolean => host.getConfig().agent_bus?.enabled === true;

  // `run` catches everything itself, so a retry has nothing left to reject.
  async function run(request: SenderWakeRequest, deadline: number): Promise<void> {
    if (disposed || !busOn()) return;
    try {
      const outcome = await attemptWake(host, request);
      if (!outcome.retry || disposed) return;
      if (now() + WAKE_RETRY_MS > deadline) {
        host.notify(
          `Forge gave up waking ${request.asker.kind}:${request.asker.sessionId}; the answer of exchange ${namedExchanges(request)} is ${RETAINED_DETAIL}. ${outcome.error}`,
          request.conversationId,
        );
        return;
      }
      const timer = setTimeout(() => {
        timers.delete(timer);
        retry(request, deadline).catch((error: unknown) => {
          log.warn(`[senderWake] retry failed: ${describeError(error)}`);
        });
      }, WAKE_RETRY_MS);
      timer.unref?.();
      timers.add(timer);
    } catch (error) {
      log.warn(`[senderWake] ${namedExchanges(request)} was not woken: ${describeError(error)}`);
    }
  }

  async function retry(request: SenderWakeRequest, deadline: number): Promise<void> {
    const owed = stillOwed(host.root, request);
    if (owed) await run(owed, deadline);
  }

  return {
    wake: async (request) => {
      // Copilot cannot be resumed headless.
      if (request.asker.kind === 'copilot') return;
      if (!busOn()) return;
      const config = host.getConfig();
      const limit = config.agent_bus?.cli_timeout_ms ?? config.agent_links.headless_timeout_ms;
      await run(request, now() + limit);
    },
    dispose: () => {
      disposed = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}
