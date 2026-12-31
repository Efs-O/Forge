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
 * Only `rm` is wrapped, and it calls through, so every other fs call is the
 * real one. A test makes the next `rm` fail to simulate a folder that a
 * browser process still holds open (EBUSY on Windows).
 */
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

let root: string;
let tmpDir: string;
let seedDir: string;

beforeEach(async () => {
  resetSeededBrowserSweepForTest();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'seeded-browser-rm-'));
  tmpDir = path.join(root, 'tmp');
  seedDir = path.join(root, 'seed');
  await fs.mkdir(tmpDir);
  await fs.mkdir(seedDir);
  // Only the deadline timer is faked, as in the bounded-close block of SeededBrowser.test.ts.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  const real = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  await real.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A browser whose graceful close never finishes, and that records its profile dir. */
function neverClosingChromium(): {
  chromium: Pick<BrowserType, 'launchPersistentContext'>;
  dirs: string[];
} {
  const dirs: string[] = [];
  const context = {
    close: () => new Promise<void>(() => {}),
    pages: () => [],
    browser: () => ({ version: () => 'fake 1.0' }),
  };
  const launchPersistentContext = vi.fn(async (dir: string) => {
    dirs.push(dir);
    return context;
  });
  return {
    chromium: { launchPersistentContext } as unknown as Pick<
      BrowserType,
      'launchPersistentContext'
    >,
    dirs,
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

describe('timed-out close when the profile folder cannot be removed', () => {
  it('resolves, warns that the folder could not be removed, and leaves the folder in place', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { chromium, dirs } = neverClosingChromium();
    const deps: SeededBrowserDeps = {
      chromium,
      tmpDir,
      seedDir,
      now: () => 0,
      stopProfileProcesses: vi.fn(async () => 0),
    };
    const session = await launchSeededBrowser({ channel: 'chrome', headless: true }, deps);
    const profileDir = dirs[0]!;

    // The next rm is the close's own removal, after the deadline.
    vi.mocked(fs.rm).mockRejectedValueOnce(
      Object.assign(new Error('resource busy'), { code: 'EBUSY' }),
    );
    const outcome = session.close().then(
      () => 'resolved',
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(CLOSE_DEADLINE_MS);

    expect(await outcome).toBe('resolved');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('could not remove throwaway profile'),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('its profile folder could not be removed'),
    );
    expect(await exists(profileDir)).toBe(true);

    // Clean up with the real rm, not the one-shot failure.
    const real = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    await real.rm(profileDir, { recursive: true, force: true });
    expect(await exists(profileDir)).toBe(false);
  });
});
