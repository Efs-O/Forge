import type { BrowserContext, Page } from 'playwright-core';
import { DEFAULT_BROWSER_VIEWPORT } from '../../config/browserSchema';
import { InspectionStore } from './browserInspectionStore';
import type { BrowserElement, IndexTarget } from './browserInspect';
import { pngDimensions } from './browserPrimitives';
import { launchSeededBrowser, type SeededBrowser } from './seededBrowser';
import {
  LOCATOR_ACTION_TIMEOUT_MS,
  requireViewportPoint,
  withLocatorActionTimeout,
  type ViewportSize,
} from './browserActionGuards';
import { typeIntoLocator, typeIntoTarget } from './browserTextInput';
import type { BrowserChannel, BrowserScreenshot } from './browserPrimitives';
// Re-exported so existing import sites — `renderEngine`, `renderHtmlToImageTool`,
// `browserTools`, and the `vi.mock` seam the render tests use on THIS module —
// keep working after the primitives moved to `browserPrimitives.ts`.
export {
  getPlaywright,
  pngDimensions,
  webOriginOf,
  type BrowserChannel,
  type BrowserScreenshot,
} from './browserPrimitives';

export interface BrowserSessionOptions {
  channel: BrowserChannel;
  /** A config value (browser.headless), never a model arg. */
  headless: boolean;
  /**
   * The viewport to launch with, in CSS px: `browser.viewport` from config.
   * Required, so a caller cannot silently launch at a size it did not choose.
   */
  viewport: ViewportSize;
}

/** One tab as reported to the model. */
export interface BrowserTab {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

/** A numbered interactive element from `browser_inspect` (heuristic, not the a11y tree)
 *  is declared once, in `browserInspect.ts`, and re-exported at the top of this file. */

/**
 * Bounded capture size. `deviceScaleFactor: 1` makes CSS px == device px, so a
 * viewport screenshot is exactly the session viewport (`browser.viewport`,
 * default `DEFAULT_BROWSER_VIEWPORT` in `config/browserSchema.ts`) and image
 * coordinates equal the CSS coordinates `page.mouse` uses (plan §4.3).
 */
const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;

/** Owns one fresh ephemeral browser context, never the user's profile or existing tabs. Tool handlers wrap it; this module stays `vscode`-free so its smoke bundle runs under plain Node. */
export class BrowserSessionManager {
  private session: SeededBrowser | null = null;
  private context: BrowserContext | null = null;
  private readonly tabIds = new Map<Page, string>();
  private nextTab = 1;
  private activePage: Page | null = null;
  private readonly preApprovedOrigins: Set<string>;
  private readonly approvedOrigins = new Set<string>();
  /**
   * The last inspection of each tab (fix plan Phase 1). `browser_click`,
   * `browser_type`, and `browser_hover` must act on the node the user was shown,
   * not on whatever re-enumeration happens to put at that number now. The
   * manager is its only owner; the store holds no session state of its own.
   */
  private readonly inspections = new InspectionStore();
  /** Pages whose main-frame navigation listener is already installed. */
  private readonly frameListeners = new WeakSet<Page>();
  /** Why the session ended when Chrome's connection closed mid-session; null after a deliberate close. */
  private lostReason: string | null = null;
  /** The error from cleaning up a lost session's profile, shown as a suffix on the loss text. */
  private lastCloseError: string | null = null;
  /** The size the live context was launched with; a new tab inherits it. */
  private launchViewport: ViewportSize = DEFAULT_BROWSER_VIEWPORT;
  /**
   * The size this session's tabs should have: the coordinate-check and scroll
   * fallback when a page reports none, and what a tab opened later is resized
   * to. Cleared back to the default with the rest of the session.
   */
  private sessionViewport: ViewportSize = DEFAULT_BROWSER_VIEWPORT;
  /** The screen size the sidebar reported on its mount; null until the first report. */
  private screen: { width: number; height: number } | null = null;

  constructor(preApprovedOrigins: readonly string[] = []) {
    this.preApprovedOrigins = new Set(preApprovedOrigins);
  }

  isLaunched(): boolean {
    return this.session !== null;
  }

  /** Origins already approved this session (for the approval() closures). */
  isOriginApproved(origin: string): boolean {
    return this.preApprovedOrigins.has(origin) || this.approvedOrigins.has(origin);
  }

  /** Record an origin as approved after a successful action on it. */
  markOriginApproved(origin: string): void {
    this.approvedOrigins.add(origin);
  }

  /**
   * The screen size the sidebar last reported, or null when no sidebar has
   * reported one yet. Memory only: it is replaced on each mount and gone with
   * the extension host.
   */
  screenSize(): { width: number; height: number } | null {
    return this.screen;
  }

  /** Store the screen size the sidebar reports on its `webviewReady`. */
  setScreenSize(screen: { width: number; height: number }): void {
    this.screen = { ...screen };
  }

  /** The size this session's tabs have now: the coordinate-check and scroll fallback. */
  sessionViewportSize(): ViewportSize {
    return { ...this.sessionViewport };
  }

  /**
   * Launch the configured system browser on a throwaway profile, which is also
   * the fresh ephemeral context (a persistent context IS its own context).
   * Returns the browser version. Throws a message naming the alternative when
   * the channel is absent (no silent fallback).
   */
  async launch(opts: BrowserSessionOptions): Promise<{ version: string }> {
    if (this.session) {
      throw new Error('BrowserSessionManager: already launched; call close() first');
    }
    let session: SeededBrowser;
    try {
      session = await launchSeededBrowser({
        channel: opts.channel,
        headless: opts.headless,
        context: {
          viewport: { ...opts.viewport },
          deviceScaleFactor: 1,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `browser_open: ${opts.channel} could not be launched (${msg}). ` +
          `Set browser.channel to an installed browser (chrome | msedge). No silent fallback.`,
      );
    }
    this.session = session;
    this.context = session.context;
    this.launchViewport = { ...opts.viewport };
    this.sessionViewport = { ...opts.viewport };
    this.context.on('page', (page) => this.adoptPage(page));
    // A persistent context has no `browser()`, so no 'disconnected' event ever
    // fires: the context's own `close` is the only signal that Chrome's
    // connection is gone (the window can still be visible).
    this.context.on('close', () => this.onContextLost(session));
    // A persistent context opens with one blank page already in `pages()`:
    // adopt it, or the tab the user can see would be invisible to every tool.
    for (const page of this.context.pages()) this.adoptPage(page);
    this.lostReason = null;
    this.lastCloseError = null;
    return { version: session.version };
  }

  /** Close the browser (throwaway profile gone, its seed kept). Idempotent. */
  async close(): Promise<void> {
    if (!this.session) return;
    const session = this.session;
    this.resetState();
    await session.close();
  }

  /** Clear every per-session field. A deliberate close and a lost context both end here. */
  private resetState(): void {
    this.session = null;
    this.context = null;
    this.activePage = null;
    this.tabIds.clear();
    this.nextTab = 1;
    this.inspections.dropAll();
    this.approvedOrigins.clear();
    this.lostReason = null;
    this.lastCloseError = null;
    this.launchViewport = DEFAULT_BROWSER_VIEWPORT;
    this.sessionViewport = DEFAULT_BROWSER_VIEWPORT;
  }

  /**
   * Chrome's connection closed (the window may still be visible): forget the
   * session so the next call answers the loss text and `browser_open` can
   * launch a fresh one. A late event from an older session is ignored, so it
   * never resets the live one.
   */
  private onContextLost(session: SeededBrowser): void {
    if (this.session !== session) return;
    this.resetState();
    this.lostReason = 'the Chrome connection closed';
    // Remove the throwaway profile. Its failure is a suffix on the loss text,
    // never thrown at the caller; closing an already-closed context resolves.
    void session.close().catch((err: unknown) => {
      if (this.session === null) {
        this.lastCloseError = err instanceof Error ? err.message : String(err);
      }
    });
  }

  /** The exact text every page call answers once the connection closed. */
  private lostText(): string {
    const base =
      'browser session ended (the Chrome connection closed). Call browser_open to start a new one; ' +
      'if the old Chrome window is still open, close it by hand — Forge can no longer drive it.';
    return this.lastCloseError === null
      ? base
      : `${base} (cleaning up the old profile also failed: ${this.lastCloseError})`;
  }

  /**
   * What a call answers with no live session: the loss text when Chrome's
   * connection closed, the old expired text after a deliberate close.
   */
  private sessionLostError(): Error {
    return this.lostReason === null
      ? new Error('browser session expired; call browser_open again')
      : new Error(this.lostText());
  }

  /**
   * Run a page action. Playwright's "has been closed" failure means the
   * session is gone: recover it and answer the loss text, not the raw error.
   */
  private async guardClosed<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/Target page, context or browser has been closed/.test(msg)) throw err;
      if (this.session) this.onContextLost(this.session);
      throw this.sessionLostError();
    }
  }

  private adoptPage(page: Page): void {
    if (!this.tabIds.has(page)) {
      this.tabIds.set(page, `t${this.nextTab++}`);
      if (!this.activePage) this.activePage = page;
    }
    // A main-frame navigation is a new document: every retained node in this
    // tab's snapshot is gone, so the snapshot must go with it rather than
    // linger and match a same-URL coincidence.
    if (!this.frameListeners.has(page)) {
      this.frameListeners.add(page);
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) this.inspections.drop(page);
      });
      page.on('close', () => {
        this.tabIds.delete(page);
        this.inspections.drop(page);
        if (this.activePage === page) {
          const remaining = this.context?.pages() ?? [];
          this.activePage = remaining[remaining.length - 1] ?? null;
        }
      });
    }
  }

  private pageById(tabId: string): Page | undefined {
    for (const [page, id] of this.tabIds) if (id === tabId) return page;
    return undefined;
  }

  /** Resolve the target page: the named tab, or the active one. */
  private async resolvePage(tabId?: string): Promise<Page> {
    if (!this.context) throw this.sessionLostError();
    if (tabId) {
      const page = this.pageById(tabId);
      if (!page) throw new Error(`browser: no tab "${tabId}" (see browser_tabs)`);
      return page;
    }
    if (!this.activePage)
      throw new Error('browser: no active tab; call browser_tabs with action "new"');
    return this.activePage;
  }

  private async tabInfo(page: Page): Promise<BrowserTab> {
    const id = this.tabIds.get(page) ?? '?';
    let title = '';
    let url = '';
    try {
      title = await page.title();
    } catch {
      // A tab mid-navigation answers no title; the tab list still names it by
      // id and url, so a missing title cannot change the answer.
    }
    url = page.url();
    return { id, title, url, active: page === this.activePage };
  }

  /** Create a new tab (and navigate if a url is given). Returns the tab. */
  async newPage(url?: string): Promise<BrowserTab> {
    if (!this.context) throw this.sessionLostError();
    const context = this.context;
    const page = await this.guardClosed(() => context.newPage());
    this.adoptPage(page);
    this.activePage = page;
    // A new tab inherits the size the context was launched with. When the
    // session has been resized since, the new tab takes the session size, or
    // later tabs would answer at a viewport this session no longer has.
    const session = this.sessionViewport;
    if (
      session.width !== this.launchViewport.width ||
      session.height !== this.launchViewport.height
    ) {
      await this.guardClosed(() => page.setViewportSize({ ...session }));
    }
    if (url) await this.guardClosed(() => page.goto(url, { waitUntil: 'load', timeout: 30000 }));
    return this.tabInfo(page);
  }

  /**
   * Resize the session: remember the size so tabs opened later take it, and
   * resize every page. Tries every page — one refusal does not stop the rest —
   * then reports the failures together with the first message, never silently.
   */
  async setViewport(size: ViewportSize): Promise<void> {
    if (!this.context) throw this.sessionLostError();
    this.sessionViewport = { ...size };
    const failed: Array<{ id: string; message: string }> = [];
    for (const [page, id] of this.tabIds) {
      try {
        await page.setViewportSize({ ...size });
      } catch (err) {
        failed.push({ id, message: err instanceof Error ? err.message : String(err) });
      }
    }
    if (failed.length > 0) {
      const ids = failed.map((tab) => tab.id).join(', ');
      throw new Error(
        `browser_open: could not resize tab(s) ${ids}: ${failed[0]?.message ?? 'unknown error'}`,
      );
    }
  }

  async tabs(): Promise<BrowserTab[]> {
    if (!this.context) return [];
    const pages = this.context.pages();
    return Promise.all(pages.map((page) => this.tabInfo(page)));
  }

  async selectTab(tabId: string): Promise<BrowserTab> {
    const page = await this.resolvePage(tabId);
    this.activePage = page;
    await page.bringToFront();
    return this.tabInfo(page);
  }

  async closeTab(tabId: string): Promise<void> {
    const page = this.pageById(tabId);
    if (!page) throw new Error(`browser: no tab "${tabId}" (see browser_tabs)`);
    await page.close();
  }

  /**
   * The URL of the tab an input tool will act on — the named tab, else the
   * active one (for origin-approval). Undefined when that tab does not exist.
   */
  tabUrl(tabId?: string): string | undefined {
    return (tabId ? this.pageById(tabId) : this.activePage)?.url();
  }

  async navigate(tabId: string | undefined, url: string): Promise<BrowserTab> {
    const page = await this.resolvePage(tabId);
    this.activePage = page;
    await this.guardClosed(() => page.goto(url, { waitUntil: 'load', timeout: 30000 }));
    return this.tabInfo(page);
  }

  /** Viewport (fullPage=false) or full-page screenshot of the target tab. */
  async screenshot(tabId: string | undefined, fullPage: boolean): Promise<BrowserScreenshot> {
    const page = await this.resolvePage(tabId);
    this.activePage = page;
    const png = await this.guardClosed(() => page.screenshot({ fullPage, type: 'png' }));
    if (png.length > MAX_SCREENSHOT_BYTES) {
      throw new Error(
        `browser_screenshot: image too large (${png.length.toLocaleString()} bytes; max ${MAX_SCREENSHOT_BYTES.toLocaleString()}).`,
      );
    }
    return { png, ...pngDimensions(png) };
  }

  /**
   * Numbered interactive elements with bboxes + a re-selectable selector, and
   * the snapshot the index actions are bound to. An empty page returns `[]`; an
   * unexpected non-array result is a named error, never a silent empty list.
   */
  async inspect(tabId: string | undefined, max: unknown): Promise<BrowserElement[]> {
    const page = await this.resolvePage(tabId);
    return this.inspections.capture(page, max);
  }

  /** Resolve an inspect index to the same, still-live node it named. */
  private async indexTarget(page: Page, index: number, action: string): Promise<IndexTarget> {
    return this.inspections.resolve(page, index, action);
  }

  /**
   * TEST SEAM ONLY — no tool calls this. Integration tests need to set up and
   * read page state (inject a sibling, count a click handler, read a value)
   * without a production tool whose job is to run arbitrary page script.
   * Resolves the tab like every other action and forwards to `page.evaluate`.
   * The callback is serialized into the page exactly as a real one would be.
   */
  async pageEvalForTest<Arg = void, R = unknown>(
    pageFunction: ((arg: Arg) => R) | (() => R),
    arg?: Arg,
  ): Promise<R> {
    const page = await this.resolvePage(undefined);
    // Proof: test seam forwarding to Playwright page.evaluate; Playwright's Unboxed<Arg> cannot be satisfied by an unconstrained generic.
    return page.evaluate(pageFunction as never, arg as never);
  }

  /** Click by selector, by inspect index (same node, rechecked), or by viewport coords. */
  async click(
    tabId: string | undefined,
    target: {
      selector?: string | undefined;
      index?: number | undefined;
      x?: number | undefined;
      y?: number | undefined;
    },
  ): Promise<string> {
    const page = await this.resolvePage(tabId);
    const selector = target.selector;
    if (selector) {
      await withLocatorActionTimeout('click', `selector "${selector}"`, () =>
        page.locator(selector).first().click({ timeout: LOCATOR_ACTION_TIMEOUT_MS }),
      );
      return `clicked "${selector}"`;
    }
    if (target.index !== undefined) {
      const el = await this.indexTarget(page, target.index, 'click');
      await withLocatorActionTimeout(
        'click',
        `element ${target.index} ("${el.text || el.role}")`,
        () => el.handle.click({ timeout: LOCATOR_ACTION_TIMEOUT_MS }),
      );
      return `clicked element ${target.index} ("${el.text || el.role}")`;
    }
    if (target.x !== undefined && target.y !== undefined) {
      this.requireViewportPoint(page, target.x, target.y, 'browser_click');
      await page.mouse.click(target.x, target.y);
      return `clicked at ${target.x},${target.y} (viewport px)`;
    }
    throw new Error('browser_click: provide selector, index, or x+y');
  }

  /**
   * Viewport check for a coordinate action. The rule itself lives in
   * `browserActionGuards` (stateless, and unit-testable without a browser);
   * this only supplies the page's own viewport so a resized context is checked
   * against its real size, falling back to this session's size (not the launch
   * constant) when the page reports none.
   */
  private requireViewportPoint(page: Page, x: number, y: number, action: string): void {
    const vp = page.viewportSize() ?? this.sessionViewport;
    requireViewportPoint(vp, x, y, action);
  }

  async type(
    tabId: string | undefined,
    target: { selector?: string | undefined; index?: number | undefined },
    text: string,
  ): Promise<string> {
    const page = await this.resolvePage(tabId);
    if (target.selector) {
      // The mode decision lives in `browserTextInput`, not here: a `<select>`
      // addressed by selector needs option selection, and `fill` refuses it.
      return typeIntoLocator(page.locator(target.selector), text, target.selector);
    }
    if (target.index !== undefined) {
      const el = await this.indexTarget(page, target.index, 'type');
      // `fill` targets the node itself; a click-then-keyboard-type could land on
      // whatever the click actually hit. A dropdown takes the option path.
      return typeIntoTarget(el, text, target.index);
    }
    throw new Error('browser_type: provide selector or index');
  }

  async press(tabId: string | undefined, key: string, selector?: string): Promise<string> {
    const page = await this.resolvePage(tabId);
    if (selector) {
      // Selector-scoped press only: a bare keyboard press has no element to wait
      // on, so there is nothing to bound and no locator timeout to apply.
      await withLocatorActionTimeout('press', `selector "${selector}"`, () =>
        page.locator(selector).first().press(key, { timeout: LOCATOR_ACTION_TIMEOUT_MS }),
      );
      return `pressed "${key}" on "${selector}"`;
    }
    await page.keyboard.press(key);
    return `pressed "${key}"`;
  }

  async scroll(
    tabId: string | undefined,
    target: { selector?: string | undefined; x?: number | undefined; y?: number | undefined },
    deltaX: number,
    deltaY: number,
  ): Promise<string> {
    const page = await this.resolvePage(tabId);
    const selector = target.selector;
    if (selector) {
      await withLocatorActionTimeout('scroll', `selector "${selector}"`, () =>
        page.locator(selector).first().evaluate(
          '(el, d) => { el.scrollBy(d.dx, d.dy); }',
          { dx: deltaX, dy: deltaY },
          {
            timeout: LOCATOR_ACTION_TIMEOUT_MS,
          },
        ),
      );
      return `scrolled "${selector}" by ${deltaX},${deltaY}`;
    }
    // No point given means the page's own centre, not the launch default: a
    // resized tab must still scroll where the user can see it. The page reports
    // no size only when nothing was set, so this session's viewport covers
    // that, and the bound below is checked against the same value.
    const vp = page.viewportSize() ?? this.sessionViewport;
    const x = target.x ?? vp.width / 2;
    const y = target.y ?? vp.height / 2;
    requireViewportPoint(vp, x, y, 'browser_scroll');
    await page.mouse.move(x, y);
    await page.mouse.wheel(deltaX, deltaY);
    return `scrolled by ${deltaX},${deltaY} at ${x},${y}`;
  }

  /** Bring a selector or the exact element from browser_inspect into view. */
  async scrollIntoView(
    tabId: string | undefined,
    target: { selector?: string | undefined; index?: number | undefined },
  ): Promise<string> {
    const page = await this.resolvePage(tabId);
    const selector = target.selector;
    if (selector) {
      await withLocatorActionTimeout('scroll', `selector "${selector}"`, () =>
        page
          .locator(selector)
          .first()
          .scrollIntoViewIfNeeded({ timeout: LOCATOR_ACTION_TIMEOUT_MS }),
      );
      return `scrolled "${selector}" into view`;
    }
    if (target.index !== undefined) {
      const el = await this.indexTarget(page, target.index, 'scroll');
      await withLocatorActionTimeout(
        'scroll',
        `element ${target.index} ("${el.text || el.role}")`,
        () => el.handle.scrollIntoViewIfNeeded({ timeout: LOCATOR_ACTION_TIMEOUT_MS }),
      );
      return `scrolled element ${target.index} ("${el.text || el.role}") into view`;
    }
    throw new Error('browser_scroll: into_view must include selector or index');
  }

  async hover(
    tabId: string | undefined,
    target: {
      selector?: string | undefined;
      index?: number | undefined;
      x?: number | undefined;
      y?: number | undefined;
    },
  ): Promise<string> {
    const page = await this.resolvePage(tabId);
    const selector = target.selector;
    if (selector) {
      await withLocatorActionTimeout('hover', `selector "${selector}"`, () =>
        page.locator(selector).first().hover({ timeout: LOCATOR_ACTION_TIMEOUT_MS }),
      );
      return `hovered "${selector}"`;
    }
    if (target.x !== undefined && target.y !== undefined) {
      this.requireViewportPoint(page, target.x, target.y, 'browser_hover');
      await page.mouse.move(target.x, target.y);
      return `hovered at ${target.x},${target.y}`;
    }
    if (target.index !== undefined) {
      const el = await this.indexTarget(page, target.index, 'hover');
      await withLocatorActionTimeout(
        'hover',
        `element ${target.index} ("${el.text || el.role}")`,
        () => el.handle.hover({ timeout: LOCATOR_ACTION_TIMEOUT_MS }),
      );
      return `hovered element ${target.index} ("${el.text || el.role}")`;
    }
    throw new Error('browser_hover: provide selector, index, or x+y');
  }

  async drag(
    tabId: string | undefined,
    from: { x: number; y: number },
    to: { x: number; y: number },
  ): Promise<string> {
    const page = await this.resolvePage(tabId);
    this.requireViewportPoint(page, from.x, from.y, 'browser_drag');
    this.requireViewportPoint(page, to.x, to.y, 'browser_drag');
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 10 });
    await page.mouse.up();
    return `dragged ${from.x},${from.y} → ${to.x},${to.y}`;
  }
}

/**
 * Process-wide singleton (plan §4.5): one Chrome process, many tabs. The tool
 * factory and `extension.ts` `deactivate()` both reach for the same instance so
 * the browser is closed exactly once on window close. `vscode`-free.
 */
// shared resource: one browser process per host, closed by deactivate().
let singleton: BrowserSessionManager | null = null;
export function getBrowserSessionManager(
  preApproved: readonly string[] = [],
): BrowserSessionManager {
  if (!singleton) singleton = new BrowserSessionManager(preApproved);
  return singleton;
}
/**
 * Window-close shutdown (plan §4.5): closes the browser exactly once. A failed
 * close is reported to `onError`, never swallowed; a no-op if never launched.
 */
export async function closeBrowserSessionOnShutdown(
  onError: (err: unknown) => void,
): Promise<void> {
  if (!singleton) return;
  await singleton.close().catch(onError);
}
