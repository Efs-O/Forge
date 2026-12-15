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
      expect(snapshot.shown).toEqual({ displayName: 'Qwen4 3060', port: 8094, ready: true });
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
      expect(snapshot.shown).toEqual({ displayName: 'Qwen4 3060', port: 8094, ready: false });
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
      expect(snapshot.shown).toEqual({ displayName: 'strata-a', port: 8093, ready: true });
      // The stored pick is ignored while its model is not loaded: the page shows
      // "Follow active" until it comes back.
      expect(snapshot.picked).toBe(null);
      expect(snapshot.models.map((model) => model.name)).toEqual(['strata-a']);
    } finally {
      pollers.dispose();
    }
  });

  it('ignores a pick that names a loaded model the picker does not list', () => {
    // A loaded llama.cpp model is not a Strata entry: shown() and models() must use
    // the same test, so the pick falls back instead of holding a model the picker
    // never offered.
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
        modelBaseUrl: () => 'http://127.0.0.1:8080',
      },
      getStats: () => ({}) as never,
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
      expect(snapshot.picked).toBe(null);
      expect(snapshot.models.map((model) => model.name)).toEqual(['strata-a']);
      expect(snapshot.shown).toEqual({ displayName: 'strata-a', port: 8093, ready: true });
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
