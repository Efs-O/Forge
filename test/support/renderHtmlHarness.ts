/**
 * A fake for Playwright's chromium, shared by the two
 * `render_html_to_image` suites (input/rendering vs cleanup/delivery).
 *
 * The tool reaches the browser ONLY through `getPlaywright()`, so replacing
 * that one function swaps the whole render engine: the suites can assert the
 * launch flags, the context options, the route registration and every cleanup
 * path without a browser binary. Each suite installs it with its own
 * `vi.mock('../../src/tools/browser/BrowserSessionManager', ...)` returning
 * `fakePlaywright()`.
 *
 * State is a module singleton rather than a factory return so both the mock
 * closure and the test body see the same object; `resetRenderFake()` runs in
 * `beforeEach`. The `closed` flag deliberately lives on the per-launch
 * `instance`, not here: a second render in the same test must start with a
 * live browser, exactly as the real thing does.
 */
export interface RenderFake {
  launchCalls: Array<{ channel: string; headless: boolean; args: string[] }>;
  contextCalls: Array<Record<string, unknown>>;
  initScripts: string[];
  routeSelectors: string[];
  /** The handlers registered with each route, so a test can feed it requests. */
  routeHandlers: Array<(route: FakeRoute) => void | Promise<void>>;
  /** `waitForTimeout` arguments (preview's host-side real-time steps). */
  waitCalls: number[];
  clockPauseAtCalls: Array<number | string | Date>;
  clockRunForCalls: number[];
  /** Emitted as `pageerror` / console `error` events during setContent. */
  pageErrors: string[];
  consoleErrors: string[];
  consoleMessages: Array<{ type: 'log' | 'info' | 'warn'; text: string }>;
  /** Requests the fake page issues through the routes during setContent. */
  pageRequests: Array<{ url: string; method: string }>;
  /** What the routes decided for each of `pageRequests`. */
  routeOutcomes: Array<{ url: string; outcome: 'continue' | 'abort' | 'fulfill' }>;
  fulfillments: Array<Record<string, unknown>>;
  keyDowns: string[];
  keyUps: string[];
  setContentCalls: string[];
  gotoCalls: number;
  screenshotCalls: Array<Record<string, unknown>>;
  /** How many times the tool measured the layout before shooting. */
  evaluateCalls: number;
  /** What the fake reports as the document height, in CSS px. */
  contentHeight: number;
  closeCount: number;
  contextCloseCount: number;
  /** Resolve this to let a blocked launch proceed. */
  launchGate: null | (() => Promise<void>);
  /** Resolve this to let a blocked screenshot proceed. */
  screenshotGate: null | (() => Promise<void>);
  /**
   * Resolve this to let a blocked engine-side close proceed. The engine closes
   * the profile in its `finally`, which is an await — the one window where an
   * abort can land AFTER the PNG came back but BEFORE the tool writes it.
   */
  closeGate: null | (() => Promise<void>);
  png: Buffer;
  launchError: string | undefined;
  screenshotError: string | undefined;
  /**
   * When set, every `clock.runFor` rejects with `clock.runFor: <this>`, the
   * shape Playwright answers when one of the page's own timers throws while the
   * virtual clock advances (see BL-062).
   */
  clockRunForError: string | undefined;
}

interface FakeRoute {
  request: () => {
    url: () => string;
    method: () => string;
    postDataBuffer: () => Buffer | null;
    headers: () => Record<string, string>;
  };
  continue: () => Promise<void>;
  abort: () => Promise<void>;
  fulfill: (response: Record<string, unknown>) => Promise<void>;
}

export const renderFake: RenderFake = {
  launchCalls: [],
  contextCalls: [],
  initScripts: [],
  routeSelectors: [],
  routeHandlers: [],
  waitCalls: [],
  clockPauseAtCalls: [],
  clockRunForCalls: [],
  pageErrors: [],
  consoleErrors: [],
  consoleMessages: [],
  pageRequests: [],
  routeOutcomes: [],
  fulfillments: [],
  keyDowns: [],
  keyUps: [],
  setContentCalls: [],
  gotoCalls: 0,
  screenshotCalls: [],
  evaluateCalls: 0,
  contentHeight: 1_024,
  closeCount: 0,
  contextCloseCount: 0,
  launchGate: null,
  screenshotGate: null,
  closeGate: null,
  png: Buffer.alloc(0),
  launchError: undefined,
  screenshotError: undefined,
  clockRunForError: undefined,
};

export function resetRenderFake(): void {
  renderFake.launchCalls = [];
  renderFake.contextCalls = [];
  renderFake.initScripts = [];
  renderFake.routeSelectors = [];
  renderFake.routeHandlers = [];
  renderFake.waitCalls = [];
  renderFake.clockPauseAtCalls = [];
  renderFake.clockRunForCalls = [];
  renderFake.pageErrors = [];
  renderFake.consoleErrors = [];
  renderFake.consoleMessages = [];
  renderFake.pageRequests = [];
  renderFake.routeOutcomes = [];
  renderFake.fulfillments = [];
  renderFake.keyDowns = [];
  renderFake.keyUps = [];
  renderFake.setContentCalls = [];
  renderFake.gotoCalls = 0;
  renderFake.screenshotCalls = [];
  renderFake.evaluateCalls = 0;
  renderFake.contentHeight = 1_024;
  renderFake.closeCount = 0;
  renderFake.contextCloseCount = 0;
  renderFake.launchGate = null;
  renderFake.screenshotGate = null;
  renderFake.closeGate = null;
  renderFake.png = pngWith(1024, 1024);
  renderFake.launchError = undefined;
  renderFake.screenshotError = undefined;
  renderFake.clockRunForError = undefined;
}

/** The stub module `getPlaywright()` is mocked to return. */
export function fakePlaywright(): {
  chromium: {
    launchPersistentContext: (
      userDataDir: string,
      options: { channel: string; headless: boolean; args: string[] } & Record<string, unknown>,
    ) => Promise<unknown>;
  };
} {
  return {
    chromium: {
      // A persistent context: the throwaway profile dir, the launch options and
      // the context options arrive as ONE call, so `launchCalls` keeps the
      // launch fields and `contextCalls` records the whole options object.
      launchPersistentContext: async (
        _userDataDir: string,
        options: { channel: string; headless: boolean; args: string[] } & Record<string, unknown>,
      ) => {
        renderFake.launchCalls.push({
          channel: options.channel,
          headless: options.headless,
          args: options.args,
        });
        renderFake.contextCalls.push(options);
        if (renderFake.launchError) throw new Error(renderFake.launchError);
        if (renderFake.launchGate) await renderFake.launchGate();
        const instance = { closed: false };
        const listeners = new Map<string, Array<(payload: unknown) => void>>();
        const emit = (event: string, payload: unknown): void => {
          for (const listener of listeners.get(event) ?? []) listener(payload);
        };
        return {
          browser: () => ({ version: () => 'fake' }),
          addInitScript: async (script: string) => {
            renderFake.initScripts.push(script);
          },
          route: async (selector: string, handler?: (route: FakeRoute) => void | Promise<void>) => {
            renderFake.routeSelectors.push(selector);
            if (handler) renderFake.routeHandlers.push(handler);
          },
          routeWebSocket: async () => undefined,
          newPage: async () => ({
            on: (event: string, listener: (payload: unknown) => void) => {
              listeners.set(event, [...(listeners.get(event) ?? []), listener]);
            },
            setContent: async (html: string) => {
              renderFake.setContentCalls.push(html);
              await runRequests(renderFake.pageRequests);
              emitPageMessages(emit);
            },
            waitForTimeout: async (ms: number) => {
              renderFake.waitCalls.push(ms);
            },
            clock: {
              pauseAt: async (time: number | string | Date) => {
                renderFake.clockPauseAtCalls.push(time);
              },
              runFor: async (ticks: number | string) => {
                renderFake.clockRunForCalls.push(Number(ticks));
                if (renderFake.clockRunForError) {
                  throw new Error(`clock.runFor: ${renderFake.clockRunForError}`);
                }
              },
            },
            keyboard: {
              down: async (key: string) => renderFake.keyDowns.push(key),
              up: async (key: string) => renderFake.keyUps.push(key),
            },
            evaluate: async () => {
              renderFake.evaluateCalls += 1;
              return renderFake.contentHeight;
            },
            screenshot: async (screenshotOptions: Record<string, unknown>) => {
              renderFake.screenshotCalls.push(screenshotOptions);
              if (renderFake.screenshotError) throw new Error(renderFake.screenshotError);
              if (renderFake.screenshotGate) await renderFake.screenshotGate();
              if (instance.closed) {
                throw new Error('Target page, context or browser has been closed');
              }
              return renderFake.png;
            },
            goto: async (url: string) => {
              renderFake.gotoCalls += 1;
              await runRequests([{ url, method: 'GET' }, ...renderFake.pageRequests]);
              emitPageMessages(emit);
            },
          }),
          // A persistent context IS the browser: the first close closes the
          // process, and a second one (the render engine's cleanup after the
          // leg already closed the context) closes nothing — so the counters
          // stay at one close each, exactly as they read before. The gate is on
          // that engine-side close, which is the await an abort can still land
          // inside after the PNG came back.
          close: async () => {
            if (!instance.closed) {
              instance.closed = true;
              renderFake.contextCloseCount += 1;
              renderFake.closeCount += 1;
              return;
            }
            if (renderFake.closeGate) await renderFake.closeGate();
          },
        };

        async function runRequests(
          requests: Array<{ url: string; method: string }>,
        ): Promise<void> {
          for (const request of requests) {
            for (const handler of renderFake.routeHandlers) {
              await handler({
                request: () => ({
                  url: () => request.url,
                  method: () => request.method,
                  postDataBuffer: () => null,
                  headers: () => ({}),
                }),
                continue: async () => {
                  renderFake.routeOutcomes.push({ url: request.url, outcome: 'continue' });
                },
                abort: async () => {
                  renderFake.routeOutcomes.push({ url: request.url, outcome: 'abort' });
                },
                fulfill: async (response) => {
                  renderFake.routeOutcomes.push({ url: request.url, outcome: 'fulfill' });
                  renderFake.fulfillments.push(response);
                },
              });
            }
          }
        }

        function emitPageMessages(emit: (event: string, payload: unknown) => void): void {
          for (const message of renderFake.pageErrors) emit('pageerror', new Error(message));
          for (const text of renderFake.consoleErrors) {
            emit('console', { type: () => 'error', text: () => text });
          }
          for (const message of renderFake.consoleMessages) {
            emit('console', { type: () => message.type, text: () => message.text });
          }
          if (renderFake.consoleMessages.length === 0) {
            emit('console', { type: () => 'log', text: () => 'scene ready' });
          }
        }
      },
    },
  };
}

/**
 * A real-enough PNG: the tool reads width/height from the IHDR box, so the
 * header alone carries the dimensions the result text and the caps depend on.
 */
export function pngWith(width: number, height: number, extraBytes = 0): Buffer {
  const head = Buffer.alloc(24 + extraBytes);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12);
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head;
}

/** The filename stamp `now: () => new Date('2026-10-03T12:34:56.789Z')` yields. */
export const STAMP = '20261003-123456';
