import * as fs from 'fs/promises';
import { randomUUID } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const renameRace = vi.hoisted(() => ({
  leasePath: '',
  delayed: false,
  entered: undefined as (() => void) | undefined,
  release: undefined as (() => void) | undefined,
  /** A path whose rename fails with a real EPERM, so a test can reach the
   *  stale-recovery catch without racing a second window for it. */
  throwOn: '',
  /** One-shot: runs just before the next read of `file`, so a test can make the
   *  heartbeat's own read see a vanished or foreign lease file, with no race. */
  beforeRead: undefined as { file: string; run: () => Promise<void> } | undefined,
  /** A path whose unlink fails with a real EPERM (orphan-temp cleanup). */
  unlinkThrowOn: '',
  /** One-shot: runs just before the next exclusive (`wx`) open of `file`, so a
   *  test can have another holder create the lease in the gap before our create. */
  beforeWxOpen: undefined as { file: string; run: () => Promise<void> } | undefined,
  /** Reads of a path that fail with a real EPERM this many times, so a test can
   *  make heartbeats fail transiently without racing anything else. Each failed
   *  heartbeat consumes exactly one read (its own first), so the remaining
   *  count lines up with heartbeats, not reads. */
  readFailures: undefined as { file: string; remaining: number } | undefined,
}));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    readFile: async (file: string, encoding: BufferEncoding) => {
      const hook = renameRace.beforeRead;
      if (hook && hook.file === file) {
        renameRace.beforeRead = undefined;
        await hook.run();
      }
      if (
        renameRace.readFailures &&
        renameRace.readFailures.file === file &&
        renameRace.readFailures.remaining > 0
      ) {
        renameRace.readFailures.remaining -= 1;
        throw Object.assign(new Error(`EPERM: operation not permitted, read '${file}'`), {
          code: 'EPERM',
        });
      }
      return actual.readFile(file, encoding);
    },
    open: async (file: string, flags: string, mode: number) => {
      const hook = renameRace.beforeWxOpen;
      if (hook && hook.file === file && flags === 'wx') {
        renameRace.beforeWxOpen = undefined;
        await hook.run();
      }
      return actual.open(file, flags, mode);
    },
    unlink: async (file: string) => {
      if (renameRace.unlinkThrowOn === file) {
        throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${file}'`), {
          code: 'EPERM',
        });
      }
      return actual.unlink(file);
    },
    rename: async (oldPath: string, newPath: string) => {
      if (renameRace.throwOn === oldPath) {
        throw Object.assign(
          new Error(`EPERM: operation not permitted, rename '${oldPath}' -> '${newPath}'`),
          { code: 'EPERM' },
        );
      }
      if (oldPath === renameRace.leasePath && !renameRace.delayed) {
        renameRace.delayed = true;
        renameRace.entered?.();
        await new Promise<void>((resolve) => {
          renameRace.release = resolve;
        });
      }
      return actual.rename(oldPath, newPath);
    },
  };
});

import { FileLease, FileLeaseError, FileLeaseHeldError } from '../../src/util/FileLease';
import { getLogger } from '../../src/util/logger';

describe('FileLease stale recovery', () => {
  let directory: string | undefined;

  afterEach(async () => {
    renameRace.leasePath = '';
    renameRace.delayed = false;
    renameRace.entered = undefined;
    renameRace.release = undefined;
    renameRace.throwOn = '';
    if (directory) await fs.rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it('does not move away a fresh lease that won during stale recovery', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-file-lease-'));
    const leasePath = path.join(directory, 'shared.lease.json');
    renameRace.leasePath = leasePath;
    await fs.writeFile(
      leasePath,
      JSON.stringify({
        version: 1,
        key: 'shared',
        token: randomUUID(),
        pid: 1,
        processStartedAt: 0,
        instanceId: 'dead-owner',
        workspaceId: 'workspace',
        heartbeatAt: 0,
      }),
    );

    const firstRenameEntered = new Promise<void>((resolve) => {
      renameRace.entered = resolve;
    });

    const options = (instanceId: string) => ({
      directory: directory as string,
      key: 'shared',
      workspaceId: 'workspace',
      instanceId,
      heartbeatMs: 60_000,
      staleAfterMs: 1,
      onLost: () => {},
    });
    const delayed = FileLease.acquire(options('first'));
    await firstRenameEntered;
    const winner = await FileLease.acquire(options('second'));
    renameRace.release?.();
    const outcomes = await Promise.allSettled([delayed, Promise.resolve(winner)]);

    const acquired = outcomes.flatMap((outcome) =>
      outcome.status === 'fulfilled' ? [outcome.value] : [],
    );
    const refused = outcomes.flatMap((outcome) =>
      outcome.status === 'rejected' ? [outcome.reason] : [],
    );
    expect(acquired).toHaveLength(1);
    expect(refused).toHaveLength(1);
    // The loser was refused because the other window holds the lease, so it is
    // the held subclass: the second window reports that as "the other window is
    // serving", not as a remote start failure.
    expect(refused[0]).toBeInstanceOf(FileLeaseHeldError);
    expect(refused[0]).toBeInstanceOf(FileLeaseError);
    expect(await acquired[0]?.verify()).toBe(true);
    await acquired[0]?.release();
  });

  it('a lease caught half-written is live until its mtime goes stale (U19-04)', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-file-lease-'));
    const leasePath = path.join(directory, 'shared.lease.json');
    // Another window's `wx` create, seen before its JSON landed.
    await fs.writeFile(leasePath, '{"version":1,"ke');
    const options = {
      directory,
      key: 'shared',
      workspaceId: 'workspace',
      instanceId: 'second',
      heartbeatMs: 60_000,
      staleAfterMs: 20_000,
      onLost: () => {},
    };
    await expect(FileLease.acquire(options)).rejects.toThrow('already owned by another window');
    expect(await fs.readFile(leasePath, 'utf8')).toBe('{"version":1,"ke');

    // The same garbage left by a crash mid-write is reclaimed once stale.
    await fs.utimes(leasePath, new Date(0), new Date(0));
    const lease = await FileLease.acquire(options);
    expect(await lease.verify()).toBe(true);
    await lease.release();
  });
});

describe('FileLease.acquire error classes', () => {
  let directory: string | undefined;

  afterEach(async () => {
    renameRace.throwOn = '';
    if (directory) await fs.rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  const options = () => ({
    directory: directory as string,
    key: 'shared',
    workspaceId: 'workspace',
    instanceId: 'second',
    heartbeatMs: 60_000,
    onLost: () => {},
  });

  /** A lease record as `acquire` would have written it, at a chosen heartbeat. */
  async function writeLease(heartbeatAt: number): Promise<void> {
    await fs.writeFile(
      path.join(directory as string, 'shared.lease.json'),
      JSON.stringify({
        version: 1,
        key: 'shared',
        token: randomUUID(),
        pid: 1,
        processStartedAt: 0,
        instanceId: 'serving-window',
        workspaceId: 'workspace',
        heartbeatAt,
      }),
    );
  }

  /** The second window's remote start answers this one with "Telegram stays
   *  connected in the other window", so it has to be tellable from every other
   *  lease problem. */
  it('a lease another window is still signing rejects with the held subclass', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-classes-'));
    await writeLease(Date.now());
    const failure = await FileLease.acquire(options()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(FileLeaseHeldError);
    expect(failure).toBeInstanceOf(FileLeaseError);
    expect(String(failure)).toContain('already owned by another window');
  });

  /** Stale recovery that fails is not "somebody else holds it": this window
   *  could not reclaim the record, and the owner has to see the difference. */
  it('a stale lease whose recovery itself fails is a plain FileLeaseError', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-classes-'));
    await writeLease(0);
    renameRace.throwOn = path.join(directory, 'shared.lease.json');
    const failure = await FileLease.acquire({
      ...options(),
      staleAfterMs: 1,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(FileLeaseError);
    expect(failure).not.toBeInstanceOf(FileLeaseHeldError);
    expect(String(failure)).toContain('could not safely recover a stale lease');
  });
});

describe('FileLease.isHeld', () => {
  let directory: string | undefined;
  afterEach(async () => {
    if (directory) await fs.rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  /** A lease record as `acquire` would have written it, at a chosen heartbeat. */
  async function writeLease(filePath: string, heartbeatAt: number, key = 'shared'): Promise<void> {
    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        key,
        token: randomUUID(),
        pid: 1,
        processStartedAt: 0,
        instanceId: 'serving-window',
        workspaceId: 'workspace',
        heartbeatAt,
      }),
    );
  }

  /**
   * The point of the peek is that a window which is only asking pays one read.
   * A `RemoteTransportManager.startTransport` attempt writes the shared remote
   * state before it tries the lease, so a check that left files, renames or a
   * fresh modified time behind it would cost every other window a re-read of the
   * whole state on every tick — the cost the plan's audit 3.3 refuses heartbeat
   * writes for.
   */
  it('a fresh heartbeat is held, and the read writes nothing', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-held-'));
    const leasePath = path.join(directory, 'shared.lease.json');
    await writeLease(leasePath, Date.now());
    const before = await fs.stat(leasePath);
    const bytesBefore = await fs.readFile(leasePath, 'utf8');
    const listingBefore = await fs.readdir(directory);

    expect(await FileLease.isHeld({ directory, key: 'shared' })).toBe(true);

    const after = await fs.stat(leasePath);
    expect(await fs.readFile(leasePath, 'utf8')).toBe(bytesBefore);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    // No `.tmp`, no `.stale-…`: a reader creates nothing, so it cannot leave a
    // window's folder full of the traces of its questions.
    expect(await fs.readdir(directory)).toEqual(listingBefore);
  });

  /** A caller that needs an answer in milliseconds cannot wait 20 s for the
   *  default horizon, so the budget is a parameter — and it is the same default
   *  `acquire` uses, or a peek that said "free" a second before the attempt was
   *  refused would have this window wait for a lease nobody is signing.
   */
  it('a heartbeat that has gone quiet is not held', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-held-'));
    const leasePath = path.join(directory, 'shared.lease.json');
    // 21 s against the shared 20 s default.
    await writeLease(leasePath, Date.now() - 21_000);
    expect(await FileLease.isHeld({ directory, key: 'shared' })).toBe(false);
    expect(await FileLease.isHeld({ directory, key: 'shared', staleAfterMs: 30_000 })).toBe(true);
    // A horizon small enough to test without sleeping: the same file is held or
    // free depending only on how old its sign is.
    // Seconds of margin, not milliseconds: a 40 ms margin lost under a loaded full run.
    await writeLease(leasePath, Date.now() - 10);
    expect(await FileLease.isHeld({ directory, key: 'shared', staleAfterMs: 5_000 })).toBe(true);
    await writeLease(leasePath, Date.now() - 10_000);
    expect(await FileLease.isHeld({ directory, key: 'shared', staleAfterMs: 5_000 })).toBe(false);
  });

  /** `acquire` makes the folder because it is about to write in it; a reader may
   *  not, or every window that is merely asking would leave one behind and every
   *  reader would then have to tell an empty folder from nobody serving.
   */
  it('nobody holding it means false, and the peek does not create the folder', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-held-'));
    const missingDirectory = path.join(directory, 'never-created');
    expect(await FileLease.isHeld({ directory: missingDirectory, key: 'shared' })).toBe(false);
    await expect(fs.stat(missingDirectory)).rejects.toThrow(/ENOENT/);

    const leases = path.join(directory, 'remote-leases');
    await fs.mkdir(leases, { recursive: true });
    expect(await FileLease.isHeld({ directory: leases, key: 'telegram' })).toBe(false);
    expect(await fs.readdir(leases)).toEqual([]);
  });

  /** The defect U19-04 is about, seen from the peek instead of the attempt: a
   *  record that cannot be read is another window's create caught between `wx`
   *  and its write, or garbage from a crash mid-write, and its modified time is
   *  the only sign of life left. Calling it dead would hand the lease to a second
   *  window while the first is still serving the chat.
   */
  it('a half-written lease is held until its modified time goes stale (U19-04)', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-held-'));
    const leasePath = path.join(directory, 'shared.lease.json');
    await fs.writeFile(leasePath, '{"version":1,"ke');
    expect(await FileLease.isHeld({ directory, key: 'shared' })).toBe(true);
    expect(await fs.readFile(leasePath, 'utf8')).toBe('{"version":1,"ke');
    await fs.utimes(leasePath, new Date(0), new Date(0));
    expect(await FileLease.isHeld({ directory, key: 'shared' })).toBe(false);
  });

  /** Characters a filesystem cannot take in a name are replaced, and the peek
   *  must look at the file `acquire` would have written, not at a name of its
   *  own: a peek that missed the file would say "free" and let a window write the
   *  shared state for nothing, which is the whole cost this check exists to pay.
   */
  it('a key with a colon in it is the same file acquire would use', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-held-'));
    await writeLease(
      path.join(directory, 'jobs_scheduler.lease.json'),
      Date.now(),
      'jobs:scheduler',
    );
    expect(await FileLease.isHeld({ directory, key: 'jobs:scheduler' })).toBe(true);
    expect(await FileLease.isHeld({ directory, key: 'jobs_scheduler' })).toBe(true);
    expect(await FileLease.isHeld({ directory, key: 'jobs' })).toBe(false);
  });

  /** The risk of adding a second path to one decision: a peek that disagrees with
   *  the attempt is worse than no peek, because a window that believed the lease
   *  was free would write shared state and then be refused anyway. So the two are
   *  asserted against each other, at each end of the horizon and with no file.
   */
  it('the peek and the attempt never disagree', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-held-'));
    const leasePath = path.join(directory, 'shared.lease.json');
    const options = {
      directory,
      key: 'shared',
      workspaceId: 'workspace',
      heartbeatMs: 60_000,
      onLost: () => undefined,
    };

    await writeLease(leasePath, Date.now());
    expect(await FileLease.isHeld(options)).toBe(true);
    await expect(FileLease.acquire({ ...options, instanceId: 'second' })).rejects.toThrow(
      'already owned by another window',
    );

    await writeLease(leasePath, Date.now() - 21_000);
    expect(await FileLease.isHeld(options)).toBe(false);
    const reclaimed = await FileLease.acquire({ ...options, instanceId: 'third' });
    expect(await reclaimed.verify()).toBe(true);
    await reclaimed.release();

    expect(await FileLease.isHeld(options)).toBe(false);
    const fresh = await FileLease.acquire({ ...options, instanceId: 'fourth' });
    expect(await FileLease.isHeld(options)).toBe(true);
    await fresh.release();
  });
});

describe('FileLease heartbeat keeps a vanished lease file, and sweeps orphan temps', () => {
  let directory: string | undefined;

  afterEach(async () => {
    renameRace.beforeRead = undefined;
    renameRace.unlinkThrowOn = '';
    renameRace.beforeWxOpen = undefined;
    vi.restoreAllMocks();
    if (directory) await fs.rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  const leaseFile = (): string => path.join(directory as string, 'shared.lease.json');
  const options = (onLost: (message: string) => void = () => {}) => ({
    directory: directory as string,
    key: 'shared',
    workspaceId: 'workspace',
    instanceId: 'holder',
    heartbeatMs: 10,
    onLost,
  });

  it('a lease file deleted between heartbeats is re-created with the same token, and nothing is lost', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-vanish-'));
    const warn = vi.spyOn(getLogger(), 'warn');
    const onLost = vi.fn();
    const lease = await FileLease.acquire(options(onLost));
    const { token } = JSON.parse(await fs.readFile(leaseFile(), 'utf8')) as { token: string };
    renameRace.beforeRead = { file: leaseFile(), run: () => fs.unlink(leaseFile()) };
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith('[lease] shared lease file was missing; re-created it'),
    );
    expect(onLost).not.toHaveBeenCalled();
    expect(lease.isLost()).toBe(false);
    const recreated = JSON.parse(await fs.readFile(leaseFile(), 'utf8')) as { token: string };
    expect(recreated.token).toBe(token);
    await lease.release();
  });

  it('a lease directory removed between heartbeats is re-created with the same token, and nothing is lost', async () => {
    // The lease lives in its own folder so the test can remove the whole folder.
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-dir-gone-'));
    const leaseDir = path.join(directory, 'leases');
    const file = path.join(leaseDir, 'shared.lease.json');
    const warn = vi.spyOn(getLogger(), 'warn');
    const onLost = vi.fn();
    const lease = await FileLease.acquire({ ...options(onLost), directory: leaseDir });
    const { token } = JSON.parse(await fs.readFile(file, 'utf8')) as { token: string };
    renameRace.beforeRead = {
      file,
      run: () => fs.rm(leaseDir, { recursive: true, force: true }),
    };
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith('[lease] shared lease file was missing; re-created it'),
    );
    expect(onLost).not.toHaveBeenCalled();
    expect(lease.isLost()).toBe(false);
    const recreated = JSON.parse(await fs.readFile(file, 'utf8')) as { token: string };
    expect(recreated.token).toBe(token);
    await lease.release();
  });

  it('after release() the lease reads as lost, and onLost is not called', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-release-'));
    const onLost = vi.fn();
    const lease = await FileLease.acquire(options(onLost));
    await lease.release();
    expect(lease.isLost()).toBe(true);
    expect(onLost).not.toHaveBeenCalled();
  });

  it('a foreign record in place of the lease makes the heartbeat lose it, and the foreign record stays', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-foreign-'));
    const onLost = vi.fn();
    const lease = await FileLease.acquire(options(onLost));
    const foreign = {
      version: 1,
      key: 'shared',
      token: randomUUID(),
      pid: 1,
      processStartedAt: 0,
      instanceId: 'other-window',
      workspaceId: 'workspace',
      heartbeatAt: Date.now(),
    };
    renameRace.beforeRead = {
      file: leaseFile(),
      run: () => fs.writeFile(leaseFile(), JSON.stringify(foreign)),
    };
    await vi.waitFor(() => expect(onLost).toHaveBeenCalledTimes(1));
    expect(onLost.mock.calls[0]?.[0]).toContain('Forge lease was lost');
    expect(lease.isLost()).toBe(true);
    const kept = JSON.parse(await fs.readFile(leaseFile(), 'utf8')) as { token: string };
    expect(kept.token).toBe(foreign.token);
    await lease.release();
  });

  it('a file that is missing at the read but taken by another holder before our create is lost (EEXIST)', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-eexist-'));
    const warn = vi.spyOn(getLogger(), 'warn');
    const onLost = vi.fn();
    const lease = await FileLease.acquire(options(onLost));
    const rival = {
      version: 1,
      key: 'shared',
      token: randomUUID(),
      pid: 1,
      processStartedAt: 0,
      instanceId: 'rival-window',
      workspaceId: 'workspace',
      heartbeatAt: Date.now(),
    };
    // The read sees no file (we delete it); the rival writes its record in the
    // gap, so our exclusive create fails with EEXIST.
    renameRace.beforeRead = { file: leaseFile(), run: () => fs.unlink(leaseFile()) };
    renameRace.beforeWxOpen = {
      file: leaseFile(),
      run: () => fs.writeFile(leaseFile(), JSON.stringify(rival)),
    };
    await vi.waitFor(() => expect(onLost).toHaveBeenCalledTimes(1));
    expect(onLost.mock.calls[0]?.[0]).toContain('Forge lease was lost');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[lease] shared: Forge lease was lost'),
    );
    expect(warn).not.toHaveBeenCalledWith('[lease] shared lease file was missing; re-created it');
    expect(lease.isLost()).toBe(true);
    const kept = JSON.parse(await fs.readFile(leaseFile(), 'utf8')) as { token: string };
    expect(kept.token).toBe(rival.token);
    await lease.release();
  });

  it('acquire removes heartbeat temps older than staleAfterMs and keeps fresh ones', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-temps-'));
    const old = path.join(directory, `shared.lease.json.${randomUUID()}.heartbeat-1000.tmp`);
    const fresh = path.join(directory, `shared.lease.json.${randomUUID()}.heartbeat-2000.tmp`);
    await fs.writeFile(old, '{}');
    await fs.writeFile(fresh, '{}');
    const minuteAgo = new Date(Date.now() - 60_000);
    await fs.utimes(old, minuteAgo, minuteAgo);
    const lease = await FileLease.acquire({
      ...options(),
      heartbeatMs: 60_000,
      staleAfterMs: 20_000,
    });
    await expect(fs.stat(old)).rejects.toThrow();
    await expect(fs.stat(fresh)).resolves.toBeDefined();
    await lease.release();
  });

  it('a failed unlink of an orphan temp is logged and does not fail acquire', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-temp-eperm-'));
    const old = path.join(directory, `shared.lease.json.${randomUUID()}.heartbeat-1000.tmp`);
    await fs.writeFile(old, '{}');
    const minuteAgo = new Date(Date.now() - 60_000);
    await fs.utimes(old, minuteAgo, minuteAgo);
    renameRace.unlinkThrowOn = old;
    const warn = vi.spyOn(getLogger(), 'warn');
    const lease = await FileLease.acquire({
      ...options(),
      heartbeatMs: 60_000,
      staleAfterMs: 20_000,
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('could not remove orphan heartbeat temp'),
    );
    await lease.release();
  });
});

/**
 * B2 of the 2026-12-30 audit fixes: a transient EPERM/EBUSY/ENOENT from a busy
 * directory must not cost a window the lease it still holds. Only three
 * consecutive failures surrender it, a success in between resets the count, and
 * a record showing another holder loses at once (the foreign-record tests
 * above still pass unchanged: that path never touches the counter).
 */
describe('FileLease heartbeat tolerates transient failures', () => {
  let directory: string | undefined;

  afterEach(async () => {
    renameRace.readFailures = undefined;
    vi.restoreAllMocks();
    if (directory) await fs.rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  const leaseFile = (): string => path.join(directory as string, 'shared.lease.json');
  const options = (onLost: (message: string) => void = () => {}) => ({
    directory: directory as string,
    key: 'shared',
    workspaceId: 'workspace',
    instanceId: 'holder',
    heartbeatMs: 10,
    onLost,
  });

  /** The stamp of the record currently on disk, as a heartbeat wrote it. */
  async function signedAt(): Promise<number> {
    const parsed = JSON.parse(await fs.readFile(leaseFile(), 'utf8')) as { heartbeatAt: number };
    return parsed.heartbeatAt;
  }

  it('keeps holding after two consecutive heartbeat failures', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-transient-'));
    const warn = vi.spyOn(getLogger(), 'warn');
    const onLost = vi.fn();
    const lease = await FileLease.acquire(options(onLost));
    const before = await signedAt();
    renameRace.readFailures = { file: leaseFile(), remaining: 2 };
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('heartbeat failure 2 of 3')),
    );
    expect(onLost).not.toHaveBeenCalled();
    expect(lease.isLost()).toBe(false);
    // The loop kept signing through the failures: the next heartbeat lands a
    // later stamp and the lease is still held after it.
    await vi.waitFor(async () => {
      expect(await signedAt()).toBeGreaterThan(before);
    });
    expect(onLost).not.toHaveBeenCalled();
    expect(lease.isLost()).toBe(false);
    await lease.release();
  });

  it('loses the lease on the third consecutive heartbeat failure', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-third-'));
    const onLost = vi.fn();
    const lease = await FileLease.acquire(options(onLost));
    renameRace.readFailures = { file: leaseFile(), remaining: 3 };
    await vi.waitFor(() => expect(onLost).toHaveBeenCalledTimes(1));
    expect(onLost.mock.calls[0]?.[0]).toContain('Forge lease heartbeat failed');
    expect(lease.isLost()).toBe(true);
    await lease.release();
  });

  it('resets the failure count when a heartbeat succeeds between failures', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-lease-reset-'));
    const warn = vi.spyOn(getLogger(), 'warn');
    const onLost = vi.fn();
    const lease = await FileLease.acquire(options(onLost));
    const before = await signedAt();
    renameRace.readFailures = { file: leaseFile(), remaining: 2 };
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('heartbeat failure 2 of 3')),
    );
    expect(onLost).not.toHaveBeenCalled();
    // One success must land before the next group is armed; without it the
    // counter would still read 2 and the first new failure would lose at once.
    await vi.waitFor(async () => {
      expect(await signedAt()).toBeGreaterThan(before);
    });
    renameRace.readFailures = { file: leaseFile(), remaining: 3 };
    // Without the reset on success, the numbering would never restart at 1.
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('heartbeat failure 1 of 3')),
    );
    await vi.waitFor(() => expect(onLost).toHaveBeenCalledTimes(1));
    expect(lease.isLost()).toBe(true);
    await lease.release();
  });
});
