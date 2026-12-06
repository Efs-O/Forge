import type { BrowserChannel } from '../browser/BrowserSessionManager';
import { HARDENED_LAUNCH_ARGS, withRenderBrowser } from './renderBrowser';
import { logDetachedRejection } from '../../util/detachedPromise';

export interface RenderRequest {
  html: string;
  width: number;
  height: number;
  fullPage: boolean;
  channel: BrowserChannel;
  timeoutMs: number;
  /**
   * When set, a `full_page` capture taller than this is refused BEFORE Chrome
   * rasterises it. Only meaningful with fullPage: a viewport-clipped shot can
   * never exceed the viewport.
   */
  maxHeightPx?: number;
}

/**
 * Document height in CSS px, read from the live layout. `scrollHeight` on the
 * document element is what a `full_page` capture uses; `body` is the fallback
 * for a fragment whose documentElement reports 0.
 */
async function measureContentHeight(page: {
  evaluate: (fn: () => number) => Promise<number>;
}): Promise<number> {
  return page.evaluate(() => {
    // This file is compiled against the Node lib, which has no `document`.
    // Playwright serializes this callback and runs it in the page, where
    // globalThis IS the window — so reach the document through globalThis with
    // a local shape instead of pulling the DOM lib into the extension build.
    const root: unknown = globalThis;
    const doc =
      typeof root === 'object' &&
      root !== null &&
      'document' in root &&
      typeof root.document === 'object' &&
      root.document !== null
        ? root.document
        : undefined;
    const readScrollHeight = (el: unknown): number =>
      typeof el === 'object' &&
      el !== null &&
      'scrollHeight' in el &&
      typeof el.scrollHeight === 'number'
        ? el.scrollHeight
        : 0;
    const readOffsetHeight = (el: unknown): number =>
      typeof el === 'object' &&
      el !== null &&
      'offsetHeight' in el &&
      typeof el.offsetHeight === 'number'
        ? el.offsetHeight
        : 0;
    const docEl = doc && 'documentElement' in doc ? doc.documentElement : undefined;
    const bodyEl = doc && 'body' in doc ? doc.body : undefined;
    return Math.max(readScrollHeight(docEl), readScrollHeight(bodyEl), readOffsetHeight(docEl));
  });
}

/** Image mode: JS off, every request blocked, one PNG. */
export async function renderPng(
  request: RenderRequest,
  abortSignal: AbortSignal | undefined,
): Promise<Buffer> {
  return withRenderBrowser(
    { channel: request.channel, timeoutMs: request.timeoutMs, args: HARDENED_LAUNCH_ARGS },
    abortSignal,
    async (handle) => {
      const context = await handle.newContext({
        viewport: { width: request.width, height: request.height },
        deviceScaleFactor: 1,
        // Set on the context: Playwright has no page-level setter. The HTML is
        // inert — no timers, no DOM manipulation, no data access — so the same
        // input produces the same pixels.
        javaScriptEnabled: false,
      });
      // Registered on the CONTEXT, before setContent, so nothing the page asks
      // for can reach the network. data: URLs never reach a route handler in
      // Chromium (they resolve internally), so no data: branch is needed here.
      await context.route('**/*', (route) =>
        logDetachedRejection(route.abort(), 'tools: abort a blocked route'),
      );
      try {
        const page = await context.newPage();
        // setContent, never file:// navigation: that would need the origin-
        // approval machinery the browser tools use, and a file:// origin can
        // read the local disk.
        await page.setContent(request.html, { waitUntil: 'load' });
        // Measure before rasterising so an oversized full-page layout is refused before Chrome allocates its image buffer.
        if (request.maxHeightPx !== undefined) {
          const contentHeight = await measureContentHeight(page);
          if (contentHeight > request.maxHeightPx) {
            throw new Error(
              `render_html_to_image: the page is ${contentHeight.toLocaleString()} px tall; ` +
                `full_page is capped at ${request.maxHeightPx.toLocaleString()} px. ` +
                'Shorten the layout or render it viewport-clipped.',
            );
          }
        }
        return await page.screenshot({ type: 'png', fullPage: request.fullPage });
      } finally {
        // The screenshot bytes are already returned or the error already thrown;
        // a context that will not close leaks nothing this call can report.
        await context.close().catch(() => undefined);
      }
    },
  );
}
