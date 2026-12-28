import { getLogger } from './logger';

/**
 * Notices when the extension host's event loop was held. A `setInterval` tick
 * that arrives late means something kept the loop busy for that long; the gap
 * is logged once so a stream cut-off can be read against it. A gap at or above
 * the sleep horizon is the machine sleeping or resuming, not a stall, so it gets
 * its own info line and never the warning.
 *
 * All state lives in the closure: nothing here is module-level mutable state.
 */

type StallLogger = Pick<ReturnType<typeof getLogger>, 'info' | 'warn'>;

export interface EventLoopStallOptions {
  intervalMs?: number;
  thresholdMs?: number;
  sleepJumpMs?: number;
  now?: () => number;
  logger?: StallLogger;
}

export function startEventLoopStallMonitor(options: EventLoopStallOptions = {}): {
  dispose(): void;
} {
  const intervalMs = options.intervalMs ?? 500;
  const thresholdMs = options.thresholdMs ?? 1000;
  const sleepJumpMs = options.sleepJumpMs ?? 300_000;
  const now = options.now ?? Date.now;
  const logger = options.logger ?? getLogger();
  let last = now();
  const timer = setInterval(() => {
    const current = now();
    const expected = last + intervalMs;
    const drift = current - expected;
    last = current;
    if (drift >= sleepJumpMs) {
      logger.info(`[event-loop] clock jumped ~${drift} ms (sleep or resume)`);
    } else if (drift >= thresholdMs) {
      logger.warn(
        `[event-loop] blocked ~${drift} ms between ${isoAt(expected)} and ${isoAt(current)}`,
      );
    }
  }, intervalMs);
  // The probe must not keep the host process alive on its own; dispose() stops it.
  timer.unref();
  return { dispose: () => clearInterval(timer) };
}

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}
