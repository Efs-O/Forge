import * as fs from 'fs';
import * as os from 'os';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ launchPersistentContext: vi.fn() }));

vi.mock('../../src/tools/browser/browserPrimitives', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/tools/browser/browserPrimitives')>()),
  getPlaywright: () => ({ chromium: { launchPersistentContext: mocks.launchPersistentContext } }),
}));

import { BrowserSessionManager } from '../../src/tools/browser/BrowserSessionManager';
import { DEFAULT_BROWSER_VIEWPORT } from '../../src/config/browserSchema';

/**
 * A throwaway profile is now one call: `launchPersistentContext` answers with
 * the context it opened on that profile (a persistent context IS its own
 * context), so the fake is a context — with the `browser()` the version comes
 * from and the `close()` that removes the profile.
 */
function launchFakeContext() {
  const handlers = new Map<string, Array<() => void>>();
  const context = {
    on: vi.fn((event: string, handler: () => void) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    }),
    /** Fire the listeners `launch()` subscribed, so `close` can be emitted. */
    emit(event: string): void {
      for (const handler of handlers.get(event) ?? []) handler();
    },
    pages: () => [],
    newPage: vi.fn(async () => ({
      on: vi.fn(),
      url: () => 'about:blank',
      title: async () => '',
    })),
    close: vi.fn(async () => undefined),
    browser: () => ({ version: () => 'test-browser' }),
  };
  return { context };
}

/** The exact loss text the plan pins; kept here as an independent pin. */
const CONNECTION_LOST_TEXT =
  'browser session ended (the Chrome connection closed). Call browser_open to start a new one; ' +
  'if the old Chrome window is still open, close it by hand — Forge can no longer drive it.';

/** Await a promise that must reject, and hand back its error for `toBe` checks. */
async function capturedError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
  throw new Error('expected the call to reject');
}

/**
 * A lost context cleans its throwaway profile with a detached `session.close()`;
 * wait for the dir to be gone, or the temp guard reports a leak at teardown.
 */
async function waitProfilesRemoved(): Promise<void> {
  await vi.waitFor(
    () => {
      const left = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('forge-browser-'));
      expect(left).toEqual([]);
    },
    { timeout: 5000, interval: 25 },
  );
}

describe('BrowserSessionManager lifecycle', () => {
  afterEach(() => vi.restoreAllMocks());

  it('forgets session approvals on close and keeps configured pre-approvals', async () => {
    const { context } = launchFakeContext();
    mocks.launchPersistentContext.mockResolvedValue(context);
    const manager = new BrowserSessionManager(['https://configured.example']);
    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: DEFAULT_BROWSER_VIEWPORT,
    });
    manager.markOriginApproved('https://session.example');

    // The bounded viewport used to go to `browser.newContext`; a persistent
    // context takes the same options on the launch that opens it.
    expect(mocks.launchPersistentContext).toHaveBeenCalledWith(
      expect.stringContaining('forge-browser-'),
      expect.objectContaining({
        channel: 'chrome',
        headless: true,
        viewport: { width: 1920, height: 1080 },
        deviceScaleFactor: 1,
      }),
    );

    await manager.close();

    expect(context.close).toHaveBeenCalledOnce();
    expect(manager.isOriginApproved('https://configured.example')).toBe(true);
    expect(manager.isOriginApproved('https://session.example')).toBe(false);
  });

  it('names the config fix and rolls back launch state when the profile cannot be launched', async () => {
    mocks.launchPersistentContext.mockRejectedValue(new Error('profile creation failed'));
    const manager = new BrowserSessionManager();

    await expect(
      manager.launch({ channel: 'chrome', headless: true, viewport: DEFAULT_BROWSER_VIEWPORT }),
    ).rejects.toThrow(
      'browser_open: chrome could not be launched (profile creation failed). ' +
        'Set browser.channel to an installed browser (chrome | msedge). No silent fallback.',
    );

    expect(manager.isLaunched()).toBe(false);
  });

  // A persistent context opens with one blank page already in `pages()`: it
  // must be adopted, or the tab the user can see is invisible to every tool.
  it('adopts the page the persistent context opened with', async () => {
    const page = { on: vi.fn(), url: () => 'about:blank', title: async () => '' };
    const context = { ...launchFakeContext().context, pages: () => [page] };
    mocks.launchPersistentContext.mockResolvedValue(context);
    const manager = new BrowserSessionManager();

    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: DEFAULT_BROWSER_VIEWPORT,
    });

    expect(page.on).toHaveBeenCalledWith('close', expect.any(Function));
    expect(await manager.tabs()).toHaveLength(1);
    await manager.close();
  });

  // `adoptPage` runs on both `newPage` and the context's own `page` event, so a
  // tab can be adopted twice; a second `close` listener would run the same
  // page's bookkeeping twice.
  it('registers one close listener per page, even when a page is adopted twice', async () => {
    const { context } = launchFakeContext();
    mocks.launchPersistentContext.mockResolvedValue(context);
    const page = { on: vi.fn() };
    const manager = new BrowserSessionManager();
    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: DEFAULT_BROWSER_VIEWPORT,
    });
    const adopt = context.on.mock.calls.find((call) => call[0] === 'page')?.at(1) as (
      adopted: unknown,
    ) => void;
    adopt(page);
    adopt(page);
    const events = page.on.mock.calls.map((call) => call[0]);
    expect(events.filter((event) => event === 'close')).toHaveLength(1);
    expect(events.filter((event) => event === 'framenavigated')).toHaveLength(1);
    await manager.close();
  });
});

describe('BrowserSessionManager scroll into view', () => {
  afterEach(() => vi.restoreAllMocks());

  it('uses Playwright scrollIntoViewIfNeeded for selectors and inspected indexes', async () => {
    const facts = {
      role: null,
      tag: 'button',
      type: null,
      ariaLabel: null,
      title: null,
      textContent: 'Target',
      placeholder: null,
      value: null,
      contentEditable: null,
      readOnly: false,
      disabled: false,
    };
    const handle = {
      evaluate: vi.fn(async () => ({ attached: true, visible: true, facts })),
      scrollIntoViewIfNeeded: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined),
    };
    const locator = {
      first: vi.fn(() => locator),
      scrollIntoViewIfNeeded: vi.fn(async () => undefined),
    };
    const frame = {};
    const page = {
      on: vi.fn(),
      mainFrame: () => frame,
      url: () => 'https://example.test/',
      title: async () => 'Example',
      locator: vi.fn(() => locator),
      evaluate: vi.fn(async () => [
        {
          index: 0,
          selector: 'button:nth-of-type(1)',
          bbox: { x: 0, y: 0, width: 10, height: 10 },
          facts,
        },
      ]),
      evaluateHandle: vi.fn(async () => ({
        getProperties: async () => new Map([['0', { asElement: () => handle }]]),
        dispose: vi.fn(async () => undefined),
      })),
    };
    const context = {
      on: vi.fn(),
      pages: () => [page],
      newPage: async () => page,
      close: vi.fn(async () => undefined),
      browser: () => ({ version: () => 'test-browser' }),
    };
    mocks.launchPersistentContext.mockResolvedValue(context);
    const manager = new BrowserSessionManager();
    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: DEFAULT_BROWSER_VIEWPORT,
    });
    await manager.newPage();

    await expect(manager.scrollIntoView(undefined, { selector: '#target' })).resolves.toBe(
      'scrolled "#target" into view',
    );
    expect(locator.scrollIntoViewIfNeeded).toHaveBeenCalledExactlyOnceWith({ timeout: 5000 });

    await manager.inspect(undefined, undefined);
    await expect(manager.scrollIntoView(undefined, { index: 0 })).resolves.toBe(
      'scrolled element 0 ("Target") into view',
    );
    expect(handle.scrollIntoViewIfNeeded).toHaveBeenCalledExactlyOnceWith({ timeout: 5000 });
    expect(handle.evaluate).toHaveBeenCalledOnce();
    await manager.close();
  });
});

describe('BrowserSessionManager viewport defaults', () => {
  afterEach(() => vi.restoreAllMocks());

  // A scroll with no point lands on the page's own centre, so a tab resized
  // away from the launch default still scrolls where the user can see it. The
  // default viewport is only the fallback for a page that reports no size.
  it('scrolls at the page viewport centre, not the launch default', async () => {
    let size: { width: number; height: number } | null = { width: 800, height: 600 };
    const move = vi.fn(async () => undefined);
    const wheel = vi.fn(async () => undefined);
    const page = {
      on: vi.fn(),
      url: () => 'https://example.test/',
      title: async () => 'Example',
      viewportSize: () => size,
      mouse: { move, wheel },
    };
    const context = { ...launchFakeContext().context, pages: () => [page] };
    mocks.launchPersistentContext.mockResolvedValue(context);
    const manager = new BrowserSessionManager();
    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: DEFAULT_BROWSER_VIEWPORT,
    });

    await expect(manager.scroll(undefined, {}, 0, 120)).resolves.toBe(
      'scrolled by 0,120 at 400,300',
    );
    expect(move).toHaveBeenCalledWith(400, 300);
    expect(wheel).toHaveBeenCalledWith(0, 120);

    // With no page size the centre comes from DEFAULT_BROWSER_VIEWPORT.
    size = null;
    await expect(manager.scroll(undefined, {}, 0, 120)).resolves.toBe(
      'scrolled by 0,120 at 960,540',
    );
    expect(move).toHaveBeenCalledWith(960, 540);
    await manager.close();
  });

  // Phase 3a: the size comes from config (`browser.viewport`), not from a
  // constant baked into the launch, so it reaches the context options as given.
  it('launches the context at the requested viewport', async () => {
    const { context } = launchFakeContext();
    mocks.launchPersistentContext.mockResolvedValue(context);
    const manager = new BrowserSessionManager();

    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: { width: 1366, height: 768 },
    });

    expect(mocks.launchPersistentContext).toHaveBeenCalledWith(
      expect.stringContaining('forge-browser-'),
      expect.objectContaining({
        viewport: { width: 1366, height: 768 },
        deviceScaleFactor: 1,
      }),
    );
    await manager.close();
  });

  // A click by coordinate is checked against the page's real size; a page that
  // reports none falls back to THIS session's size, so a point outside a
  // 1366-wide session is refused even though it sits inside the 1920 default.
  it('checks a coordinate against the session viewport when the page reports none', async () => {
    const click = vi.fn(async () => undefined);
    const page = {
      on: vi.fn(),
      url: () => 'https://example.test/',
      title: async () => 'Example',
      viewportSize: () => null,
      mouse: { click },
    };
    const context = { ...launchFakeContext().context, pages: () => [page] };
    mocks.launchPersistentContext.mockResolvedValue(context);
    const manager = new BrowserSessionManager();
    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: { width: 1366, height: 768 },
    });

    const err = await capturedError(manager.click(undefined, { x: 1366, y: 400 }));

    expect(err.message).toContain('is outside the 1366×768 viewport');
    expect(click).not.toHaveBeenCalled();

    await expect(manager.click(undefined, { x: 1365, y: 767 })).resolves.toBe(
      'clicked at 1365,767 (viewport px)',
    );
    expect(click).toHaveBeenCalledWith(1365, 767);
    await manager.close();
  });

  // The session viewport is per-session state: the next launch takes the size
  // it asked for, not the size the closed one had.
  it('resets the session viewport for the next launch', async () => {
    const click = vi.fn(async () => undefined);
    const page = {
      on: vi.fn(),
      url: () => 'https://example.test/',
      title: async () => 'Example',
      viewportSize: () => null,
      mouse: { click },
    };
    const context = { ...launchFakeContext().context, pages: () => [page] };
    mocks.launchPersistentContext.mockResolvedValue(context);
    const manager = new BrowserSessionManager();
    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: { width: 1366, height: 768 },
    });
    await manager.close();

    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: DEFAULT_BROWSER_VIEWPORT,
    });

    // 1400×500 is outside the closed session's 1366×768 and inside the default.
    await expect(manager.click(undefined, { x: 1400, y: 500 })).resolves.toBe(
      'clicked at 1400,500 (viewport px)',
    );
    await manager.close();
  });
});

describe('BrowserSessionManager screen size and setViewport', () => {
  afterEach(() => vi.restoreAllMocks());

  // Phase 3b: the screen size is memory only, stored on the singleton for the
  // tools to report, null until the sidebar reports one.
  it('stores the screen size the sidebar reports, null before the first report', () => {
    const manager = new BrowserSessionManager();

    expect(manager.screenSize()).toBeNull();
    manager.setScreenSize({ width: 1536, height: 864 });
    expect(manager.screenSize()).toEqual({ width: 1536, height: 864 });
  });

  // Phase 3a left the "new tab takes the session size" branch untested; it is
  // the reason `setViewport` stores the size instead of only resizing.
  it('resizes every page and gives later tabs the new size', async () => {
    const pageOne = {
      on: vi.fn(),
      url: () => 'https://a.test/',
      title: async () => 'A',
      setViewportSize: vi.fn(async () => undefined),
    };
    const pageTwo = {
      on: vi.fn(),
      url: () => 'https://b.test/',
      title: async () => 'B',
      setViewportSize: vi.fn(async () => undefined),
    };
    const context = { ...launchFakeContext().context, pages: () => [pageOne, pageTwo] };
    mocks.launchPersistentContext.mockResolvedValue(context);
    const manager = new BrowserSessionManager();
    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: DEFAULT_BROWSER_VIEWPORT,
    });

    await manager.setViewport({ width: 1280, height: 720 });

    expect(pageOne.setViewportSize).toHaveBeenCalledWith({ width: 1280, height: 720 });
    expect(pageTwo.setViewportSize).toHaveBeenCalledWith({ width: 1280, height: 720 });

    const fresh = {
      on: vi.fn(),
      url: () => 'about:blank' as const,
      title: async () => '',
      setViewportSize: vi.fn(async () => undefined),
    };
    context.newPage.mockResolvedValue(fresh);
    await manager.newPage();
    expect(fresh.setViewportSize).toHaveBeenCalledWith({ width: 1280, height: 720 });
    await manager.close();
  });

  // One refusing page must not stop the others; the failures are reported
  // together with the first message, never silently.
  it('tries every page and reports the refusals together', async () => {
    const pageOne = {
      on: vi.fn(),
      url: () => 'https://a.test/',
      title: async () => 'A',
      setViewportSize: vi.fn(async () => undefined),
    };
    const pageTwo = {
      on: vi.fn(),
      url: () => 'https://b.test/',
      title: async () => 'B',
      setViewportSize: vi.fn(async () => {
        throw new Error('boom');
      }),
    };
    const context = { ...launchFakeContext().context, pages: () => [pageOne, pageTwo] };
    mocks.launchPersistentContext.mockResolvedValue(context);
    const manager = new BrowserSessionManager();
    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: DEFAULT_BROWSER_VIEWPORT,
    });

    const err = await capturedError(manager.setViewport({ width: 1280, height: 720 }));

    expect(err.message).toBe('browser_open: could not resize tab(s) t2: boom');
    expect(pageOne.setViewportSize).toHaveBeenCalledWith({ width: 1280, height: 720 });
    await manager.close();
  });
});

describe('BrowserSessionManager context-loss recovery', () => {
  afterEach(() => vi.restoreAllMocks());

  // Chrome's connection closing is the only signal a persistent context gives:
  // the session must be forgotten, so the next call answers the loss text and
  // `browser_open` can launch a fresh one.
  it('forgets the session when the connection closes and relaunches cleanly', async () => {
    const { context } = launchFakeContext();
    mocks.launchPersistentContext.mockResolvedValue(context);
    const manager = new BrowserSessionManager();
    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: DEFAULT_BROWSER_VIEWPORT,
    });

    context.emit('close');

    expect(manager.isLaunched()).toBe(false);
    expect(await manager.tabs()).toEqual([]);
    const err = await capturedError(manager.navigate(undefined, 'https://example.test/'));
    expect(err.message).toBe(CONNECTION_LOST_TEXT);

    const fresh = launchFakeContext();
    mocks.launchPersistentContext.mockResolvedValue(fresh.context);
    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: DEFAULT_BROWSER_VIEWPORT,
    });
    expect(manager.isLaunched()).toBe(true);
    await manager.close();
    await waitProfilesRemoved();
  });

  // A late `close` from an older session must never reset the live one.
  it('ignores a close event from an older session after a new launch', async () => {
    const old = launchFakeContext();
    mocks.launchPersistentContext.mockResolvedValue(old.context);
    const manager = new BrowserSessionManager();
    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: DEFAULT_BROWSER_VIEWPORT,
    });
    await manager.close();

    const fresh = launchFakeContext();
    mocks.launchPersistentContext.mockResolvedValue(fresh.context);
    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: DEFAULT_BROWSER_VIEWPORT,
    });

    old.context.emit('close');

    expect(manager.isLaunched()).toBe(true);
    await manager.close();
  });

  // The event can be missed (or arrive after a call started): a Playwright
  // "has been closed" failure from `newPage` recovers the session the same way.
  it('answers the loss text when newPage meets a closed context', async () => {
    const { context } = launchFakeContext();
    context.newPage.mockRejectedValue(new Error('Target page, context or browser has been closed'));
    mocks.launchPersistentContext.mockResolvedValue(context);
    const manager = new BrowserSessionManager();
    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: DEFAULT_BROWSER_VIEWPORT,
    });

    const err = await capturedError(manager.newPage());

    expect(err.message).toBe(CONNECTION_LOST_TEXT);
    expect(manager.isLaunched()).toBe(false);
    await waitProfilesRemoved();
  });

  // The detached profile cleanup can fail; its error is a suffix on the loss
  // text, never thrown at the caller as the primary error.
  it('appends the cleanup failure to the loss text', async () => {
    const { context } = launchFakeContext();
    context.close.mockRejectedValue(new Error('EBUSY'));
    mocks.launchPersistentContext.mockResolvedValue(context);
    const manager = new BrowserSessionManager();
    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: DEFAULT_BROWSER_VIEWPORT,
    });

    context.emit('close');

    await vi.waitFor(
      async () => {
        const err = await capturedError(manager.navigate(undefined, 'https://example.test/'));
        expect(err.message).toBe(
          `${CONNECTION_LOST_TEXT} (cleaning up the old profile also failed: EBUSY)`,
        );
      },
      { timeout: 5000, interval: 25 },
    );
  });

  // A deliberate close keeps the old "expired" text: only a closed CONNECTION
  // gets the loss text.
  it('keeps the expired text after a deliberate close', async () => {
    const { context } = launchFakeContext();
    mocks.launchPersistentContext.mockResolvedValue(context);
    const manager = new BrowserSessionManager();
    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: DEFAULT_BROWSER_VIEWPORT,
    });
    await manager.close();

    const err = await capturedError(manager.navigate(undefined, 'https://example.test/'));

    expect(err.message).toBe('browser session expired; call browser_open again');
  });

  // Only the closed-connection message recovers the session. A timeout or any
  // other Playwright failure is the caller's own problem: it must reach the
  // caller unchanged, and the session must stay alive to be used again.
  it('passes through a failure that is not a closed connection and keeps the session', async () => {
    const { context } = launchFakeContext();
    context.newPage.mockRejectedValue(new Error('Timeout 30000ms exceeded'));
    mocks.launchPersistentContext.mockResolvedValue(context);
    const manager = new BrowserSessionManager();
    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: DEFAULT_BROWSER_VIEWPORT,
    });

    const err = await capturedError(manager.newPage());

    expect(err.message).toBe('Timeout 30000ms exceeded');
    expect(manager.isLaunched()).toBe(true);
    await manager.close();
  });

  // The `close` event can be missed for a page action too: `navigate` meets the
  // same closed-connection failure from `page.goto` and recovers the session the
  // same way `newPage` does.
  it('answers the loss text when navigate meets a closed page', async () => {
    const page = {
      on: vi.fn(),
      url: () => 'https://example.test/',
      title: async () => 'Example',
      goto: vi.fn(async () => {
        throw new Error('Target page, context or browser has been closed');
      }),
    };
    const context = { ...launchFakeContext().context, pages: () => [page] };
    mocks.launchPersistentContext.mockResolvedValue(context);
    const manager = new BrowserSessionManager();
    await manager.launch({
      channel: 'chrome',
      headless: true,
      viewport: DEFAULT_BROWSER_VIEWPORT,
    });

    const err = await capturedError(manager.navigate(undefined, 'https://other.test/'));

    expect(err.message).toBe(CONNECTION_LOST_TEXT);
    expect(manager.isLaunched()).toBe(false);
    await waitProfilesRemoved();
  });
});
