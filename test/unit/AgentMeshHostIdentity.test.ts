import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  forgetProcessStartMs,
  getHostIdentity,
  osProcessStartMs,
  osProcessStartMsAsync,
  parseDarwinProcessStartMs,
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
        // The check below runs only when this platform's reader answers; a reader
        // that cannot (an OS with no start-time read) leaves `real` undefined.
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

// Every shipped platform now has a reader: /proc on Linux, `ps` on macOS,
// PowerShell on Windows. A reader that answers must be near the truth.
describe('osProcessStartMs (real OS)', () => {
  // The per-pid cache would answer a second read inside the TTL, so each real-OS test
  // starts PowerShell again: otherwise the async test passes without ever reaching it.
  beforeEach(() => forgetProcessStartMs(process.pid));

  it('reads this process start time in any locale', { timeout: 15_000 }, () => {
    // Windows once returned the locale-formatted date (Greek on the dev box),
    // which Date.parse could not read — the PID-reuse guard was silently off.
    const started = Date.now() - process.uptime() * 1000;
    const ms = osProcessStartMs(process.pid);
    expect(ms).toBeTypeOf('number');
    expect(Math.abs((ms as number) - started)).toBeLessThan(10_000);
  });

  it('the nonblocking reader answers for this process too', { timeout: 30_000 }, async () => {
    // The remote-media ledger sweep goes through the async reader, so this is
    // the exact path BL-095 relies on to catch a recycled pid.
    const started = Date.now() - process.uptime() * 1000;
    const ms = await osProcessStartMsAsync(process.pid);
    expect(ms).toBeTypeOf('number');
    expect(Math.abs((ms as number) - started)).toBeLessThan(10_000);
  });
});

describe('parseDarwinProcessStartMs (the macOS `ps -o lstart=` parse)', () => {
  // These are the bytes `ps -p <pid> -o lstart=` writes under LC_ALL=C, so the
  // parse is pinned on every platform, not only on the one that runs `ps`.
  it('reads a full date line, trailing newline included', () => {
    const ms = parseDarwinProcessStartMs('Sun Dec 13 23:14:15 2026\n');
    expect(ms).toBe(Date.parse('Sun Dec 13 23:14:15 2026'));
    expect(ms).toBeGreaterThan(0);
  });

  it('reads a single-digit day, where ps pads the date with a second space', () => {
    const ms = parseDarwinProcessStartMs('Mon Dec  7 09:05:01 2026\n');
    expect(ms).toBe(Date.parse('Mon Dec  7 09:05:01 2026'));
    expect(ms).toBeGreaterThan(0);
  });

  it('reports nothing for an empty or whitespace-only line (the pid is gone)', () => {
    expect(parseDarwinProcessStartMs('')).toBeUndefined();
    expect(parseDarwinProcessStartMs('\n')).toBeUndefined();
    expect(parseDarwinProcessStartMs('   \n')).toBeUndefined();
  });

  it('reports nothing for text that is not a date', () => {
    expect(parseDarwinProcessStartMs('ps: unknown process id\n')).toBeUndefined();
    expect(parseDarwinProcessStartMs('not a date at all')).toBeUndefined();
  });
});
