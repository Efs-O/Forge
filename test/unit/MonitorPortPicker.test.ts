/**
 * The Monitor's model picker (plan F4, 2026-12-15): with two Strata ports loaded the
 * owner picks one; the pick holds while that model is loaded — ready or not — and is
 * ignored once it is unloaded, falling back to `shownModel()`. Clear resets only the
 * port being shown.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ForgeConfig } from '../../src/config/types';
import type { MonitorPollerOptions } from '../../src/monitor/monitorPollers';
import { createMonitorPollers } from '../../src/monitor/monitorPollers';
import { testConfig } from '../support/configFixture';

const config: ForgeConfig = testConfig({
  active_model: 'strata-a',
  models: [
    {
      name: 'strata-a',
      provider: 'openai-compatible',
      endpoint: 'http://127.0.0.1:8093/v1',
      stats: 'strata',
    },
    {
      name: 'strata-b',
      provider: 'openai-compatible',
      endpoint: 'http://127.0.0.1:8094/v1',
      stats: 'strata',
      display_name: 'Qwen4 3060',
    },
  ],
});

interface Status {
  loaded: boolean;
  ready: boolean;
}

function pollersFor(
  status: Record<string, Status>,
  picked: string | undefined,
): { options: MonitorPollerOptions; urls: string[] } {
  const urls: string[] = [];
  const fetchImpl = vi.fn((url: string) => {
    urls.push(url);
    return Promise.resolve(
      new Response(JSON.stringify({ live: { state: 'idle' } }), { status: 200 }),
    );
  }) as unknown as typeof fetch;
  const options = {
    getConfig: () => config,
    pool: {
      isLoaded: (name: string) => status[name]?.loaded ?? false,
      isModelReady: (name: string) => status[name]?.ready ?? false,
      modelBaseUrl: () => null,
    },
    getStats: () => ({}) as never,
    getFreshStats: () => ({}) as never,
    getSecret: async () => undefined,
    probeGpus: async () => [] as never,
    fetchImpl,
    post: () => {},
    getPickedModel: () => picked,
  } as unknown as MonitorPollerOptions;
  return { options, urls };
}

describe('the Monitor model picker', () => {
  it('holds the pick while its model is loaded, and lists every loaded Strata model', () => {
    const { options } = pollersFor(
      { 'strata-a': { loaded: true, ready: true }, 'strata-b': { loaded: true, ready: true } },
      'strata-b',
    );
    const pollers = createMonitorPollers(options);
    try {
      const snapshot = pollers.models();
      expect(snapshot.models).toEqual([
        { name: 'strata-a', displayName: 'strata-a', port: 8093, ready: true },
        { name: 'strata-b', displayName: 'Qwen4 3060', port: 8094, ready: true },
      ]);
      expect(snapshot.picked).toBe('strata-b');
      // The header names the picked model and its port, not the active one.
      expect(snapshot.shown).toEqual({
        name: 'strata-b',
        displayName: 'Qwen4 3060',
        port: 8094,
        ready: true,
      });
    } finally {
      pollers.dispose();
    }
  });

  it('keeps a picked model that is loaded but not ready shown, flagged not ready', () => {
    const { options } = pollersFor(
      { 'strata-a': { loaded: true, ready: true }, 'strata-b': { loaded: true, ready: false } },
      'strata-b',
    );
    const pollers = createMonitorPollers(options);
    try {
      const snapshot = pollers.models();
      expect(snapshot.shown).toEqual({
        name: 'strata-b',
        displayName: 'Qwen4 3060',
        port: 8094,
        ready: false,
      });
      expect(snapshot.picked).toBe('strata-b');
    } finally {
      pollers.dispose();
    }
  });

  it('falls back to shownModel() when the picked model is unloaded', () => {
    const { options } = pollersFor(
      { 'strata-a': { loaded: true, ready: true }, 'strata-b': { loaded: false, ready: false } },
      'strata-b',
    );
    const pollers = createMonitorPollers(options);
    try {
      const snapshot = pollers.models();
      expect(snapshot.shown).toEqual({
        name: 'strata-a',
        displayName: 'strata-a',
        port: 8093,
        ready: true,
      });
      // The stored pick is ignored while its model is not loaded: the page shows
      // "Follow active" until it comes back.
      expect(snapshot.picked).toBe(null);
      expect(snapshot.models.map((model) => model.name)).toEqual(['strata-a']);
    } finally {
      pollers.dispose();
    }
  });

  it('includes loaded llama.cpp models with their port and makes them pickable', () => {
    const llamaConfig = testConfig({
      active_model: 'strata-a',
      models: [
        {
          name: 'strata-a',
          provider: 'openai-compatible',
          endpoint: 'http://127.0.0.1:8093/v1',
          stats: 'strata',
        },
        { name: 'gemma-x', provider: 'llama.cpp' },
      ],
    });
    const options = {
      getConfig: () => llamaConfig,
      pool: {
        isLoaded: () => true,
        isModelReady: (name: string) => name === 'strata-a',
        modelBaseUrl: (name: string) => (name === 'gemma-x' ? 'http://127.0.0.1:8080' : null),
      },
      getStats: () => ({}) as never,
      getFreshStats: () => ({}) as never,
      getSecret: async () => undefined,
      probeGpus: async () => [] as never,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ live: { state: 'idle' } }), { status: 200 })) as typeof fetch,
      post: () => {},
      getPickedModel: () => 'gemma-x',
    } as unknown as MonitorPollerOptions;
    const pollers = createMonitorPollers(options);
    try {
      const snapshot = pollers.models();
      expect(snapshot.picked).toBe('gemma-x');
      expect(snapshot.models).toEqual([
        { name: 'strata-a', displayName: 'strata-a', port: 8093, ready: true },
        { name: 'gemma-x', displayName: 'gemma-x', port: 8080, ready: false },
      ]);
      expect(snapshot.shown).toEqual({
        name: 'gemma-x',
        displayName: 'gemma-x',
        port: 8080,
        ready: false,
      });
    } finally {
      pollers.dispose();
    }
  });

  it('excludes non-monitorable models (e.g. ollama) from the picker and ignores picks naming them', () => {
    const mixedConfig = testConfig({
      active_model: 'strata-a',
      models: [
        {
          name: 'strata-a',
          provider: 'openai-compatible',
          endpoint: 'http://127.0.0.1:8093/v1',
          stats: 'strata',
        },
        { name: 'ollama-qwen', provider: 'ollama' },
      ],
    });
    const options = {
      getConfig: () => mixedConfig,
      pool: {
        isLoaded: () => true,
        isModelReady: () => true,
        modelBaseUrl: () => null,
      },
      getStats: () => ({}) as never,
      getFreshStats: () => ({}) as never,
      getSecret: async () => undefined,
      probeGpus: async () => [] as never,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ live: { state: 'idle' } }), { status: 200 })) as typeof fetch,
      post: () => {},
      getPickedModel: () => 'ollama-qwen',
    } as unknown as MonitorPollerOptions;
    const pollers = createMonitorPollers(options);
    try {
      const snapshot = pollers.models();
      expect(snapshot.picked).toBe(null);
      expect(snapshot.models.map((model) => model.name)).toEqual(['strata-a']);
      expect(snapshot.shown).toEqual({
        name: 'strata-a',
        displayName: 'strata-a',
        port: 8093,
        ready: true,
      });
    } finally {
      pollers.dispose();
    }
  });

  it('Follow active switches to a busy model and stays sticky when two models are busy', () => {
    const busy = new Set<string>(['strata-b']);
    const options = {
      getConfig: () => config,
      pool: {
        isLoaded: () => true,
        isModelReady: () => true,
        modelBaseUrl: () => null,
        hasActiveTurn: (name: string) => busy.has(name),
      },
      getStats: () => ({}) as never,
      getFreshStats: () => ({}) as never,
      getSecret: async () => undefined,
      probeGpus: async () => [] as never,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ live: { state: 'idle' } }), { status: 200 })) as typeof fetch,
      post: () => {},
      getPickedModel: () => undefined,
    } as unknown as MonitorPollerOptions;
    const pollers = createMonitorPollers(options);
    try {
      // strata-b is busy even though config.active_model is strata-a.
      expect(pollers.models().shown?.name).toBe('strata-b');
      // Now strata-a also becomes busy: stay sticky on strata-b (no flicker).
      busy.add('strata-a');
      expect(pollers.models().shown?.name).toBe('strata-b');
      // When strata-b goes idle, switch to busy strata-a.
      busy.delete('strata-b');
      expect(pollers.models().shown?.name).toBe('strata-a');
    } finally {
      pollers.dispose();
    }
  });

  it('Follow active prefers idle monitorable models over non-monitorable loaded models', () => {
    const mixedConfig = testConfig({
      active_model: 'ollama-qwen',
      models: [
        { name: 'ollama-qwen', provider: 'ollama' },
        {
          name: 'strata-a',
          provider: 'openai-compatible',
          endpoint: 'http://127.0.0.1:8093/v1',
          stats: 'strata',
        },
      ],
    });
    const options = {
      getConfig: () => mixedConfig,
      pool: {
        isLoaded: () => true,
        isModelReady: () => true,
        modelBaseUrl: () => null,
      },
      getStats: () => ({}) as never,
      getFreshStats: () => ({}) as never,
      getSecret: async () => undefined,
      probeGpus: async () => [] as never,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ live: { state: 'idle' } }), { status: 200 })) as typeof fetch,
      post: () => {},
      getPickedModel: () => undefined,
    } as unknown as MonitorPollerOptions;
    const pollers = createMonitorPollers(options);
    try {
      expect(pollers.models().shown?.name).toBe('strata-a');
    } finally {
      pollers.dispose();
    }
  });

  it('refresh() aborts stale in-flight hardware polls on llama-a when switching to strata-b', async () => {
    const switchConfig = testConfig({
      active_model: 'llama-a',
      models: [
        { name: 'llama-a', provider: 'llama.cpp' },
        {
          name: 'strata-b',
          provider: 'openai-compatible',
          endpoint: 'http://127.0.0.1:8094/v1',
          stats: 'strata',
        },
      ],
    });
    let picked: string | undefined = 'llama-a';
    const posted: Array<Record<string, unknown>> = [];
    let resolveSlowHw: ((gpus: never[]) => void) | undefined;
    let slowHwAborted = false;

    const fetchImpl = vi.fn((url: string) => {
      if (url.includes('8094')) {
        return Promise.resolve(
          new Response(JSON.stringify({ engine: { model: 'fresh-b' } }), { status: 200 }),
        );
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    }) as unknown as typeof fetch;

    const probeGpus = vi.fn((signal: AbortSignal) => {
      return new Promise<never[]>((resolve) => {
        resolveSlowHw = resolve;
        signal.addEventListener('abort', () => {
          slowHwAborted = true;
          resolve([]);
        });
      });
    });

    const options = {
      getConfig: () => switchConfig,
      pool: {
        isLoaded: () => true,
        isModelReady: () => true,
        modelBaseUrl: (name: string) => (name === 'llama-a' ? 'http://127.0.0.1:8080' : null),
      },
      getStats: () => ({}) as never,
      getFreshStats: () => ({}) as never,
      getSecret: async () => undefined,
      probeGpus,
      fetchImpl,
      post: (metrics: Record<string, unknown>) => posted.push(metrics),
      getPickedModel: () => picked,
    } as unknown as MonitorPollerOptions;

    const pollers = createMonitorPollers(options);
    try {
      pollers.start();
      await vi.waitFor(() => expect(resolveSlowHw).toBeDefined());
      picked = 'strata-b';
      pollers.refresh();
      expect(slowHwAborted).toBe(true);
      await vi.waitFor(() =>
        expect(
          posted.some((m) => (m.engine as { model?: string } | undefined)?.model === 'fresh-b'),
        ).toBe(true),
      );
    } finally {
      pollers.dispose();
    }
  });

  it('refresh() aborts stale in-flight engine poll without deleting new controller or overwriting metrics', async () => {
    let picked: string | undefined = 'strata-a';
    const posted: Array<Record<string, unknown>> = [];
    let resolveSlowOldFetch: ((res: Response) => void) | undefined;
    let slowOldSignalAborted = false;
    let resolveFreshFetch: ((res: Response) => void) | undefined;

    const fetchImpl = vi.fn((url: string, init?: RequestInit) => {
      if (url.includes('8093')) {
        return new Promise<Response>((resolve) => {
          resolveSlowOldFetch = resolve;
          init?.signal?.addEventListener('abort', () => {
            slowOldSignalAborted = true;
          });
        });
      }
      return new Promise<Response>((resolve) => {
        resolveFreshFetch = resolve;
      });
    }) as unknown as typeof fetch;

    const options = {
      getConfig: () => config,
      pool: {
        isLoaded: () => true,
        isModelReady: () => true,
        modelBaseUrl: () => null,
      },
      getStats: () => ({}) as never,
      getFreshStats: () => ({}) as never,
      getSecret: async () => undefined,
      probeGpus: async () => [] as never,
      fetchImpl,
      post: (metrics: Record<string, unknown>) => posted.push(metrics),
      getPickedModel: () => picked,
    } as unknown as MonitorPollerOptions;

    const pollers = createMonitorPollers(options);
    try {
      pollers.start();
      await vi.waitFor(() => expect(resolveSlowOldFetch).toBeDefined());
      picked = 'strata-b';
      pollers.refresh();
      expect(slowOldSignalAborted).toBe(true);
      await vi.waitFor(() => expect(resolveFreshFetch).toBeDefined());

      // Settle the aborted old read while the new strata-b engine read is still in flight.
      resolveSlowOldFetch?.(
        new Response(JSON.stringify({ engine: { model: 'stale-a' } }), { status: 200 }),
      );
      await Promise.resolve();
      await Promise.resolve();

      // The old read's finally block must not delete the new controller, and stale-a must not post.
      expect(pollers.diagnostics().controllers).toHaveLength(1);
      expect(
        posted.some((m) => (m.engine as { model?: string } | undefined)?.model === 'stale-a'),
      ).toBe(false);

      // Now settle the new read and verify fresh-b posts.
      resolveFreshFetch?.(
        new Response(JSON.stringify({ engine: { model: 'fresh-b' } }), { status: 200 }),
      );
      await vi.waitFor(() =>
        expect(
          posted.some((m) => (m.engine as { model?: string } | undefined)?.model === 'fresh-b'),
        ).toBe(true),
      );
      expect(pollers.diagnostics().controllers).toHaveLength(0);
    } finally {
      pollers.dispose();
    }
  });

  it('Clear resets only the port being shown, which the pick decides', async () => {
    const { options, urls } = pollersFor(
      { 'strata-a': { loaded: true, ready: true }, 'strata-b': { loaded: true, ready: true } },
      'strata-b',
    );
    const pollers = createMonitorPollers(options);
    try {
      pollers.clear();
      await vi.waitFor(() => expect(urls.some((url) => url.includes('metrics/reset'))).toBe(true));
      expect(urls.filter((url) => url.includes('metrics/reset'))).toHaveLength(1);
      expect(urls.find((url) => url.includes('metrics/reset'))).toContain('8094');
    } finally {
      pollers.dispose();
    }
  });
});
