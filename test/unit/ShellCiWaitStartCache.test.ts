import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetProcessStartMs } from '../../src/agentMesh/state/hostIdentity';
import { ciLockHolderIsLive } from '../../src/tools/shellCiWait';

// A reused pid is the case under test: the per-pid cache holds the start time
// of an earlier process, and the CI lock was written by the process that now
// owns the pid. The OS table is replaced so both spawns are counted.
const mocks = vi.hoisted(() => {
  const startByPid = new Map<number, number>();
  const readStdout = (args: readonly string[]): string => {
    const pid = Number(/ProcessId=(\d+)/u.exec(args.join(' '))?.[1]);
    const startMs = startByPid.get(pid);
    if (startMs === undefined) throw new Error('no such process');
    return `${startMs}\r\n`;
  };
  const asyncRead = vi.fn(async (_file: string, args: string[]) => ({
    stdout: readStdout(args),
    stderr: '',
  }));
  const execFile = Object.assign(vi.fn(), {
    [Symbol.for('nodejs.util.promisify.custom')]: asyncRead,
  });
  return { startByPid, asyncRead, execFile };
});

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execFile: mocks.execFile,
}));

const PID = 43_001;
const START = 1_700_000_000_000;
const HOUR = 3_600_000;
const REAL_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(START + 10 * HOUR));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  mocks.startByPid.clear();
  mocks.asyncRead.mockClear();
  forgetProcessStartMs(PID);
});

afterEach(() => {
  vi.useRealTimers();
  if (REAL_PLATFORM) Object.defineProperty(process, 'platform', REAL_PLATFORM);
});

describe('CI lock holder liveness reads a cached pid start time again before it calls the pid recycled', () => {
  it('a reused pid whose new process matches the lock is live, not recycled', async () => {
    // The cache still holds the earlier process that owned PID.
    mocks.startByPid.set(PID, START - HOUR);
    await ciLockHolderIsLive({ pid: PID, startedAt: START }, { isAlive: () => true });
    // The OS now reports the process the lock was written by.
    mocks.startByPid.set(PID, START);
    await expect(
      ciLockHolderIsLive({ pid: PID, startedAt: START }, { isAlive: () => true }),
    ).resolves.toBe(true);
    expect(mocks.asyncRead).toHaveBeenCalledTimes(2);
  });

  it('a pid whose fresh reading still differs from the lock is recycled', async () => {
    mocks.startByPid.set(PID, START - HOUR);
    await ciLockHolderIsLive({ pid: PID, startedAt: START }, { isAlive: () => true });
    // Recorded start is an hour off the live process: no child, so no holder.
    await expect(
      ciLockHolderIsLive({ pid: PID, startedAt: START }, { isAlive: () => true }),
    ).resolves.toBe(false);
  });
});
