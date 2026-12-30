import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  forgetProcessStartMs,
  isHostAlive,
  isHostAliveAsync,
  osProcessStartMs,
  osProcessStartMsAsync,
  PROCESS_START_CACHE_TTL_MS,
  processStartMatches,
  processStartMatchesAsync,
  START_TIME_TOLERANCE_MS,
} from '../../src/agentMesh/state/hostIdentity';

// The PowerShell start-time read is the thing under test, so child_process is
// replaced: a pid -> start-time table answers both the sync and the async spawn.
const mocks = vi.hoisted(() => {
  const startByPid = new Map<number, number>();
  const readStdout = (args: readonly string[]): string => {
    const pid = Number(/ProcessId=(\d+)/u.exec(args.join(' '))?.[1]);
    const startMs = startByPid.get(pid);
    if (startMs === undefined) throw new Error('no such process');
    return `${startMs}\r\n`;
  };
  const execFileSync = vi.fn((_file: string, args: string[]) => readStdout(args));
  // promisify(execFile) binds at module load and takes this custom form, so the
  // async spawn is counted here, not on a plain execFile mock.
  const asyncRead = vi.fn(async (_file: string, args: string[]) => ({
    stdout: readStdout(args),
    stderr: '',
  }));
  const execFile = Object.assign(vi.fn(), {
    [Symbol.for('nodejs.util.promisify.custom')]: asyncRead,
  });
  return { startByPid, execFileSync, execFile, asyncRead };
});

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execFileSync: mocks.execFileSync,
  execFile: mocks.execFile,
}));

const PID = 41_001;
const PID_B = 41_002;
const START = 1_700_000_000_000;
const SELF = 1;
const REAL_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform');
const alwaysAlive = { isAlive: () => true, selfPid: SELF };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(START + 3_600_000));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  mocks.startByPid.clear();
  mocks.execFileSync.mockClear();
  mocks.asyncRead.mockClear();
  forgetProcessStartMs(PID);
  forgetProcessStartMs(PID_B);
});

afterEach(() => {
  vi.useRealTimers();
  if (REAL_PLATFORM) Object.defineProperty(process, 'platform', REAL_PLATFORM);
});

describe('Windows start time: the sync reader is cached per pid', () => {
  it('reads PowerShell once per pid, then answers from the cache', () => {
    mocks.startByPid.set(PID, START);
    expect(osProcessStartMs(PID)).toBe(START);
    expect(osProcessStartMs(PID)).toBe(START);
    expect(mocks.execFileSync).toHaveBeenCalledTimes(1);
  });

  it('re-reads once the TTL has lapsed, so a reused pid is seen', () => {
    mocks.startByPid.set(PID, START);
    osProcessStartMs(PID);
    vi.advanceTimersByTime(PROCESS_START_CACHE_TTL_MS);
    mocks.startByPid.set(PID, START + 999_000);
    expect(osProcessStartMs(PID)).toBe(START + 999_000);
    expect(mocks.execFileSync).toHaveBeenCalledTimes(2);
  });

  it('a failed read is not cached, so the next call asks again', () => {
    expect(osProcessStartMs(PID)).toBeUndefined();
    mocks.startByPid.set(PID, START);
    expect(osProcessStartMs(PID)).toBe(START);
    expect(mocks.execFileSync).toHaveBeenCalledTimes(2);
  });
});

describe('Windows start time: the async reader shares the same per-pid cache', () => {
  it('an async read fills the cache that the sync reader then uses', async () => {
    mocks.startByPid.set(PID, START);
    await expect(osProcessStartMsAsync(PID)).resolves.toBe(START);
    expect(osProcessStartMs(PID)).toBe(START);
    expect(mocks.asyncRead).toHaveBeenCalledTimes(1);
    expect(mocks.execFileSync).not.toHaveBeenCalled();
  });

  it('a sync read fills the cache that the async reader then uses', async () => {
    mocks.startByPid.set(PID, START);
    osProcessStartMs(PID);
    await expect(osProcessStartMsAsync(PID)).resolves.toBe(START);
    expect(mocks.asyncRead).not.toHaveBeenCalled();
  });
});

describe('isHostAlive never condemns a host on a cached reading', () => {
  it('a dead pid is not alive, and its cached reading is dropped', () => {
    mocks.startByPid.set(PID, START);
    osProcessStartMs(PID);
    expect(
      isHostAlive({ pid: PID, startedAt: START }, { isAlive: () => false, selfPid: SELF }),
    ).toBe(false);
    // The reading was dropped with the dead pid, so the next read goes to the OS.
    osProcessStartMs(PID);
    expect(mocks.execFileSync).toHaveBeenCalledTimes(2);
  });

  it('a cached reading that differs from the record is re-read before the host is called recycled', () => {
    // The cache holds an earlier process that had this pid; the live process is
    // the recorded host, so a fresh OS reading must keep it alive.
    mocks.startByPid.set(PID, START - 5 * START_TIME_TOLERANCE_MS);
    osProcessStartMs(PID);
    mocks.startByPid.set(PID, START);
    expect(isHostAlive({ pid: PID, startedAt: START }, alwaysAlive)).toBe(true);
    expect(mocks.execFileSync).toHaveBeenCalledTimes(2);
  });

  it('a reused pid reads as the old process only until the cache TTL lapses', () => {
    // The cache matches the record, so it is trusted for up to the TTL: this is
    // the documented residual window. Once it lapses, the OS reading is used.
    mocks.startByPid.set(PID, START);
    osProcessStartMs(PID);
    mocks.startByPid.set(PID, START + 3 * 3_600_000);
    expect(isHostAlive({ pid: PID, startedAt: START }, alwaysAlive)).toBe(true);
    vi.advanceTimersByTime(PROCESS_START_CACHE_TTL_MS);
    expect(isHostAlive({ pid: PID, startedAt: START }, alwaysAlive)).toBe(false);
  });

  it('the async liveness check re-reads a mismatched cached start the same way', async () => {
    mocks.startByPid.set(PID_B, START - 5 * START_TIME_TOLERANCE_MS);
    await osProcessStartMsAsync(PID_B);
    mocks.startByPid.set(PID_B, START);
    await expect(isHostAliveAsync({ pid: PID_B, startedAt: START }, alwaysAlive)).resolves.toBe(
      true,
    );
    expect(mocks.asyncRead).toHaveBeenCalledTimes(2);
  });
});

describe('processStartMatches re-reads only a cached reading', () => {
  it('an uncached mismatch is a real answer: one spawn, no re-read', () => {
    mocks.startByPid.set(PID, START - 5 * START_TIME_TOLERANCE_MS);
    expect(processStartMatches(PID, START)).toBe(false);
    expect(mocks.execFileSync).toHaveBeenCalledTimes(1);
  });

  it('a cached mismatch is re-read, and an unreadable re-read is unknown', () => {
    mocks.startByPid.set(PID, START - 5 * START_TIME_TOLERANCE_MS);
    osProcessStartMs(PID);
    mocks.startByPid.delete(PID);
    expect(processStartMatches(PID, START)).toBeUndefined();
    expect(mocks.execFileSync).toHaveBeenCalledTimes(2);
  });

  it('an injected reader is treated as uncached: no second read', async () => {
    const read = vi.fn((_pid: number) => START - 5 * START_TIME_TOLERANCE_MS);
    expect(processStartMatches(PID, START, read)).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    await expect(
      processStartMatchesAsync(PID, START, async () => START - 5 * START_TIME_TOLERANCE_MS),
    ).resolves.toBe(false);
    expect(mocks.asyncRead).not.toHaveBeenCalled();
  });
});

describe('Windows start time: the sync cache TTL runs from when the read began', () => {
  it('a sync reading expires TTL after its spawn started, not after it finished', () => {
    mocks.startByPid.set(PID, START);
    // The spawn takes 4.9 s, so it finishes well inside the TTL measured from its start.
    mocks.execFileSync.mockImplementationOnce(() => {
      vi.advanceTimersByTime(PROCESS_START_CACHE_TTL_MS - 100);
      return `${START}\r\n`;
    });
    expect(osProcessStartMs(PID)).toBe(START);
    // 5.1 s after the read began, but only 0.2 s after it finished.
    vi.advanceTimersByTime(200);
    expect(osProcessStartMs(PID)).toBe(START);

    expect(mocks.execFileSync).toHaveBeenCalledTimes(2);
  });
});

describe('Windows start time: the cache TTL runs from when the read began', () => {
  it('a reading expires TTL after its spawn started, not after it finished', async () => {
    mocks.startByPid.set(PID, START);
    // The spawn takes 4.9 s, so it finishes well inside the TTL measured from its start.
    mocks.asyncRead.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(PROCESS_START_CACHE_TTL_MS - 100);
      return { stdout: `${START}\r\n`, stderr: '' };
    });
    await osProcessStartMsAsync(PID);
    // 5.1 s after the read began, but only 0.2 s after it finished.
    vi.advanceTimersByTime(200);
    await osProcessStartMsAsync(PID);

    expect(mocks.asyncRead).toHaveBeenCalledTimes(2);
  });
});
