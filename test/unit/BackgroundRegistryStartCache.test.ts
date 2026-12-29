import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  forgetProcessStartMs,
  osProcessStartMsAsync,
} from '../../src/agentMesh/state/hostIdentity';
import { BackgroundRegistry } from '../../src/tools/backgroundRegistry';

// The registry reads start times through the per-pid cache (no injected reader).
// The OS table is replaced so every PowerShell read is counted, and the cache is
// primed with an earlier process that held the same pid.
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
  return { startByPid, execFile };
});

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execFile: mocks.execFile,
}));

const OWNER_PID = 43_010;
const CHILD_PID = 43_011;
const START = 1_700_000_000_000;
const HOUR = 3_600_000;
const root = path.join(process.cwd(), '.test-tmp', 'background-registry-start-cache');
const REAL_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform');

function registryWith(alive: readonly number[], killTree: (pid: number) => Promise<void>) {
  return new BackgroundRegistry(root, {
    isAlive: (pid) => alive.includes(pid),
    killTree,
    owner: { pid: OWNER_PID, startedAt: START },
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  });
}

async function registerChild(registry: BackgroundRegistry): Promise<void> {
  await registry.register({
    id: 'exec-00000000-0000-4000-8000-000000000001',
    pid: CHILD_PID,
    processStartedAt: START,
    command: 'node',
    args: [],
  });
}

const entryFiles = (): string[] => {
  try {
    return fs.readdirSync(root).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
};

beforeEach(() => {
  mocks.startByPid.clear();
  forgetProcessStartMs(OWNER_PID);
  forgetProcessStartMs(CHILD_PID);
  Object.defineProperty(process, 'platform', { value: 'win32' });
});

afterEach(() => {
  if (REAL_PLATFORM) Object.defineProperty(process, 'platform', REAL_PLATFORM);
  fs.rmSync(root, { recursive: true, force: true });
});

describe('background registry reads a cached pid start time again before it condemns a pid', () => {
  it('a reused owner pid whose new process matches the record is alive: nothing is reaped', async () => {
    // The cache holds an earlier process that held the owner's pid.
    mocks.startByPid.set(OWNER_PID, START - HOUR);
    await osProcessStartMsAsync(OWNER_PID);
    // The OS now reports the owner process the record was written by.
    mocks.startByPid.set(OWNER_PID, START);
    // The child is a real orphan: alive, same start as its record.
    mocks.startByPid.set(CHILD_PID, START);

    const killTree = vi.fn(async () => {});
    const registry = registryWith([OWNER_PID, CHILD_PID], killTree);
    await registerChild(registry);
    await registry.reap();

    expect(killTree).not.toHaveBeenCalled();
    expect(entryFiles()).toHaveLength(1);
  });

  it('a dead owner whose child pid still shows the recorded start is killed once, through the cached reader', async () => {
    // The cache and the OS agree on the recorded start, so the fresh reading matches: reap must kill.
    mocks.startByPid.set(CHILD_PID, START);
    await osProcessStartMsAsync(CHILD_PID);

    const killTree = vi.fn(async () => {});
    const registry = registryWith([CHILD_PID], killTree);
    await registerChild(registry);
    await registry.reap();

    expect(killTree).toHaveBeenCalledTimes(1);
    expect(killTree).toHaveBeenCalledWith(CHILD_PID);
  });

  it('a dead owner whose child pid was reused inside the cache TTL is not killed', async () => {
    // The cache still holds the recorded start, so a cached read would match the record.
    // The OS now reports a different process on the child pid that started an hour later.
    mocks.startByPid.set(CHILD_PID, START);
    await osProcessStartMsAsync(CHILD_PID);
    mocks.startByPid.set(CHILD_PID, START + HOUR);

    const killTree = vi.fn(async () => {});
    const registry = registryWith([CHILD_PID], killTree);
    await registerChild(registry);
    await registry.reap();

    expect(killTree).not.toHaveBeenCalled();
  });
});
