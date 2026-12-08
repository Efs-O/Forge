import { guardedFetchResource } from './previewFetch';
import { normalizedHostname } from '../fetchHostApprovals';
import type { BrowserChannel } from '../browser/BrowserSessionManager';
import { PREVIEW_LAUNCH_ARGS, PREVIEW_ORIGIN, withRenderBrowser } from './renderBrowser';

/** Preview URLs must be public HTTP(S); the host-side fetch guard checks DNS results. */
export function isPreviewRequestAllowed(url: string, method: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    ['GET', 'POST'].includes(method) &&
    (parsed.protocol === 'https:' || parsed.protocol === 'http:')
  );
}

/** Errors kept per preview; the rest are counted, not listed. */
const MAX_PREVIEW_ERRORS = 10;
/** One error line's cap — a minified stack is otherwise one huge line. */
const MAX_PREVIEW_ERROR_CHARS = 300;
const MAX_PREVIEW_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_PREVIEW_CONSOLE_LINES = 40;
const MAX_PREVIEW_CONSOLE_CHARS = 4_000;
const PREVIEW_CLOCK_ORIGIN = new Date('2099-01-01T00:00:00.000Z');
const PREVIEW_CLOCK_STEP_MS = 16;

export interface PreviewRequest {
  html: string;
  width: number;
  height: number;
  channel: BrowserChannel;
  timeoutMs: number;
  frames: number[];
  keys: Array<{ key: string; holdMs: number }>;
  /**
   * May the page's scripts reach this host? `fetch.allowed_hosts` plus the hosts
   * this chat's cards approved (`fetchHostApprovals.ts`). Anything else is
   * refused and listed in the result, so a preview is not the zero-prompt path
   * that `web_fetch` used to be: a page can no longer POST a form to a host
   * nobody was asked about (docs/plans/EXFIL_GATES_PLAN.md, Part A knock-on).
   */
  hostAllowed: (host: string) => boolean;
}

export interface PreviewResult {
  frames: Array<{ timeMs: number; png: Buffer }>;
  /** First distinct page exceptions and console errors, with repeats counted. */
  errors: string[];
  /** All errors seen, including the ones not listed. */
  errorCount: number;
  /** Error events beyond the displayed distinct-message cap. */
  suppressedErrorCount: number;
  /** `scheme://host (reason)` of every request that did not load, one per origin. */
  blocked: string[];
  consoleLines: string[];
  consoleDropped: number;
  /** How many times one of the page's own timers threw while the virtual clock
   *  was being advanced. The clock keeps stepping after one, so every requested
   *  frame is still captured; a frame after a throw may repeat an earlier state. */
  clockAdvanceErrors: number;
}

type RenderBrowserHandle = Parameters<Parameters<typeof withRenderBrowser>[2]>[0];
type PreviewContext = Awaited<ReturnType<RenderBrowserHandle['newContext']>>;
type PreviewPage = Awaited<ReturnType<PreviewContext['newPage']>>;

async function installPreviewRoutes(
  context: PreviewContext,
  request: PreviewRequest,
  blocked: Map<string, string>,
): Promise<void> {
  await context.route('**/*', async (route) => {
    const req = route.request();
    const requested = new URL(req.url());
    if (requested.origin === PREVIEW_ORIGIN) {
      if (requested.pathname === '/' && !requested.search && req.method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: request.html,
        });
      } else {
        blocked.set(originLabel(req.url()), 'refused: preview serves only the page itself');
        await route.abort();
      }
      return;
    }
    if (!isPreviewRequestAllowed(req.url(), req.method())) {
      blocked.set(originLabel(req.url()), `refused: ${req.method()} is not an HTTP(S) GET or POST`);
      return void route.abort();
    }
    // The host gate runs before the fetch, so an unapproved host is refused
    // without a DNS lookup or a byte sent: the page's own scripts cannot use
    // a preview to reach a collector that `web_fetch` would have asked about.
    if (!request.hostAllowed(normalizedHostname(requested))) {
      blocked.set(
        originLabel(req.url()),
        'refused: host not approved for this chat (fetch it with web_fetch, which asks)',
      );
      return void route.abort();
    }
    try {
      const body = req.postDataBuffer();
      const response = await guardedFetchResource(req.url(), {
        method: req.method(),
        ...(body ? { body } : {}),
        headers: safePreviewHeaders(req.headers()),
        maxBytes: MAX_PREVIEW_RESPONSE_BYTES,
      });
      await route.fulfill(response);
    } catch (err) {
      blocked.set(originLabel(req.url()), err instanceof Error ? err.message : String(err));
      await route.abort();
    }
  });
  await context.routeWebSocket('**/*', (socket) => socket.close());
}

function createPreviewLogCollector() {
  const errors = new Map<string, { message: string; count: number }>();
  let errorCount = 0;
  let suppressedErrorCount = 0;
  const consoleLines: string[] = [];
  let consoleDropped = 0;
  const record = (text: string): void => {
    errorCount += 1;
    const message =
      text.length > MAX_PREVIEW_ERROR_CHARS ? `${text.slice(0, MAX_PREVIEW_ERROR_CHARS)}…` : text;
    const existing = errors.get(message);
    if (existing) {
      existing.count += 1;
    } else if (errors.size < MAX_PREVIEW_ERRORS) {
      errors.set(message, { message, count: 1 });
    } else {
      suppressedErrorCount += 1;
    }
  };
  return {
    record,
    attach(page: PreviewPage): void {
      page.on('pageerror', (err) => record(err.message || String(err)));
      page.on('console', (msg) => {
        const type = msg.type();
        if (type === 'error') record(msg.text());
        if (['log', 'info', 'warn'].includes(type)) {
          // Capped as lines arrive: a page logging every frame for 15 s
          // would otherwise hold every line until the capture ends.
          consoleLines.push(`${type}: ${msg.text()}`.slice(0, MAX_PREVIEW_CONSOLE_CHARS));
          if (consoleLines.length > MAX_PREVIEW_CONSOLE_LINES) {
            consoleLines.shift();
            consoleDropped += 1;
          }
        }
      });
    },
    finish(): Pick<
      PreviewResult,
      'errors' | 'errorCount' | 'suppressedErrorCount' | 'consoleLines' | 'consoleDropped'
    > {
      const trimmed = capConsoleLines(consoleLines);
      return {
        errors: [...errors.values()].map(({ message, count }) =>
          count > 1 ? `${message} (x${count})` : message,
        ),
        errorCount,
        suppressedErrorCount,
        consoleLines: trimmed.consoleLines,
        consoleDropped: consoleDropped + trimmed.consoleDropped,
      };
    },
  };
}

/** Playwright prefixes a timer's own exception with this when `clock.runFor`
 *  rejects. Dropping it lets the message merge with the `pageerror` copy of the
 *  same throw, rather than showing the page's bug twice under two spellings. */
const CLOCK_RUN_FOR_PREFIX = 'clock.runFor: ';

function clockThrowMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith(CLOCK_RUN_FOR_PREFIX)
    ? message.slice(CLOCK_RUN_FOR_PREFIX.length)
    : message;
}

async function stepPageTime(
  page: PreviewPage,
  durationMs: number,
  onAdvanceError: (message: string) => void,
): Promise<void> {
  let left = durationMs;
  while (left > 0) {
    const step = Math.min(PREVIEW_CLOCK_STEP_MS, left);
    // Playwright's wait is host-side real time; the page clock stays paused here.
    await page.waitForTimeout(step);
    try {
      await page.clock.runFor(step);
    } catch (error) {
      // A page timer whose callback throws rejects `clock.runFor`. The page is
      // alive and its other timers and rAF callbacks still run, so the capture
      // keeps stepping rather than freezing the clock for every later frame, and
      // the throw goes to the page-error collector like any other page error.
      // A timer that throws every tick is simply reported every step.
      onAdvanceError(clockThrowMessage(error));
    }
    left -= step;
  }
}

async function capturePreviewTimeline(
  page: PreviewPage,
  request: PreviewRequest,
  onAdvanceError: (message: string) => void,
): Promise<PreviewResult['frames']> {
  // Focus the game target before sending keys; `setContent` leaves no element focused, while window listeners still receive bubbled events.
  if (request.keys.length > 0) await page.evaluate(FOCUS_GAME_TARGET);
  for (const { key, holdMs } of request.keys) {
    await page.keyboard.down(key);
    try {
      await stepPageTime(page, holdMs, onAdvanceError);
    } finally {
      await page.keyboard.up(key);
    }
  }
  const frames: PreviewResult['frames'] = [];
  let elapsed = 0;
  for (const timeMs of request.frames) {
    const wait = Math.max(0, timeMs - elapsed);
    if (wait > 0) await stepPageTime(page, wait, onAdvanceError);
    frames.push({ timeMs, png: await page.screenshot({ type: 'png' }) });
    elapsed = timeMs;
  }
  return frames;
}

/**
 * Preview mode: the page's own scripts run on a routed secure synthetic
 * origin, so WebGPU is available. The host fulfills only the page itself;
 * Chrome resolves no host itself (DNS mapped to NOTFOUND), and other public
 * requests go through the extension host's SSRF guard. No file URL or disk
 * access is exposed to the browser.
 */
export async function renderPreview(
  request: PreviewRequest,
  abortSignal: AbortSignal | undefined,
): Promise<PreviewResult> {
  return withRenderBrowser(
    { channel: request.channel, timeoutMs: request.timeoutMs, args: PREVIEW_LAUNCH_ARGS },
    abortSignal,
    async (handle) => {
      const context = await handle.newContext({
        viewport: { width: request.width, height: request.height },
        deviceScaleFactor: 1,
        javaScriptEnabled: true,
      });
      await context.addInitScript(WEBGPU_ERROR_CAPTURE);
      // origin -> why: a public host that timed out must not read as refused.
      const blocked = new Map<string, string>();
      await installPreviewRoutes(context, request, blocked);
      const logs = createPreviewLogCollector();
      const clockAdvance = { errors: 0 };
      try {
        const page = await context.newPage();
        logs.attach(page);
        // `pauseAt` installs the clock; while the clock is installed,
        // `performance.getEntries*()` returns `[]`.
        await page.clock.pauseAt(PREVIEW_CLOCK_ORIGIN);
        await page.goto(`${PREVIEW_ORIGIN}/`, { waitUntil: 'load' });
        const frames = await capturePreviewTimeline(page, request, (message) => {
          clockAdvance.errors += 1;
          logs.record(message);
        });
        return {
          frames,
          clockAdvanceErrors: clockAdvance.errors,
          ...logs.finish(),
          blocked: [...blocked].map(([origin, reason]) => `${origin} (${reason})`),
        };
      } finally {
        // The answer is already built; a browser context that will not close
        // leaks nothing this call can still report.
        await context.close().catch(() => undefined);
      }
    },
  );
}

/** Page-side: focus the first canvas or tab-focusable element, unless the page focused one. */
const FOCUS_GAME_TARGET = `(() => {
  if (document.activeElement && document.activeElement !== document.body) return;
  const target = document.querySelector('canvas, [tabindex]:not([tabindex="-1"])');
  if (!target) return;
  if (target instanceof HTMLCanvasElement && !target.hasAttribute('tabindex')) target.tabIndex = -1;
  target.focus();
})()`;

/** Capture shader diagnostics browsers keep out of pageerror and console events. */
const WEBGPU_ERROR_CAPTURE = `(() => {
  if (typeof GPUAdapter === 'undefined' || typeof GPUDevice === 'undefined') return;
  const requestDevice = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = async function(...args) {
    const device = await requestDevice.apply(this, args);
    device.addEventListener('uncapturederror', event => {
      console.error('webgpu: ' + event.error.message);
    });
    return device;
  };
  const createShaderModule = GPUDevice.prototype.createShaderModule;
  GPUDevice.prototype.createShaderModule = function(descriptor) {
    const module = createShaderModule.call(this, descriptor);
    module.getCompilationInfo().then(info => {
      for (const message of info.messages) {
        if (message.type !== 'error') continue;
        console.error('webgpu: ' + message.lineNum + ':' + message.linePos + ': ' + message.message);
      }
    });
    return module;
  };
})()`;

function safePreviewHeaders(headers: Record<string, string>): Record<string, string> {
  const allowed = ['accept', 'content-type', 'origin'];
  return Object.fromEntries(
    Object.entries(headers).filter(([key]) => allowed.includes(key.toLowerCase())),
  );
}

function capConsoleLines(lines: string[]): { consoleLines: string[]; consoleDropped: number } {
  const kept = [...lines];
  let chars = kept.reduce((sum, line) => sum + line.length, 0);
  let dropped = 0;
  while (kept.length > MAX_PREVIEW_CONSOLE_LINES || chars > MAX_PREVIEW_CONSOLE_CHARS) {
    const first = kept.shift();
    if (first === undefined) break;
    chars -= first.length;
    dropped += 1;
  }
  return { consoleLines: kept, consoleDropped: dropped };
}

/** `scheme://host` for the blocked list; the raw string when it is not a URL. */
function originLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host ? `${parsed.protocol}//${parsed.host}` : parsed.protocol;
  } catch {
    return url.slice(0, 80);
  }
}
