/**
 * The Monitor's refresh rate, and the guard that keeps a slow read from stacking.
 *
 * Strata's own page asks for a reading once a second, so the panel does too: the
 * engine, hardware and CPU readings are armed on the same clock. A `/metrics` that
 * outlives its tick must not start a second read of that same source, or a stalling
 * engine would get one request per tick on top of the one it is still answering.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ForgeConfig } from '../../src/config/types';
import type { MonitorPollerOptions } from '../../src/monitor/monitorPollers';
import { createMonitorPollers } from '../../src/monitor/monitorPollers';
import type { MetricsDocument } from '../../src/monitor/monitorTypes';
import { testConfig } from '../support/configFixture';

const strataConfig: ForgeConfig = testConfig({
  active_model: 'strata-x',
  models: [
    {
      name: 'strata-x',
      provider: 'openai-compatible',
      endpoint: 'http://127.0.0.1:8091/v1',
      stats: 'strata',
    },
  ],
});

const llamaConfig: ForgeConfig = testConfig({
  active_model: 'nemo',
  models: [{ name: 'nemo' }],
  monitor: { cpu: 'http://127.0.0.1:8085' },
});

/** A reading the test answers by hand, so one can be held open across ticks. */
interface Held {
  resolve: (response: Response) => void;
}

/** The hooks a test sets beyond the defaults: the stats read, and the picked model. */
interface StartExtras {
  getStats?: () => never;
  getPickedModel?: () => string | undefined;
}

function startPollers(
  config: ForgeConfig,
  holdOpen: Held[] | undefined,
  extras: StartExtras = {},
): {
  pollers: ReturnType<typeof createMonitorPollers>;
  urls: string[];
  gpuProbes: () => number;
  posts: MetricsDocument[];
} {
  const urls: string[] = [];
  const posts: MetricsDocument[] = [];
  let probes = 0;
  const fetchImpl = vi.fn((url: string) => {
    urls.push(url);
    if (holdOpen) {
      return new Promise<Response>((resolve) => holdOpen.push({ resolve }));
    }
    return Promise.resolve(
      new Response(JSON.stringify({ live: { state: 'idle' } }), { status: 200 }),
    );
  }) as unknown as typeof fetch;
  const pollers = createMonitorPollers({
    getConfig: () => config,
    pool: {
      isConfirmedLoaded: () => true,
      isModelReady: () => true,
      modelBaseUrl: () => 'http://127.0.0.1:8080',
      refreshExternalResidency: async () => undefined,
    },
    getStats: extras.getStats ?? (() => ({}) as never),
    getFreshStats: () => ({}) as never,
    getSecret: async () => undefined,
    probeGpus: async () => {
      probes += 1;
      return [] as never;
    },
    getPickedModel: extras.getPickedModel,
    fetchImpl,
    post: (metrics: MetricsDocument) => posts.push(metrics),
  } as unknown as MonitorPollerOptions);
  // The llama.cpp and CPU readers call `fetch` themselves rather than taking the
  // injected one, so the recorder has to be the global.
  vi.stubGlobal('fetch', fetchImpl);
  return { pollers, urls, gpuProbes: () => probes, posts };
}

describe('the Monitor refresh rate', () => {
  it('asks a Strata engine for its numbers once a second', async () => {
    vi.useFakeTimers();
    const { pollers, urls } = startPollers(strataConfig, undefined);
    pollers.start();
    try {
      // One reading at once, then one per second: three by the two-second mark.
      await vi.advanceTimersByTimeAsync(2000);
      expect(urls.filter((url) => url.includes('/metrics'))).toHaveLength(3);
    } finally {
      pollers.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('asks for the hardware and CPU readings on the same clock', async () => {
    vi.useFakeTimers();
    const { pollers, urls, gpuProbes } = startPollers(llamaConfig, undefined);
    pollers.start();
    try {
      await vi.advanceTimersByTimeAsync(2000);
      expect(gpuProbes()).toBe(3);
      expect(urls.filter((url) => url.includes('8085'))).toHaveLength(3);
    } finally {
      pollers.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('never starts a second read of a source whose previous read is still running', async () => {
    vi.useFakeTimers();
    const held: Held[] = [];
    const { pollers, urls } = startPollers(strataConfig, held);
    pollers.start();
    try {
      expect(urls).toHaveLength(1);
      // The tick at one second lands while the first read is still open.
      await vi.advanceTimersByTimeAsync(1500);
      expect(urls).toHaveLength(1);
      expect(held).toHaveLength(1);
      // The next tick, with nothing in flight, starts the next read.
      held[0]?.resolve(new Response(JSON.stringify({ live: { state: 'idle' } }), { status: 200 }));
      await vi.advanceTimersByTimeAsync(1000);
      expect(urls).toHaveLength(2);
    } finally {
      pollers.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe('a read that throws', () => {
  it('posts its error without the blank flag, so the page shows the error', async () => {
    vi.useFakeTimers();
    let broken = false;
    const { pollers, posts } = startPollers(llamaConfig, undefined, {
      getStats: () => {
        if (broken) throw new Error('stats broke');
        return {} as never;
      },
    });
    pollers.start();
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(posts.length).toBeGreaterThan(0);
      broken = true;
      await vi.advanceTimersByTimeAsync(1000);
      const errors = posts.filter((post) => 'error' in post);
      expect(errors).toContainEqual({ error: 'stats broke' });
      for (const post of errors) expect(post).not.toHaveProperty('blank');
    } finally {
      pollers.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe('the Monitor history on a pick change (F19)', () => {
  it('starts the graphs of the newly picked model from nothing', async () => {
    vi.useFakeTimers();
    const config = testConfig({
      active_model: 'nemo',
      models: [{ name: 'nemo' }, { name: 'gemma' }],
      monitor: { cpu: 'http://127.0.0.1:8085' },
    });
    let picked: string | undefined = 'nemo';
    const { pollers, posts } = startPollers(config, undefined, {
      getPickedModel: () => picked,
    });
    pollers.start();
    const samplesOf = (post: MetricsDocument | undefined): number => {
      const series = post?.history?.gpu_util;
      return Array.isArray(series) ? series.length : 0;
    };
    try {
      await vi.advanceTimersByTimeAsync(5000);
      const nemoBefore = posts.filter((post) => post.engine?.model === 'nemo');
      expect(samplesOf(nemoBefore.at(-1))).toBeGreaterThan(1);
      picked = 'gemma';
      pollers.refresh();
      await vi.advanceTimersByTimeAsync(0);
      const gemma = posts.filter((post) => post.engine?.model === 'gemma');
      expect(gemma.length).toBeGreaterThan(0);
      for (const post of gemma) expect(samplesOf(post)).toBeLessThanOrEqual(1);
    } finally {
      pollers.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
