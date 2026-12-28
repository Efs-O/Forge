import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  panel: undefined as Record<string, unknown> | undefined,
  onState: undefined as ((event: { webviewPanel: { visible: boolean } }) => void) | undefined,
  onMessage: undefined as ((value: unknown) => void) | undefined,
  onDispose: undefined as (() => void) | undefined,
}));
vi.mock('vscode', () => ({
  ViewColumn: { Active: 1 },
  ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
  Uri: {
    joinPath: (_base: unknown, ...parts: string[]) => ({
      fsPath: parts.join('/'),
      toString: () => parts.join('/'),
    }),
  },
  window: { createWebviewPanel: vi.fn(() => state.panel) },
}));

import * as vscode from 'vscode';
import { MonitorPanel, type MonitorPanelOptions } from '../../src/monitor/MonitorPanel';
import type { IBackendPool } from '../../src/backend/poolTypes';
import type { ForgeConfig } from '../../src/config/types';
import type { MetricsDocument } from '../../src/monitor/monitorTypes';

/** What the vendored Strata page needs from the host: its own top-level keys, whole. */
const METRICS = {
  engine: { model: 'strata-demo', max_context: 262144, spec: 7 },
  live: { state: 'generating', tok_s: 42.5, queued: 0 },
  requests: [{ time: 1795519920, finish: 'stop', output_tokens: 12 }],
  requests_kept: 1,
  conversation_cache: { enabled: false, requests: 0 },
  totals: { since: 1795519000, requests: 1, prompt_tokens: 10, reused: 2, output_tokens: 12 },
  hardware: { gpu_util: 37, gpu_mem_used: 12345678, gpu_temp: 51 },
  hardware_static: { os: 'windows', gpu_name: 'Test GPU', threads: 16 },
  history: { gpu_util: [10, 20, 37], tok_s: [40, 41, 42] },
  time: 1795519934,
  ups: { 'ups.status': 'OL' },
};

function setup(loaded = true) {
  const signals: AbortSignal[] = [];
  const webview = {
    html: '',
    cspSource: 'vscode-webview:',
    asWebviewUri: (uri: { toString(): string }) => uri,
    postMessage: vi.fn(async () => true),
    onDidReceiveMessage: (handler: (value: unknown) => void) => {
      state.onMessage = handler;
      return { dispose() {} };
    },
  };
  const panel = {
    webview,
    visible: true,
    reveal: vi.fn(),
    dispose: vi.fn(() => state.onDispose?.()),
    onDidDispose: (handler: () => void) => {
      state.onDispose = handler;
      return { dispose() {} };
    },
    onDidChangeViewState: (handler: (event: { webviewPanel: { visible: boolean } }) => void) => {
      state.onState = handler;
      return { dispose() {} };
    },
  };
  state.panel = panel;
  const subscriptions: Array<{ dispose(): void }> = [];
  // F3/F4: the layout and the pick live in the extension's globalState; the fake is
  // an in-memory memento the tests read back.
  const globalStore = new Map<string, unknown>();
  const context = {
    extensionUri: { fsPath: 'extension', toString: () => 'extension' },
    subscriptions,
    globalState: {
      get: <T>(key: string, fallback?: T) =>
        globalStore.has(key) ? (globalStore.get(key) as T) : fallback,
      update: async (key: string, value: unknown) => {
        if (value === undefined) globalStore.delete(key);
        else globalStore.set(key, value);
      },
    },
  } as unknown as vscode.ExtensionContext;
  const config = {
    models: [
      {
        name: 'strata-demo',
        provider: 'openai-compatible',
        endpoint: 'http://127.0.0.1:8091/v1',
        stats: 'strata',
      },
    ],
    active_model: 'strata-demo',
    engines: [],
    groups: [],
  } as unknown as ForgeConfig;
  const pool: IBackendPool = {
    acquire: async () => {
      throw new Error('unexpected acquire');
    },
    canDelegate: () => ({ safe: true }),
    acquireForDelegation: async () => {
      throw new Error('unexpected acquireForDelegation');
    },
    parallelCapacity: () => 1,
    modelBaseUrl: () => null,
    release: async () => {},
    stopAll: async () => {},
    applyForgeConfig: () => {},
    showConsole: () => false,
    isAnyReady: () => loaded,
    loadedModelNames: () => (loaded ? ['strata-demo'] : []),
    isBusy: () => false,
    loadedModelsExcept: () => [],
    isLoaded: () => loaded,
    isConfirmedLoaded: () => loaded,
    isModelReady: () => loaded,
    backendProcesses: () => [],
    residencySignature: () => String(loaded),
    refreshExternalResidency: async () => {},
  };
  const options: MonitorPanelOptions = {
    extensionUri: context.extensionUri,
    pool,
    getConfig: () => config,
    getStats: () => ({ today: { turns: 7 } }) as never,
    getFreshStats: () => ({ today: { turns: 7 } }) as never,
    getSecret: async () => undefined,
  };
  return { context, options, panel, signals, subscriptions, globalStore };
}

/** A fetch that answers the panel's `/metrics` read, recording the signals it is given. */
function stubMetricsFetch(signals: AbortSignal[], body: unknown = METRICS) {
  const fetchImpl = vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
    if (init?.signal) signals.push(init.signal);
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  }) as unknown as typeof fetch;
  vi.stubGlobal('fetch', fetchImpl);
  return fetchImpl;
}

/** A fetch that answers the panel's `/metrics` read and records the reset POST beside it. */
function stubResetFetch(
  signals: AbortSignal[],
  reset: { status: number; body?: string } = { status: 200, body: '{}' },
): { calls: Array<{ url: string; init: Record<string, unknown> }> } {
  const calls: Array<{ url: string; init: Record<string, unknown> }> = [];
  const fetchImpl = vi.fn((url: string, init?: Record<string, unknown>) => {
    const signal = init?.signal as AbortSignal | undefined;
    if (signal) signals.push(signal);
    if (init?.method === 'POST') {
      calls.push({ url, init });
      return Promise.resolve(new Response(reset.body ?? '', { status: reset.status }));
    }
    return Promise.resolve(new Response(JSON.stringify(METRICS), { status: 200 }));
  }) as unknown as typeof fetch;
  vi.stubGlobal('fetch', fetchImpl);
  return { calls };
}

afterEach(() => {
  MonitorPanel.current?.dispose();
  state.panel = undefined;
  state.onMessage = undefined;
  state.onState = undefined;
  state.onDispose = undefined;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('MonitorPanel lifecycle', () => {
  it('Clear posts metrics/reset once, then repaints with the engine numbers', async () => {
    const { context, options, signals } = setup();
    const reset = stubResetFetch(signals);
    MonitorPanel.createOrShow(context, options);
    state.onState?.({ webviewPanel: { visible: true } });
    await vi.waitFor(() => expect(postedMessages(state.panel).length).toBeGreaterThan(0));
    const before = postedMessages(state.panel).length;
    state.onMessage?.({ type: 'monitorClear' });
    await vi.waitFor(() => expect(reset.calls).toHaveLength(1));
    expect(reset.calls[0]?.url).toBe('http://127.0.0.1:8091/metrics/reset');
    expect(reset.calls[0]?.init.method).toBe('POST');
    expect(reset.calls[0]?.init.body).toBe('{}');
    expect((reset.calls[0]?.init.headers as Record<string, string>)['Content-Type']).toBe(
      'application/json',
    );
    // The repaint: a fresh reading arrives without waiting for the next poll tick.
    await vi.waitFor(() => expect(postedMessages(state.panel).length).toBeGreaterThan(before));
    expect(reset.calls).toHaveLength(1);
  });

  it('Clear starts the CPU sparklines of a local Strata engine again', async () => {
    const { context, options, signals } = setup();
    const reset = stubResetFetch(signals);
    MonitorPanel.createOrShow(context, options);
    state.onState?.({ webviewPanel: { visible: true } });
    await vi.waitFor(() => expect(postedMessages(state.panel).length).toBeGreaterThan(0));
    const before = postedMessages(state.panel).length;
    state.onMessage?.({ type: 'monitorClear' });
    await vi.waitFor(() => expect(reset.calls).toHaveLength(1));
    // The repaint after Clear is the first reading since the reset: one sample, not the old ones.
    await vi.waitFor(() => expect(postedMessages(state.panel).length).toBeGreaterThan(before));
    const repaint = postedMessages(state.panel)[before]?.metrics;
    expect((repaint?.history as { cpu_temp?: unknown[] } | undefined)?.cpu_temp).toHaveLength(1);
  });

  it('shows a reset the engine refused instead of swallowing it', async () => {
    const { context, options, signals } = setup();
    stubResetFetch(signals, { status: 500, body: 'nope' });
    MonitorPanel.createOrShow(context, options);
    state.onState?.({ webviewPanel: { visible: true } });
    await vi.waitFor(() => expect(postedMessages(state.panel).length).toBeGreaterThan(0));
    state.onMessage?.({ type: 'monitorClear' });
    await vi.waitFor(() =>
      expect(
        postedMessages(state.panel)
          .map((message) => message.metrics?.clear_error)
          .some((value) => value === 'The server answered 500: nope'),
      ).toBe(true),
    );
  });

  it('uses one panel instance and hiding clears timers and aborts the read in flight', async () => {
    vi.useFakeTimers();
    const { context, options, signals } = setup();
    stubMetricsFetch(signals);
    const opened = MonitorPanel.createOrShow(context, options);
    expect(MonitorPanel.createOrShow(context, options)).toBe(opened);
    expect(panelRevealCalls()).toBe(1);
    state.onState?.({ webviewPanel: { visible: true } });
    await vi.waitFor(() => expect(signals.length).toBeGreaterThan(0));
    const inFlight = signals[0];
    state.onState?.({ webviewPanel: { visible: false } });
    expect(inFlight.aborted).toBe(true);
    state.onState?.({ webviewPanel: { visible: true } });
    state.onState?.({ webviewPanel: { visible: false } });
    const diagnostics = diagnosticsOf(opened);
    expect(diagnostics.timers).toBe(0);
    expect(diagnostics.controllers).toHaveLength(0);
    vi.useRealTimers();
  });

  it('disposal clears timers and aborts the read in flight', async () => {
    const { context, options, signals } = setup();
    // A read that never answers: its controller is still live when the panel goes away.
    const fetchImpl = vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise<Response>(() => undefined);
    }) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchImpl);
    const opened = MonitorPanel.createOrShow(context, options);
    state.onState?.({ webviewPanel: { visible: true } });
    await vi.waitFor(() => expect(signals.length).toBeGreaterThan(0));
    // The panel is also listening for Forge's own finished requests, for the table.
    expect(diagnosticsOf(opened).capturing).toBe(true);
    opened.dispose();
    expect(signals[0].aborted).toBe(true);
    const diagnostics = diagnosticsOf(opened);
    expect(diagnostics.timers).toBe(0);
    expect(diagnostics.controllers).toHaveLength(0);
    expect(diagnostics.capturing).toBe(false);
    expect(MonitorPanel.current).toBeUndefined();
  });

  it('posts the whole /metrics document, every key the page reads', async () => {
    const { context, options, signals } = setup();
    stubMetricsFetch(signals);
    MonitorPanel.createOrShow(context, options);
    state.onState?.({ webviewPanel: { visible: true } });
    await vi.waitFor(() => expect(postedMessages(state.panel).length).toBeGreaterThan(0));
    const messages = postedMessages(state.panel);
    const metrics = messages.map((message) => message.metrics).find((value) => value !== undefined);
    // A local Strata engine with hardware gets the CPU sparklines Forge keeps, as gaps here (no CPU sensor).
    expect(metrics).toEqual({
      ...METRICS,
      forge: { today: { turns: 7 } },
      history: { ...METRICS.history, cpu_temp: [null], measured_power: [null] },
    });
    expect(messages.every((message) => message.type === 'monitorMetrics')).toBe(true);
  });

  it("keeps the engine's own forge block when it sends one", async () => {
    const { context, options, signals } = setup();
    stubMetricsFetch(signals, { ...METRICS, forge: { today: { turns: 3 }, stale: false } });
    MonitorPanel.createOrShow(context, options);
    state.onState?.({ webviewPanel: { visible: true } });
    await vi.waitFor(() =>
      expect(
        postedMessages(state.panel)
          .map((message) => message.metrics)
          .some((metrics) => (metrics?.forge as { stale?: boolean } | undefined)?.stale === false),
      ).toBe(true),
    );
    const metrics = postedMessages(state.panel)
      .map((message) => message.metrics)
      .find((value) => (value?.forge as { stale?: boolean } | undefined)?.stale === false);
    expect(metrics?.forge).toEqual({ today: { turns: 3 }, stale: false });
  });

  it('says so in the panel when the engine answers badly', async () => {
    const { context, options } = setup();
    const fetchImpl = vi.fn(
      async () => new Response('', { status: 401 }),
    ) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchImpl);
    MonitorPanel.createOrShow(context, options);
    state.onState?.({ webviewPanel: { visible: true } });
    await vi.waitFor(() =>
      expect(postedMessages(state.panel).at(-1)).toEqual({
        type: 'monitorMetrics',
        metrics: { error: '/metrics answered HTTP 401' },
      }),
    );
  });
});

/** Every message the panel posted, whatever its type (F3/F4 post non-metrics messages). */
describe('Monitor model switch order (F18)', () => {
  it('posts the models snapshot before the metrics of a switched model', async () => {
    const { context, options, signals } = setup();
    const config = options.getConfig() as unknown as {
      models: Array<Record<string, unknown>>;
      active_model: string;
    };
    config.models.push({
      ...config.models[0],
      name: 'strata-two',
      endpoint: 'http://127.0.0.1:8092/v1',
    });
    stubMetricsFetch(signals);
    const panel = MonitorPanel.createOrShow(context, options);
    const pollers = (panel as unknown as { pollers: { refresh: () => void } }).pollers;
    state.onMessage?.({ type: 'ready' });
    await vi.waitFor(() => expect(allPostedMessages(state.panel).length).toBeGreaterThan(0));
    const before = allPostedMessages(state.panel).length;

    // The engine switches model on its own; the next reading must carry the new header first.
    config.active_model = 'strata-two';
    pollers.refresh();

    await vi.waitFor(() =>
      expect(
        allPostedMessages(state.panel)
          .slice(before)
          .some((m) => m.type === 'monitorMetrics'),
      ).toBe(true),
    );
    const after = allPostedMessages(state.panel).slice(before);
    const modelsAt = after.findIndex(
      (m) => m.type === 'monitorModels' && JSON.stringify(m).includes('strata-two'),
    );
    const metricsAt = after.findIndex((m) => m.type === 'monitorMetrics');
    expect(modelsAt).toBeGreaterThanOrEqual(0);
    expect(modelsAt).toBeLessThan(metricsAt);
  });
});

function allPostedMessages(
  panel: Record<string, unknown> | undefined,
): Array<Record<string, unknown>> {
  const webview = panel?.webview as { postMessage: { mock: { calls: unknown[][] } } } | undefined;
  if (!webview) return [];
  return webview.postMessage.mock.calls.map((call) => call[0] as Record<string, unknown>);
}

describe('Monitor layout and pick persistence (F3/F4)', () => {
  it('writes the layout the page sends into globalState, and a null clears a key', () => {
    const { context, options, globalStore } = setup();
    stubMetricsFetch([]);
    MonitorPanel.createOrShow(context, options);
    state.onMessage?.({
      type: 'monitorLayout',
      layout: { cardOrder: ['speed', 'gpu'], hiddenCards: ['ups'], gpu: '1' },
    });
    expect(globalStore.get('monitor.cardOrder')).toEqual(['speed', 'gpu']);
    expect(globalStore.get('monitor.hiddenCards')).toEqual(['ups']);
    expect(globalStore.get('monitor.gpu')).toBe('1');
    // "Reset layout" posts nulls: all three keys go away.
    state.onMessage?.({
      type: 'monitorLayout',
      layout: { cardOrder: null, hiddenCards: null, gpu: null },
    });
    expect(globalStore.has('monitor.cardOrder')).toBe(false);
    expect(globalStore.has('monitor.hiddenCards')).toBe(false);
    expect(globalStore.has('monitor.gpu')).toBe(false);
  });

  it('sends the stored layout and the models list back on ready', async () => {
    const { context, options, signals, globalStore } = setup();
    stubMetricsFetch(signals);
    globalStore.set('monitor.cardOrder', ['gpu']);
    globalStore.set('monitor.hiddenCards', ['ups']);
    globalStore.set('monitor.gpu', '0');
    MonitorPanel.createOrShow(context, options);
    state.onMessage?.({ type: 'ready' });
    await vi.waitFor(() => expect(allPostedMessages(state.panel).length).toBeGreaterThan(0));
    const messages = allPostedMessages(state.panel);
    expect(messages).toContainEqual({
      type: 'monitorLayout',
      layout: { cardOrder: ['gpu'], hiddenCards: ['ups'], gpu: '0' },
    });
    const models = messages.find((message) => message.type === 'monitorModels');
    expect(models?.models).toEqual([
      { name: 'strata-demo', displayName: 'strata-demo', port: 8091, ready: true },
    ]);
    expect(models?.picked).toBe(null);
    expect(models?.shown).toEqual({
      name: 'strata-demo',
      displayName: 'strata-demo',
      port: 8091,
      ready: true,
    });
  });

  it('stores the picker pick and posts the models list carrying it (F4)', async () => {
    const { context, options, signals, globalStore } = setup();
    stubMetricsFetch(signals);
    MonitorPanel.createOrShow(context, options);
    state.onMessage?.({ type: 'ready' });
    await vi.waitFor(() => expect(allPostedMessages(state.panel).length).toBeGreaterThan(0));
    state.onMessage?.({ type: 'pick', model: 'strata-demo' });
    await vi.waitFor(() => expect(globalStore.get('monitor.pickedModel')).toBe('strata-demo'));
    await vi.waitFor(() =>
      expect(
        allPostedMessages(state.panel)
          .filter((message) => message.type === 'monitorModels')
          .at(-1)?.picked,
      ).toBe('strata-demo'),
    );
    // "Follow active": the pick clears and the posted list says so.
    state.onMessage?.({ type: 'pick', model: null });
    await vi.waitFor(() => expect(globalStore.has('monitor.pickedModel')).toBe(false));
    await vi.waitFor(() =>
      expect(
        allPostedMessages(state.panel)
          .filter((message) => message.type === 'monitorModels')
          .at(-1)?.picked,
      ).toBe(null),
    );
  });

  it('setPickedModel triggers pollers.refresh() and respects disposed', async () => {
    const { context, options, signals } = setup();
    stubMetricsFetch(signals);
    const panel = MonitorPanel.createOrShow(context, options);
    const pollers = (panel as unknown as { pollers: { refresh: () => void } }).pollers;
    const refreshSpy = vi.spyOn(pollers, 'refresh');
    state.onMessage?.({ type: 'ready' });
    await vi.waitFor(() => expect(allPostedMessages(state.panel).length).toBeGreaterThan(0));

    state.onMessage?.({ type: 'pick', model: 'strata-demo' });
    await vi.waitFor(() => expect(refreshSpy).toHaveBeenCalledTimes(1));

    // When disposed while globalState.update is pending, postModels and refresh are skipped.
    let resolveUpdate!: () => void;
    vi.spyOn(context.globalState, 'update').mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveUpdate = resolve;
        }),
    );
    const messagesBefore = allPostedMessages(state.panel).length;
    state.onMessage?.({ type: 'pick', model: null });
    panel.dispose();
    resolveUpdate();
    await Promise.resolve();
    await Promise.resolve();
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(
      allPostedMessages(state.panel)
        .slice(messagesBefore)
        .filter((m) => m.type === 'monitorModels'),
    ).toEqual([]);
  });
});

function panelRevealCalls(): number {
  const panel = state.panel as { reveal: { mock: { calls: unknown[] } } };
  return panel.reveal.mock.calls.length;
}

function postedMessages(
  panel: Record<string, unknown> | undefined,
): Array<{ type: string; metrics: MetricsDocument }> {
  const webview = panel?.webview as { postMessage: { mock: { calls: unknown[][] } } } | undefined;
  if (!webview) return [];
  const out: Array<{ type: string; metrics: MetricsDocument }> = [];
  for (const call of webview.postMessage.mock.calls) {
    const value = call[0];
    if (value && typeof value === 'object' && 'type' in value && 'metrics' in value) {
      out.push(value as { type: string; metrics: MetricsDocument });
    }
  }
  return out;
}

function diagnosticsOf(panel: unknown): {
  timers: number;
  controllers: AbortController[];
  capturing: boolean;
} {
  return (
    panel as unknown as {
      pollers: {
        diagnostics(): { timers: number; controllers: AbortController[]; capturing: boolean };
      };
    }
  ).pollers.diagnostics();
}
