import type { BrowserContext, BrowserContextOptions } from 'playwright-core';
import { getPlaywright, type BrowserChannel } from '../browser/BrowserSessionManager';
import {
  defaultSeededBrowserDeps,
  launchSeededBrowser,
  type SeededBrowser,
} from '../browser/seededBrowser';
import { logDetachedRejection } from '../../util/detachedPromise';

/** Host resolver rules block Chrome's outbound DNS because `context.route` cannot intercept browser-owned traffic. Do not exempt localhost or quote the rule: Chrome uses a pipe, and `args` bypasses a shell. */
export const HARDENED_LAUNCH_ARGS = [
  '--disable-background-networking',
  '--disable-component-update',
  '--no-pings',
  '--host-resolver-rules=MAP * ~NOTFOUND',
] as const;

/** Chrome resolves nothing itself; the extension host fetches every routed URL after DNS pinning. */
export const PREVIEW_LAUNCH_ARGS = [
  ...HARDENED_LAUNCH_ARGS.filter((arg) => !arg.startsWith('--host-resolver-rules=')),
  '--host-resolver-rules=MAP * ~NOTFOUND',
  '--webrtc-ip-handling-policy=disable_non_proxied_udp',
] as const;

export const PREVIEW_ORIGIN = 'https://forge-preview.invalid';

/**
 * What `use` gets: one context per render. Every caller asks for exactly one
 * (`renderPng`, `renderPreview`, `compileBatch`, `printHtmlToPdf`,
 * `renderPdfPages`), so the launch that backs it happens inside `newContext`
 * — which is already inside the deadline and abort race below, so a stalled
 * launch still times out and an aborted turn still returns at once.
 */
export interface RenderBrowser {
  newContext(options?: BrowserContextOptions): Promise<BrowserContext>;
}

/** Runs one browser per call and closes it on normal completion, timeout, or abort, including when a stalled launch resolves after its deadline. */
export async function withRenderBrowser<T>(
  launch: { channel: BrowserChannel; timeoutMs: number; args: readonly string[] },
  abortSignal: AbortSignal | undefined,
  use: (handle: RenderBrowser) => Promise<T>,
): Promise<T> {
  const { chromium } = getPlaywright();
  let browser: SeededBrowser | undefined;
  let giveUp = false;
  let contextAsked = false;
  /** The close currently in flight, so a second exit can wait for it. */
  let closing: Promise<void> | undefined;

  const closeQuietly = async (): Promise<void> => {
    // Take the handle before awaiting, so three exits (finally, timeout,
    // abort) can race and still close exactly once. Never throws: cleanup must
    // not mask the error the caller is about to see. An exit that finds no
    // handle still WAITS for the close someone else started: the profile
    // directory is removed at the end of that close, and a caller that returns
    // before it lands leaves a throwaway profile behind.
    const handle = browser;
    browser = undefined;
    if (!handle) {
      await closing;
      return;
    }
    closing = (async () => {
      try {
        await handle.close();
      } catch {
        // Already gone (pipe closed) — nothing to do.
      }
    })();
    await closing;
  };

  // Reuse the same listener reference for removal; race abort so a stalled launch cannot delay cancellation until the deadline.
  let rejectAborted: ((err: Error) => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    rejectAborted = reject;
  });
  const onAbort = (): void => {
    giveUp = true;
    logDetachedRejection(closeQuietly(), 'tools: close the render browser');
    rejectAborted?.(new Error('render_html_to_image: cancelled during rendering.'));
  };
  if (abortSignal) {
    if (abortSignal.aborted) throw new Error('render_html_to_image: cancelled before rendering.');
    abortSignal.addEventListener('abort', onAbort, { once: true });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const handle: RenderBrowser = {
      newContext: async (options?: BrowserContextOptions) => {
        if (contextAsked)
          throw new Error('render browser: newContext may be called once per render');
        contextAsked = true;
        const launched = launchSeededBrowser(
          {
            channel: launch.channel,
            headless: true,
            args: launch.args,
            ...(options ? { context: options } : {}),
          },
          // The render suites swap Playwright through this module's
          // `getPlaywright` (their `vi.mock` seam), so the launch takes its
          // browser type from here, not from the default deps.
          { ...defaultSeededBrowserDeps(), chromium },
        ).then((session) => {
          browser = session;
          // launch won the race against the deadline or the abort: close now,
          // because whoever set `giveUp` had no handle to close at the time.
          if (giveUp) logDetachedRejection(closeQuietly(), 'tools: close the render browser');
          return session;
        });
        return (await launched).context;
      },
    };

    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        giveUp = true;
        logDetachedRejection(closeQuietly(), 'tools: close the render browser');
        reject(
          new Error(
            `render_html_to_image: timed out after ${launch.timeoutMs / 1000}s; the browser was closed. ` +
              'Simplify the page or raise the viewport budget.',
          ),
        );
      }, launch.timeoutMs);
    });

    const rendered = use(handle);

    return await Promise.race([rendered, deadline, aborted]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Only launch failures get the browser-channel setup hint; page and navigation errors keep their original message.
    if (
      /browserType\.launch|Executable doesn't exist/i.test(message) &&
      !/timed out/.test(message)
    ) {
      throw new Error(
        `render_html_to_image: ${launch.channel} could not be launched (${message}). ` +
          'Set browser.channel to an installed browser (chrome | msedge). No silent fallback.',
      );
    }
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    abortSignal?.removeEventListener('abort', onAbort);
    await closeQuietly();
  }
}
