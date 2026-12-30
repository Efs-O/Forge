import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A spawn in this file throws and is recorded; afterEach asserts that none happened.
const spawns = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock('../../src/util/processSpawn', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/util/processSpawn')>()),
  spawnAndWait: async (...args: unknown[]) => {
    spawns.calls.push(args);
    throw new Error('unexpected process spawn in a jobs test');
  },
}));

import { JobScheduler } from '../../src/jobs/JobScheduler';
import { JobStore } from '../../src/jobs/JobStore';
import { PowerControl } from '../../src/system/PowerControl';
import { FileLease } from '../../src/util/FileLease';

let jobsRoot: string;
let power: PowerControl;
let scheduler: JobScheduler | undefined;
let toasts: string[];

function makeScheduler(): JobScheduler {
  return new JobScheduler({
    store: new JobStore(jobsRoot),
    power,
    getConfig: () => ({ allowedHosts: ['api.github.com'], maxConcurrent: 2 }),
    workspaceId: 'ws',
    instanceId: 'inst',
    leaseDirectory: jobsRoot,
    outboxDir: path.join(jobsRoot, 'outbox'),
    now: () => new Date(Date.parse('2026-01-01T00:00:00')),
    busy: () => undefined,
    summarize: async () => 'SUMMARY',
    notifyLocal: (message) => toasts.push(message),
    tickMs: 30_000,
  });
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A real lease, taken before the test installs its spy on FileLease.acquire. */
function takeRealLease(): Promise<FileLease> {
  return FileLease.acquire({
    directory: jobsRoot,
    key: 'jobs-scheduler',
    workspaceId: 'ws',
    instanceId: 'real',
    onLost: () => undefined,
  });
}

beforeEach(async () => {
  // Long form: libuv's Windows dir watcher asserts on an 8.3 short path.
  jobsRoot = fs.realpathSync.native(
    await fs.promises.mkdtemp(path.join(os.tmpdir(), 'forge-jobs-stop-')),
  );
  power = new PowerControl();
  toasts = [];
  spawns.calls = [];
});

afterEach(async () => {
  await scheduler?.stop();
  scheduler = undefined;
  vi.restoreAllMocks();
  await fs.promises.rm(jobsRoot, { recursive: true, force: true });
  expect(spawns.calls).toEqual([]);
});

describe('JobScheduler stop during start (lease taken after stop)', () => {
  it('a stop while the lease is pending releases it once it arrives, with no spawn and no timer', async () => {
    const lease = await takeRealLease();
    const release = vi.spyOn(lease, 'release');
    const pending = deferred<FileLease>();
    vi.spyOn(FileLease, 'acquire').mockReturnValueOnce(pending.promise);
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const setScheduledWakes = vi.spyOn(power, 'setScheduledWakes');
    scheduler = makeScheduler();

    const starting = scheduler.start({ immediate: false });
    const stopping = scheduler.stop();
    pending.resolve(lease);
    await stopping;

    expect(await starting).toBe(false);
    expect(release).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(setScheduledWakes).not.toHaveBeenCalled();
  });

  it('a stop right after the lease resolves waits for the wake reconcile before it releases the lease', async () => {
    const lease = await takeRealLease();
    const release = vi.spyOn(lease, 'release');
    vi.spyOn(FileLease, 'acquire').mockResolvedValueOnce(lease);
    const reconciled = deferred<void>();
    const setScheduledWakes = vi
      .spyOn(power, 'setScheduledWakes')
      .mockReturnValue(reconciled.promise);
    scheduler = makeScheduler();

    const starting = scheduler.start({ immediate: false });
    await vi.waitFor(() => expect(setScheduledWakes).toHaveBeenCalledTimes(1));
    const stopping = scheduler.stop();
    await new Promise<void>((done) => setImmediate(done));
    expect(release).not.toHaveBeenCalled();

    reconciled.resolve();
    await stopping;
    expect(release).toHaveBeenCalledTimes(1);
    expect(await starting).toBe(true);
  });

  it('a start after stop takes no lease and leaves none behind', async () => {
    const acquire = vi.spyOn(FileLease, 'acquire');
    scheduler = makeScheduler();
    await scheduler.stop();

    expect(await scheduler.start({ immediate: false })).toBe(false);
    expect(acquire).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(jobsRoot, 'jobs-scheduler.lease.json'))).toBe(false);
  });

  it('two overlapping stops both resolve only after the lease is released', async () => {
    const lease = await takeRealLease();
    const release = vi.spyOn(lease, 'release');
    const pending = deferred<FileLease>();
    vi.spyOn(FileLease, 'acquire').mockReturnValueOnce(pending.promise);
    scheduler = makeScheduler();

    const starting = scheduler.start({ immediate: false });
    const first = scheduler.stop();
    const second = scheduler.stop();
    let secondDone = false;
    void second.then(() => {
      secondDone = true;
    });
    await new Promise<void>((done) => setImmediate(done));
    expect(secondDone).toBe(false);

    pending.resolve(lease);
    await second;
    expect(release).toHaveBeenCalledTimes(1);
    await first;
    expect(await starting).toBe(false);
  });

  it('a stop whose release failed is retried by the next stop, which then removes the lease', async () => {
    const lease = await takeRealLease();
    const release = vi
      .spyOn(lease, 'release')
      .mockRejectedValueOnce(new Error('EBUSY: lease locked'));
    vi.spyOn(FileLease, 'acquire').mockResolvedValueOnce(lease);
    vi.spyOn(power, 'setScheduledWakes').mockResolvedValue(undefined);
    scheduler = makeScheduler();
    await scheduler.start({ immediate: false });

    await expect(scheduler.stop()).rejects.toThrow('EBUSY');
    await scheduler.stop();

    expect(release).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(path.join(jobsRoot, 'jobs-scheduler.lease.json'))).toBe(false);
  });
});
