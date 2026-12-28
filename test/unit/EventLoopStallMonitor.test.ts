import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { startEventLoopStallMonitor } from '../../src/util/eventLoopStallMonitor';

const START = Date.parse('2026-12-28T09:00:00.000Z');
const INTERVAL = 500;

describe('startEventLoopStallMonitor', () => {
  let clock: number;
  let logger: { info: Mock<(msg: string) => void>; warn: Mock<(msg: string) => void> };

  beforeEach(() => {
    vi.useFakeTimers();
    clock = START;
    logger = { info: vi.fn<(msg: string) => void>(), warn: vi.fn<(msg: string) => void>() };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** One interval tick that arrives `drift` ms late: the injected clock jumps
   *  ahead by the interval plus the drift, then the fake timer fires once. */
  function tickWithDrift(drift: number): void {
    clock += INTERVAL + drift;
    vi.advanceTimersByTime(INTERVAL);
  }

  function start() {
    return startEventLoopStallMonitor({
      intervalMs: INTERVAL,
      thresholdMs: 1000,
      sleepJumpMs: 300_000,
      now: () => clock,
      logger,
    });
  }

  it('a 1000 ms blocked loop logs exactly one warning naming the gap', () => {
    const monitor = start();
    tickWithDrift(1000);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      `[event-loop] blocked ~1000 ms between ${new Date(START + INTERVAL).toISOString()} and ${new Date(START + INTERVAL + 1000).toISOString()}`,
    );
    expect(logger.info).not.toHaveBeenCalled();
    monitor.dispose();
  });

  it('a 999 ms drift logs nothing', () => {
    const monitor = start();
    tickWithDrift(999);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
    monitor.dispose();
  });

  it('a drift of 300000 ms is a sleep or resume: one info line, no warning', () => {
    const monitor = start();
    tickWithDrift(300_000);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(
      '[event-loop] clock jumped ~300000 ms (sleep or resume)',
    );
    expect(logger.warn).not.toHaveBeenCalled();
    monitor.dispose();
  });

  it('an on-time tick logs nothing, and a later stall is measured from the previous tick', () => {
    const monitor = start();
    tickWithDrift(0);
    tickWithDrift(0);
    expect(logger.warn).not.toHaveBeenCalled();
    tickWithDrift(2000);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain('blocked ~2000 ms');
    monitor.dispose();
  });

  it('after dispose no further ticks log', () => {
    const monitor = start();
    monitor.dispose();
    tickWithDrift(5000);
    tickWithDrift(400_000);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
