import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { BrowserType } from 'playwright-core';
import {
  CLOSE_DEADLINE_MS,
  launchSeededBrowser,
  resetSeededBrowserSweepForTest,
  type SeededBrowserDeps,
} from '../../src/tools/browser/seededBrowser';

/**
 * The seeds and profiles are real files in real temp directories under a
 * per-test `mkdtemp`: what this module promises is about the FILES on disk, so
 * the fake browser only replaces the launch itself. Neither `tmpDir` nor
 * `seedDir` is the machine's own — the suite never reads or writes the real
 * `%LOCALAPPDATA%\forge-llm\browser-seed`.
 */
const SEED_TEXT = '{"os_password_blank":false,"os_password_last_changed":"13437498569265782"}';
/** What Chromium itself writes when the password is blank and never changed. */
const PROFILE_LOCAL_STATE =
  '{"password_manager":{"os_password_blank":false,"os_password_last_changed":"13437498569999999"},"other":1}';
const NOW = 1_700_000_000_000;

let root: string;
let tmpDir: string;
let seedDir: string;

beforeEach(async () => {
  resetSeededBrowserSweepForTest();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'seeded-browser-test-'));
  tmpDir = path.join(root, 'tmp');
  seedDir = path.join(root, 'seed');
  await fs.mkdir(tmpDir);
  await fs.mkdir(seedDir);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

interface FakeLaunch {
  chromium: Pick<BrowserType, 'launchPersistentContext'>;
  dirs: string[];
  options: Array<Record<string, unknown>>;
  close: ReturnType<typeof vi.fn>;
}

/**
 * A stand-in for a Chromium launch: it records the profile dir and the options,
 * runs `onLaunch` while the profile is still open (so a test can read what the
 * profile contains at that moment, which is what the seed promise is about),
 * and can fail like a missing channel does.
 */
function fakeChromium(
  onLaunch?: (dir: string) => Promise<void> | void,
  error?: Error,
  closeImpl: () => Promise<void> = async () => undefined,
): FakeLaunch {
  const dirs: string[] = [];
  const options: Array<Record<string, unknown>> = [];
  const close = vi.fn(closeImpl);
  const context = {
    close,
    pages: () => [],
    browser: () => ({ version: () => 'fake 1.0' }),
  };
  const launchPersistentContext = vi.fn(
    async (dir: string, launchOptions: Record<string, unknown>) => {
      dirs.push(dir);
      options.push(launchOptions);
      if (onLaunch) await onLaunch(dir);
      if (error) throw error;
      return context;
    },
  );
  return {
    chromium: {
      launchPersistentContext,
    } as unknown as Pick<BrowserType, 'launchPersistentContext'>,
    dirs,
    options,
    close,
  };
}

function depsFor(fake: FakeLaunch, over: Partial<SeededBrowserDeps> = {}): SeededBrowserDeps {
  return {
    chromium: fake.chromium,
    tmpDir,
    seedDir,
    now: () => NOW,
    stopProfileProcesses: vi.fn(async () => 0),
    ...over,
  };
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

const localStateOf = (dir: string): Promise<string> =>
  fs.readFile(path.join(dir, 'Local State'), 'utf8');

describe('launchSeededBrowser', () => {
  it('seeds the throwaway profile with the block Chromium wrote', async () => {
    await fs.writeFile(path.join(seedDir, 'chrome.json'), SEED_TEXT);
    let atLaunch: string | undefined;
    const fake = fakeChromium(async (dir) => {
      atLaunch = await localStateOf(dir);
    });

    const session = await launchSeededBrowser({ channel: 'chrome', headless: true }, depsFor(fake));

    expect(atLaunch).toBe(
      '{"password_manager":{"os_password_blank":false,"os_password_last_changed":"13437498569265782"}}',
    );
    expect(session.version).toBe('fake 1.0');
    await session.close();
  });

  it('keeps what Chromium wrote in the profile as the next seed, and removes the profile', async () => {
    const fake = fakeChromium(async (dir) => {
      expect(await exists(path.join(dir, 'Local State'))).toBe(false);
      await fs.writeFile(path.join(dir, 'Local State'), PROFILE_LOCAL_STATE);
    });

    const session = await launchSeededBrowser({ channel: 'msedge', headless: true }, depsFor(fake));
    const profileDir = fake.dirs[0]!;
    await session.close();

    expect(await fs.readFile(path.join(seedDir, 'msedge.json'), 'utf8')).toBe(
      '{"os_password_blank":false,"os_password_last_changed":"13437498569999999"}',
    );
    expect(await exists(profileDir)).toBe(false);
    // The atomic swap leaves no scratch file behind.
    expect(await fs.readdir(seedDir)).toEqual(['msedge.json']);
  });

  it('leaves the seed file untouched when the profile holds the same answer', async () => {
    const seedFile = path.join(seedDir, 'chrome.json');
    await fs.writeFile(seedFile, SEED_TEXT);
    const written = (await fs.stat(seedFile)).mtimeMs;
    const fake = fakeChromium((dir) =>
      fs.writeFile(
        path.join(dir, 'Local State'),
        '{"password_manager":{"os_password_blank":false,"os_password_last_changed":"13437498569265782"}}',
      ),
    );

    const session = await launchSeededBrowser({ channel: 'chrome', headless: true }, depsFor(fake));
    await session.close();

    expect((await fs.stat(seedFile)).mtimeMs).toBe(written);
    expect(await fs.readFile(seedFile, 'utf8')).toBe(SEED_TEXT);
  });

  const refused: Array<[string, string]> = [
    [
      'a boolean written as a string',
      '{"os_password_blank":"false","os_password_last_changed":"1343"}',
    ],
    [
      'a timestamp that is not digits',
      '{"os_password_blank":false,"os_password_last_changed":"now"}',
    ],
    ['an extra key', '{"os_password_blank":false,"os_password_last_changed":"1343","extra":1}'],
    ['a truncated file', '{"os_password_blank":false,"os_password_last_ch'],
  ];
  for (const [name, text] of refused) {
    it(`treats ${name} as no seed`, async () => {
      await fs.writeFile(path.join(seedDir, 'chrome.json'), text);
      let atLaunch: boolean | undefined;
      const fake = fakeChromium(async (dir) => {
        atLaunch = await exists(path.join(dir, 'Local State'));
      });

      const session = await launchSeededBrowser(
        { channel: 'chrome', headless: true },
        depsFor(fake),
      );

      expect(atLaunch).toBe(false);
      expect(fake.dirs).toHaveLength(1);
      await session.close();
    });
  }

  it('writes no Local State and reads no seed when seedDir is null', async () => {
    const seedFile = path.join(seedDir, 'chrome.json');
    await fs.writeFile(seedFile, SEED_TEXT);
    const written = (await fs.stat(seedFile)).mtimeMs;
    let atLaunch: boolean | undefined;
    const fake = fakeChromium(async (dir) => {
      atLaunch = await exists(path.join(dir, 'Local State'));
      await fs.writeFile(path.join(dir, 'Local State'), PROFILE_LOCAL_STATE);
    });

    const session = await launchSeededBrowser(
      { channel: 'chrome', headless: true },
      depsFor(fake, { seedDir: null }),
    );
    await session.close();

    expect(atLaunch).toBe(false);
    expect(await fs.readFile(seedFile, 'utf8')).toBe(SEED_TEXT);
    expect((await fs.stat(seedFile)).mtimeMs).toBe(written);
  });

  it('rethrows a launch failure unchanged and leaves no profile behind', async () => {
    const boom = new Error('boom');
    const fake = fakeChromium(undefined, boom);

    await expect(
      launchSeededBrowser({ channel: 'chrome', headless: true }, depsFor(fake)),
    ).rejects.toBe(boom);

    expect(await fs.readdir(tmpDir)).toEqual([]);
  });

  it('closes the context exactly once when close is called twice', async () => {
    const fake = fakeChromium();
    const session = await launchSeededBrowser({ channel: 'chrome', headless: true }, depsFor(fake));

    await session.close();
    await session.close();

    expect(fake.close).toHaveBeenCalledOnce();
  });

  it('passes channel, headless, args, env and the context options to the launch', async () => {
    const fake = fakeChromium();
    const session = await launchSeededBrowser(
      {
        channel: 'msedge',
        headless: true,
        args: ['--no-pings'],
        env: { ...process.env, FORGE_TEST: '1' },
        context: { viewport: { width: 800, height: 600 }, javaScriptEnabled: false },
      },
      depsFor(fake),
    );

    expect(fake.options[0]).toMatchObject({
      channel: 'msedge',
      headless: true,
      args: ['--no-pings'],
      env: { FORGE_TEST: '1' },
      viewport: { width: 800, height: 600 },
      javaScriptEnabled: false,
    });
    // The profile dir is the persistent context's user-data-dir.
    expect(fake.dirs[0]).toContain(path.join(tmpDir, 'forge-browser-'));
    await session.close();
  });

  it('sweeps throwaway profiles older than a day on the first launch', async () => {
    const stale = path.join(tmpDir, 'forge-browser-old');
    const recent = path.join(tmpDir, 'forge-browser-new');
    const unrelated = path.join(tmpDir, 'something-else');
    await fs.mkdir(stale);
    await fs.mkdir(recent);
    await fs.mkdir(unrelated);
    const stamp = (dir: string, ageMs: number) => {
      const when = new Date(NOW - ageMs);
      return fs.utimes(dir, when, when);
    };
    await stamp(stale, 25 * 60 * 60 * 1000);
    await stamp(recent, 60 * 60 * 1000);
    await stamp(unrelated, 25 * 60 * 60 * 1000);

    const fake = fakeChromium();
    const session = await launchSeededBrowser({ channel: 'chrome', headless: true }, depsFor(fake));

    const names = await fs.readdir(tmpDir);
    expect(names).toContain('something-else');
    expect(names).toContain('forge-browser-new');
    expect(names).not.toContain('forge-browser-old');
    // Only the sweep's survivors and this launch's own profile.
    expect(names.filter((name) => name.startsWith('forge-browser-'))).toHaveLength(2);

    await session.close();
    expect(await fs.readdir(tmpDir)).toEqual(['forge-browser-new', 'something-else']);
  });

  describe('bounded close', () => {
    beforeEach(() => {
      // Only the deadline timer is faked: setImmediate stays real, so a test can
      // yield to Node's unhandled-rejection check.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('force-stops the browser and removes the profile when the close never finishes, and resolves', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const stop = vi.fn(async () => 2);
      const fake = fakeChromium(undefined, undefined, () => new Promise<void>(() => {}));
      const session = await launchSeededBrowser(
        { channel: 'chrome', headless: true },
        depsFor(fake, { stopProfileProcesses: stop }),
      );
      const profileDir = fake.dirs[0]!;

      const outcome = session.close().then(
        () => 'resolved',
        (err: unknown) => err,
      );
      await vi.advanceTimersByTimeAsync(CLOSE_DEADLINE_MS);

      // A slow close the force-stop cleaned up is a clean close, not a failure.
      expect(await outcome).toBe('resolved');
      expect(stop).toHaveBeenCalledOnce();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `did not close within ${CLOSE_DEADLINE_MS} ms; its 2 processes were force-stopped`,
        ),
      );
      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('folder could not be removed'),
      );
      expect(stop).toHaveBeenCalledWith(profileDir);
      expect(await exists(profileDir)).toBe(false);
      // The deadline timer fired and nothing else is left pending.
      expect(vi.getTimerCount()).toBe(0);
    });

    it('force-stops and removes the profile when the close rejects, then rethrows the error', async () => {
      const stop = vi.fn(async () => 0);
      const boom = new Error('close failed');
      const fake = fakeChromium(undefined, undefined, () => Promise.reject(boom));
      const session = await launchSeededBrowser(
        { channel: 'chrome', headless: true },
        depsFor(fake, { stopProfileProcesses: stop }),
      );
      const profileDir = fake.dirs[0]!;

      await expect(session.close()).rejects.toBe(boom);

      expect(stop).toHaveBeenCalledWith(profileDir);
      expect(await exists(profileDir)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('reports a failed force-stop in the timeout error, not as a success', async () => {
      const stop = vi.fn(async () => {
        throw new Error('access denied');
      });
      const fake = fakeChromium(undefined, undefined, () => new Promise<void>(() => {}));
      const session = await launchSeededBrowser(
        { channel: 'chrome', headless: true },
        depsFor(fake, { stopProfileProcesses: stop }),
      );
      const profileDir = fake.dirs[0]!;

      const outcome = session.close().then(
        () => 'resolved',
        (err: unknown) => err,
      );
      await vi.advanceTimersByTimeAsync(CLOSE_DEADLINE_MS);

      const error = await outcome;
      expect((error as Error).message).toContain('could not be force-stopped');
      expect((error as Error).message).not.toContain('were force-stopped');
      expect(await exists(profileDir)).toBe(false);
    });

    it('a timed-out close keeps no seed from the profile it could not finish', async () => {
      const seedFile = path.join(seedDir, 'chrome.json');
      await fs.writeFile(seedFile, SEED_TEXT);
      const fake = fakeChromium(undefined, undefined, () => new Promise<void>(() => {}));
      const session = await launchSeededBrowser(
        { channel: 'chrome', headless: true },
        depsFor(fake),
      );
      // Chromium is still running when the deadline passes, and it writes a
      // different answer into the profile it has not finished closing.
      await fs.writeFile(path.join(fake.dirs[0]!, 'Local State'), PROFILE_LOCAL_STATE);

      const outcome = session.close().then(
        () => 'resolved',
        (err: unknown) => err,
      );
      await vi.advanceTimersByTimeAsync(CLOSE_DEADLINE_MS);

      expect(await outcome).toBe('resolved');
      expect(await fs.readFile(seedFile, 'utf8')).toBe(SEED_TEXT);
      expect(await fs.readdir(seedDir)).toEqual(['chrome.json']);
    });

    it('a close that rejects after the deadline is handled, and the timeout error still surfaces', async () => {
      let rejectClose: (err: Error) => void = () => undefined;
      const fake = fakeChromium(
        undefined,
        undefined,
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectClose = reject;
          }),
      );
      // The force-stop fails, so the timeout is the error that must surface.
      const session = await launchSeededBrowser(
        { channel: 'chrome', headless: true },
        depsFor(fake, {
          stopProfileProcesses: vi.fn(async () => {
            throw new Error('access denied');
          }),
        }),
      );
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        const outcome = session.close().then(
          () => 'resolved',
          (err: unknown) => err,
        );
        await vi.advanceTimersByTimeAsync(CLOSE_DEADLINE_MS);
        rejectClose(new Error('late close failure'));

        const error = await outcome;
        expect((error as Error).message).toContain(`did not close within ${CLOSE_DEADLINE_MS} ms`);
        // Two turns of Node's event loop: an unhandled rejection is reported
        // after the microtask queue drains, so one turn is not enough to be sure.
        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });

    it('a timeout whose listing holds no process resolves, and says no process was still running', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const stop = vi.fn(async () => 0);
      const fake = fakeChromium(undefined, undefined, () => new Promise<void>(() => {}));
      const session = await launchSeededBrowser(
        { channel: 'chrome', headless: true },
        depsFor(fake, { stopProfileProcesses: stop }),
      );
      const profileDir = fake.dirs[0]!;

      const outcome = session.close().then(
        () => 'resolved',
        (err: unknown) => err,
      );
      await vi.advanceTimersByTimeAsync(CLOSE_DEADLINE_MS);

      // The browser finished just after the deadline: the listing is the evidence.
      expect(await outcome).toBe('resolved');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `did not close within ${CLOSE_DEADLINE_MS} ms; no process of its profile was still running`,
        ),
      );
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('were force-stopped'));
      expect(await exists(profileDir)).toBe(false);
    });

    it('a close that finishes in time stops nothing and leaves no timer pending', async () => {
      const stop = vi.fn(async () => 0);
      const fake = fakeChromium();
      const session = await launchSeededBrowser(
        { channel: 'chrome', headless: true },
        depsFor(fake, { stopProfileProcesses: stop }),
      );

      await session.close();

      expect(stop).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
