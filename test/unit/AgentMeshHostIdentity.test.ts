import { describe, expect, it, vi } from 'vitest';
import {
  getHostIdentity,
  osProcessStartMs,
  isHostAlive,
  START_TIME_TOLERANCE_MS,
  START_TIME_UNKNOWN,
  type HostId,
  type HostLivenessDeps,
} from '../../src/agentMesh/state/hostIdentity';
import { windowIdFor } from '../../src/remote/RemoteWindowRegistry';

/** A deps object that models a pid→start-time table and a liveness set. */
function deps(opts: {
  alivePids?: Set<number>;
  startTimes?: Record<number, number>;
  selfPid?: number;
}): HostLivenessDeps {
  const alivePids = opts.alivePids ?? new Set<number>();
  return {
    selfPid: opts.selfPid ?? 999_999,
    isAlive: (pid) => alivePids.has(pid),
    processStartMs: (pid) => opts.startTimes?.[pid],
  };
}

describe('host identity (M1/M2 staleness primitive)', () => {
  it('a dead pid is not alive', () => {
    const d = deps({ alivePids: new Set([2]) });
    expect(isHostAlive({ pid: 1, startedAt: 1000 }, d)).toBe(false);
  });

  it('this host is always alive', () => {
    const d = deps({ alivePids: new Set([5]), selfPid: 5 });
    expect(isHostAlive({ pid: 5, startedAt: 12345 }, d)).toBe(true);
  });

  it('a live pid with a matching start time is alive', () => {
    const d = deps({ alivePids: new Set([7]), startTimes: { 7: 5000 } });
    expect(isHostAlive({ pid: 7, startedAt: 5000 }, d)).toBe(true);
  });

  it('a live pid within the start-time tolerance is alive (OS jitter)', () => {
    const d = deps({ alivePids: new Set([7]), startTimes: { 7: 5000 + 1000 } });
    expect(START_TIME_TOLERANCE_MS).toBeGreaterThanOrEqual(1000);
    expect(isHostAlive({ pid: 7, startedAt: 5000 }, d)).toBe(true);
  });

  it('a live pid whose start time no longer matches is DEAD (pid recycled)', () => {
    // Same pid, but the OS reports a start time hours later: the original host
    // is gone and the pid was reused. This is the PID-reuse guard.
    const d = deps({ alivePids: new Set([7]), startTimes: { 7: 5000 + 3_600_000 } });
    expect(isHostAlive({ pid: 7, startedAt: 5000 }, d)).toBe(false);
  });

  it('a live pid with an unknown start time is treated as alive (unprovable death)', () => {
    const d = deps({ alivePids: new Set([7]) }); // no startTimes
    expect(isHostAlive({ pid: 7, startedAt: 5000 }, d)).toBe(true);
  });

  it('getHostIdentity reports the calling host', () => {
    const d = deps({ alivePids: new Set([42]), startTimes: { 42: 777 }, selfPid: 42 });
    const id: HostId = getHostIdentity(d);
    expect(id.pid).toBe(42);
    expect(id.startedAt).toBe(777);
  });

  it(
    'a host whose own start-time read fails still writes one stable, believable time',
    { timeout: 15_000 }, // the OS read below spawns PowerShell on Windows, like the locale test
    async () => {
      // The read fails when the record is written and succeeds when another window
      // reads it back. The old `?? Date.now()` fallback was the moment of the call,
      // hours from the real start, so that other window saw
      // `|live - recorded| > START_TIME_TOLERANCE_MS`, called this live process a
      // recycled pid and took its lock (BL-067).
      //
      // `ownStartMs` is module state, so this test takes a fresh module: otherwise
      // an earlier test that read this pid successfully would fill the cache, the
      // failing reader would never run, and the test would pass whatever the code
      // did. Fake timers move the clock by hours between the two calls, which is
      // the real scenario and fails the old fallback deterministically.
      vi.resetModules();
      const fresh = await import('../../src/agentMesh/state/hostIdentity');
      vi.useFakeTimers();
      try {
        const failing = (): number | undefined => undefined;
        const first = fresh.getHostIdentity({ selfPid: process.pid, processStartMs: failing });
        vi.advanceTimersByTime(3 * 60 * 60 * 1000);
        const second = fresh.getHostIdentity({ selfPid: process.pid, processStartMs: failing });
        // One window, one identity: the id a window registers under never churns.
        expect(second.startedAt).toBe(first.startedAt);
        expect(windowIdFor(first)).toBe(windowIdFor(second));
        // And it is near the truth, so a window that CAN read the OS time agrees.
        // macOS has no /proc, so there is nothing to agree with there.
        const real = fresh.osProcessStartMs(process.pid);
        if (real !== undefined) {
          expect(Math.abs(first.startedAt - real)).toBeLessThan(fresh.START_TIME_TOLERANCE_MS);
          const alive = fresh.isHostAlive(
            { pid: first.pid, startedAt: first.startedAt },
            {
              selfPid: 999_999,
              isAlive: () => true,
              processStartMs: () => real,
            },
          );
          expect(alive).toBe(true);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('a foreign pid whose start time cannot be read is recorded as unknown, not as now', () => {
    // Another pid has no uptime to estimate from, so the honest record is
    // "unknown", and isHostAlive waits on it instead of declaring the pid recycled.
    const id = getHostIdentity({ selfPid: 7, processStartMs: () => undefined });
    expect(id.startedAt).toBe(START_TIME_UNKNOWN);
    const d = deps({ alivePids: new Set([7]), startTimes: { 7: 5_000_000 } });
    expect(isHostAlive({ pid: 7, startedAt: START_TIME_UNKNOWN }, d)).toBe(true);
  });
});

// macOS has no /proc, so the reader reports unknown there by design.
describe.skipIf(process.platform === 'darwin')('osProcessStartMs (real OS)', () => {
  it('reads this process start time in any locale', { timeout: 15_000 }, () => {
    // Windows once returned the locale-formatted date (Greek on the dev box),
    // which Date.parse could not read — the PID-reuse guard was silently off.
    const started = Date.now() - process.uptime() * 1000;
    const ms = osProcessStartMs(process.pid);
    expect(ms).toBeTypeOf('number');
    expect(Math.abs((ms as number) - started)).toBeLessThan(10_000);
  });
});
