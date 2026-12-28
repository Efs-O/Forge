import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ControlStats } from '../../src/backend/controlStats';
import type { IBackendPool } from '../../src/backend/BackendPool';
import type { ForgeConfig } from '../../src/config/types';
import type { ModelConfig } from '../../src/config/modelTypes';
import { CLOUD_IDLE_MS } from '../../src/monitor/cloudState';
import type { MonitorPollerOptions, MonitorPollers } from '../../src/monitor/monitorPollers';
import { createMonitorPollers } from '../../src/monitor/monitorPollers';
import type { MetricsDocument } from '../../src/monitor/monitorTypes';
import type { GpuInfo } from '../../src/system/systemProbes';
import {
  createRequestClientClock,
  createRequestStatsReporter,
} from '../../src/sessions/requestStats';
import { ModelConfigSchema } from '../../src/config/modelSchema';
import { testConfig } from '../support/configFixture';

// The machine readers: a fixed CPU reading and a fixed UPS table, so the cloud document
// can be checked for both. Nothing touches a socket or LibreHardwareMonitor.
vi.mock('../../src/monitor/lhmCpuStats', () => ({
  readLhmCpuStats: vi.fn(async () => ({ tempC: 61, powerW: 88, clockMhz: 5000 })),
}));
vi.mock('../../src/monitor/nutClient', () => ({
  readNutStats: vi.fn(async () => ({ values: { 'ups.status': 'OL' } })),
}));

const CLOUD: ModelConfig = {
  name: 'or-model',
  provider: 'openrouter',
  display_name: 'Cloud Model',
};
const CLOUD_2: ModelConfig = { name: 'or-model-2', provider: 'openrouter' };
const LOCAL: ModelConfig = { name: 'local-x', provider: 'llama.cpp' };

/** A finished request on a model: `ok` ends with a stop reason, any other fails. */
function finishRequest(model: string, outcome: 'ok' | 'fail'): void {
  const reporter = createRequestStatsReporter({
    body: JSON.stringify({ model }),
    url: 'https://openrouter.ai/api/v1/chat/completions',
    model,
    sentAtMs: Date.now(),
    clientClock: createRequestClientClock(),
    onCallbackError: () => undefined,
  });
  if (outcome === 'ok') reporter.complete('stop');
  else reporter.fail(new Error('upstream refused'));
}

/**
 * A finished request with usage and a timed first token, on a clock the test sets: the first
 * token lands at 1 s and the reply ends at 3 s, so the client span is 2 s.
 */
function finishTimedRequest(model: string, completionTokens: number): void {
  let now = 0;
  const clock = createRequestClientClock(() => now);
  const reporter = createRequestStatsReporter({
    body: JSON.stringify({ model }),
    url: 'https://openrouter.ai/api/v1/chat/completions',
    model,
    sentAtMs: Date.now(),
    clientClock: clock,
    onCallbackError: () => undefined,
  });
  now = 1_000;
  clock.firstToken();
  now = 3_000;
  reporter.setUsage({ prompt_tokens: 1000, completion_tokens: completionTokens });
  reporter.complete('stop');
}

interface HarnessOptions {
  gpus?: GpuInfo[];
  models?: ModelConfig[];
  /** Local model names with a live turn (the pool's `hasActiveTurn`). */
  busyLocal?: Set<string>;
  picked?: string;
  /** The session-log tally the fresh stats read returns (the day base). */
  freshByModel?: Record<string, { requests: number; cost_usd: number | null }>;
  /** Models the pool reports as confirmed loaded (default: the local model). */
  confirmed?: string[];
  /** The local engine answers `/slots` with one busy slot, so its document says generating. */
  localSlotsBusy?: boolean;
}

const LOCAL_BASE = 'http://127.0.0.1:8080';

/** The local engine's answers: a busy slot when asked, and no Prometheus counters. */
function localEngineResponse(url: unknown, busy: boolean): Response {
  if (String(url).endsWith('/slots') && busy) {
    return new Response(JSON.stringify([{ id: 0, is_processing: true, n_past: 12 }]));
  }
  return new Response('{}');
}

interface Harness {
  pollers: MonitorPollers;
  posts: MetricsDocument[];
  fetchImpl: ReturnType<typeof vi.fn>;
  onModelsChanged: ReturnType<typeof vi.fn>;
  setPicked(value: string | undefined): void;
  activeTurns: Map<string, string>;
  clearedPick: () => number;
}

function harness(options: HarnessOptions = {}): Harness {
  let picked = options.picked;
  let clearedCount = 0;
  const posts: MetricsDocument[] = [];
  const fetchImpl = vi.fn(async (url: unknown) =>
    localEngineResponse(url, options.localSlotsBusy === true),
  );
  const onModelsChanged = vi.fn();
  const activeTurns = new Map<string, string>();
  const busyLocal = options.busyLocal ?? new Set<string>();
  const config: ForgeConfig = testConfig({
    active_model: 'local-x',
    monitor: { cpu: 'http://127.0.0.1:8085/data.json', ups: 'ups@127.0.0.1:3493' },
    models: options.models ?? [LOCAL, CLOUD],
  });
  const confirmed = options.confirmed ?? ['local-x'];
  const pool = {
    isConfirmedLoaded: (name: string) => confirmed.includes(name),
    isModelReady: () => true,
    modelBaseUrl: () => (options.localSlotsBusy ? LOCAL_BASE : null),
    refreshExternalResidency: async () => undefined,
    hasActiveTurn: (name: string) => busyLocal.has(name),
    isBusy: (name: string) => busyLocal.has(name),
  } as unknown as IBackendPool;
  const pollers = createMonitorPollers({
    pool,
    getConfig: () => config,
    getStats: () => ({ today: { by_model: {} } }) as unknown as ControlStats,
    // The cached stats are stale (no rows at all); only the fresh read carries the day's log.
    getFreshStats: () =>
      ({ today: { by_model: options.freshByModel ?? {} } }) as unknown as ControlStats,
    getSecret: async () => undefined,
    probeGpus: async () => options.gpus ?? [],
    fetchImpl: fetchImpl as unknown as typeof fetch,
    post: (metrics) => posts.push(metrics),
    getPickedModel: () => picked,
    clearPickedModel: () => {
      picked = undefined;
      clearedCount += 1;
    },
    getActiveTurnModels: () => activeTurns,
    onModelsChanged,
  } satisfies MonitorPollerOptions);
  return {
    pollers,
    posts,
    fetchImpl,
    onModelsChanged,
    setPicked: (value) => {
      picked = value;
    },
    activeTurns,
    clearedPick: () => clearedCount,
  };
}

describe('cloud models in the Monitor picker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('lists a cloud model with an ok request as ready, and not after a failed one', () => {
    const h = harness();
    h.pollers.start();
    try {
      expect(h.pollers.models().models.map((m) => m.name)).not.toContain('or-model');
      finishRequest('or-model', 'fail');
      expect(h.pollers.models().models.map((m) => m.name)).not.toContain('or-model');
      finishRequest('or-model', 'ok');
      const entry = h.pollers.models().models.find((m) => m.name === 'or-model');
      expect(entry?.ready).toBe(true);
      expect(entry?.port).toBeNull();
      expect(entry?.displayName).toBe('Cloud Model · OpenRouter');
    } finally {
      h.pollers.dispose();
    }
  });

  it('shows a cloud model while its first turn runs, before any request has finished', () => {
    const h = harness({ confirmed: [] });
    h.activeTurns.set('chat-1', 'or-model');
    h.pollers.start();
    try {
      expect(h.pollers.models().shown?.name).toBe('or-model');
      h.activeTurns.delete('chat-1');
      expect(h.pollers.models().models).toEqual([]);
    } finally {
      h.pollers.dispose();
    }
  });

  it('keeps a request that finished before the page was ready to start polling', () => {
    const h = harness({ confirmed: [] });
    try {
      finishRequest('or-model', 'ok');
      h.pollers.start();
      expect(h.pollers.models().shown?.name).toBe('or-model');
    } finally {
      h.pollers.dispose();
    }
  });

  it('drops the entry 15 minutes after its last ok request and says so', () => {
    const h = harness();
    h.pollers.start();
    try {
      finishRequest('or-model', 'ok');
      vi.advanceTimersByTime(CLOUD_IDLE_MS - 1);
      expect(h.pollers.models().models.map((m) => m.name)).toContain('or-model');
      vi.advanceTimersByTime(1);
      expect(h.pollers.models().models.map((m) => m.name)).not.toContain('or-model');
      expect(h.onModelsChanged).toHaveBeenCalled();
    } finally {
      h.pollers.dispose();
    }
  });

  it('clears a stored pick on a cloud model once its entry expires, and it stays cleared', () => {
    const h = harness();
    h.pollers.start();
    try {
      finishRequest('or-model', 'ok');
      h.setPicked('or-model');
      expect(h.pollers.models().picked).toBe('or-model');
      vi.advanceTimersByTime(CLOUD_IDLE_MS);
      expect(h.clearedPick()).toBe(1);
      finishRequest('or-model', 'ok');
      expect(h.pollers.models().picked).toBeNull();
    } finally {
      h.pollers.dispose();
    }
  });
});

describe('the picker order and the idle fallback', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('lists local engines by port ascending, then cloud models last', () => {
    const strata = (port: number): ModelConfig => ({
      name: `strata-${port}`,
      provider: 'openai-compatible',
      endpoint: `http://127.0.0.1:${port}/v1`,
      stats: 'strata',
    });
    const h = harness({
      models: [strata(8092), CLOUD, strata(8090), strata(8091)],
      confirmed: ['strata-8092', 'strata-8090', 'strata-8091'],
    });
    h.pollers.start();
    try {
      finishRequest('or-model', 'ok');
      expect(h.pollers.models().models.map((m) => m.name)).toEqual([
        'strata-8090',
        'strata-8091',
        'strata-8092',
        'or-model',
      ]);
    } finally {
      h.pollers.dispose();
    }
  });

  it('lists two live cloud models by display name, after the local entries', () => {
    // The name sorts after 'or-model' but the display name sorts before 'Cloud Model'.
    const aardvark: ModelConfig = {
      name: 'or-model-2',
      provider: 'openrouter',
      display_name: 'Aardvark',
    };
    const h = harness({ models: [LOCAL, CLOUD, aardvark] });
    h.pollers.start();
    try {
      finishRequest('or-model', 'ok');
      vi.advanceTimersByTime(1_000);
      finishRequest('or-model-2', 'ok');
      const listed = h.pollers.models().models;
      expect(listed.map((m) => m.name)).toEqual(['local-x', 'or-model-2', 'or-model']);
      // The sort uses the display name alone; the label shown still carries the provider.
      expect(listed.slice(1).map((m) => m.displayName)).toEqual([
        'Aardvark · OpenRouter',
        'Cloud Model · OpenRouter',
      ]);
    } finally {
      h.pollers.dispose();
    }
  });

  it('sorts cloud models of different providers by display name, not by provider', () => {
    // OpenAI sorts before OpenRouter by provider, so a provider-first sort would put
    // 'Beta · OpenAI' first. The display name sorts 'Alpha' first, and its label keeps
    // the provider suffix either way.
    const alphaOpenRouter: ModelConfig = {
      name: 'or-alpha',
      provider: 'openrouter',
      display_name: 'Alpha',
    };
    const betaOpenAi: ModelConfig = {
      name: 'oai-beta',
      provider: 'openai',
      display_name: 'Beta',
    };
    const h = harness({ models: [LOCAL, betaOpenAi, alphaOpenRouter] });
    h.pollers.start();
    try {
      finishRequest('or-alpha', 'ok');
      vi.advanceTimersByTime(1_000);
      finishRequest('oai-beta', 'ok');
      const listed = h.pollers.models().models;
      expect(listed.map((m) => m.name)).toEqual(['local-x', 'or-alpha', 'oai-beta']);
      expect(listed.slice(1).map((m) => m.displayName)).toEqual([
        'Alpha · OpenRouter',
        'Beta · OpenAI',
      ]);
    } finally {
      h.pollers.dispose();
    }
  });

  it('sorts by display name alone when the case differs and the providers differ', () => {
    // 'a' sorts before 'A' by name, but the labels 'A · OpenAI' and 'a · OpenRouter' sort
    // the other way (the provider decides the tie), so a label sort would fail this.
    const lowerOpenRouter: ModelConfig = {
      name: 'or-lower',
      provider: 'openrouter',
      display_name: 'a',
    };
    const upperOpenAi: ModelConfig = {
      name: 'oai-upper',
      provider: 'openai',
      display_name: 'A',
    };
    const h = harness({ models: [LOCAL, upperOpenAi, lowerOpenRouter] });
    h.pollers.start();
    try {
      finishRequest('or-lower', 'ok');
      vi.advanceTimersByTime(1_000);
      finishRequest('oai-upper', 'ok');
      const listed = h.pollers.models().models;
      expect(listed.map((m) => m.name)).toEqual(['local-x', 'or-lower', 'oai-upper']);
      expect(listed.slice(1).map((m) => m.displayName)).toEqual(['a · OpenRouter', 'A · OpenAI']);
    } finally {
      h.pollers.dispose();
    }
  });

  it('idle with no confirmed local engine: shows the live cloud model', () => {
    const h = harness({ confirmed: [] });
    h.pollers.start();
    try {
      finishRequest('or-model', 'ok');
      expect(h.pollers.models().shown?.name).toBe('or-model');
    } finally {
      h.pollers.dispose();
    }
  });

  it('idle with two live cloud models: shows the one with the later ok request', () => {
    const h = harness({ confirmed: [], models: [LOCAL, CLOUD, CLOUD_2] });
    h.pollers.start();
    try {
      finishRequest('or-model', 'ok');
      vi.advanceTimersByTime(1_000);
      finishRequest('or-model-2', 'ok');
      expect(h.pollers.models().shown?.name).toBe('or-model-2');
      vi.advanceTimersByTime(1_000);
      finishRequest('or-model', 'ok');
      expect(h.pollers.models().shown?.name).toBe('or-model');
    } finally {
      h.pollers.dispose();
    }
  });
});

describe('the cloud view', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('posts a cloud document with GPU, CPU, UPS and only that model’s request rows, with no network call', async () => {
    const gpu = { index: 0, name: 'Test GPU', utilizationPercent: 12 } as GpuInfo;
    const h = harness({ gpus: [gpu], picked: 'or-model' });
    h.pollers.start();
    try {
      finishRequest('or-model', 'ok');
      finishRequest('local-x', 'ok');
      // The machine readers poll on timers (1 s for GPU and CPU, 5 s for UPS): run one full
      // slow tick so each of them has posted at least once before the document is checked.
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => {
        const last = h.posts.at(-1);
        expect(last?.cloud).toBeTruthy();
        expect(last?.hardware_static?.gpu_name).toBe('Test GPU');
        expect(last?.hardware?.cpu_temp).toBe(61);
        expect(last?.ups).toEqual({ 'ups.status': 'OL' });
        expect(last?.requests?.length).toBeGreaterThan(0);
      });
      const last = h.posts.at(-1);
      expect(
        last?.requests?.every((row) => (row as { model?: unknown }).model === 'or-model'),
      ).toBe(true);
      // One ok request finished on this model today, and the log had none before it.
      expect(last?.cloud?.requestsToday).toBe(1);
      const urls = h.fetchImpl.mock.calls.map((call) => String(call[0]));
      expect(urls).toEqual([]);
    } finally {
      h.pollers.dispose();
    }
  });

  it('a cloud row shows its tok/s over the client span, and a local row with no timings shows none', async () => {
    const h = harness({ picked: 'or-model' });
    h.pollers.start();
    const local = harness({ picked: 'local-x' });
    local.pollers.start();
    try {
      finishTimedRequest('or-model', 336);
      // The local model has a real client span too, so only the model's kind keeps it out of the decode figures.
      finishTimedRequest('local-x', 336);
      await vi.waitFor(() => expect(h.posts.at(-1)?.requests?.length).toBe(1));
      // 336 tokens over the 2 s after the first token: 168 tok/s, the rate cloudState reports.
      const cloudRow = h.posts.at(-1)?.requests?.[0] as { decode_tok_s?: number } | undefined;
      expect(cloudRow?.decode_tok_s).toBeCloseTo(168, 3);
      // The local view lists only its own model's rows (F14), so the local row is the only one.
      await vi.waitFor(() => expect(local.posts.at(-1)?.requests?.length).toBe(1));
      const localRow = (local.posts.at(-1)?.requests ?? []).find(
        (row) => (row as { model?: unknown }).model === 'local-x',
      ) as Record<string, unknown> | undefined;
      expect(localRow).toBeDefined();
      // The local row has a client span but is not a cloud model, so it gets no client decode figure.
      expect(localRow).not.toHaveProperty('decode_tok_s');
      expect(localRow).not.toHaveProperty('decode_ms');
      expect(localRow).not.toHaveProperty('decode_source');
    } finally {
      h.pollers.dispose();
      local.pollers.dispose();
    }
  });

  it('counts the day base from the uncached stats, so rows the cache has not seen are not lost', async () => {
    // The log already holds five ok requests on the model; the 3-second reply cache does not.
    const h = harness({
      picked: 'or-model',
      freshByModel: { 'or-model': { requests: 5, cost_usd: 0.5 } },
    });
    h.pollers.start();
    try {
      finishRequest('or-model', 'ok');
      await vi.waitFor(() => expect(h.posts.some((doc) => doc.cloud)).toBe(true));
      // Five from the log plus this one: the request being announced is counted once, by the
      // running sum, and is not in the log base yet.
      expect(h.posts.at(-1)?.cloud?.requestsToday).toBe(6);
    } finally {
      h.pollers.dispose();
    }
  });

  it('posts a fresh cloud document when a request finishes while it is shown', async () => {
    const h = harness({ picked: 'or-model' });
    h.pollers.start();
    try {
      finishRequest('or-model', 'ok');
      await vi.waitFor(() => expect(h.posts.some((doc) => doc.cloud)).toBe(true));
      const before = h.posts.length;
      finishRequest('or-model', 'ok');
      expect(h.posts.length).toBeGreaterThan(before);
      expect(h.posts.at(-1)?.cloud).toBeTruthy();
    } finally {
      h.pollers.dispose();
    }
  });

  it('clear() on the cloud view starts its figures again', async () => {
    const h = harness({ picked: 'or-model' });
    h.pollers.start();
    try {
      finishRequest('or-model', 'ok');
      await vi.waitFor(() => expect(h.posts.at(-1)?.cloud?.requestsToday).toBe(1));
      h.pollers.clear();
      expect(h.posts.at(-1)?.cloud?.requestsToday).toBe(0);
      // The Clear also sets this model's marker in the request ring (F4): its rows and totals
      // start again, and the page is told the totals were reset.
      expect(h.posts.at(-1)?.monitor_totals_reset).toBe(true);
      expect(h.posts.at(-1)?.totals).toMatchObject({ requests: 0 });
    } finally {
      h.pollers.dispose();
    }
  });
});

describe('Follow active with a cloud model', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the cloud model when a chat is running on it', () => {
    const h = harness();
    h.pollers.start();
    try {
      finishRequest('or-model', 'ok');
      h.activeTurns.set('conv-1', 'or-model');
      expect(h.pollers.models().shown?.name).toBe('or-model');
    } finally {
      h.pollers.dispose();
    }
  });

  it('idle with a confirmed local engine: shows the local, not the cloud model', () => {
    const h = harness();
    h.pollers.start();
    try {
      finishRequest('or-model', 'ok');
      expect(h.pollers.models().shown?.name).toBe('local-x');
    } finally {
      h.pollers.dispose();
    }
  });

  it('keeps a cloud model shown while a local model also becomes busy (sticky)', () => {
    const busyLocal = new Set<string>();
    const h = harness({ busyLocal });
    h.pollers.start();
    try {
      finishRequest('or-model', 'ok');
      h.activeTurns.set('conv-1', 'or-model');
      expect(h.pollers.models().shown?.name).toBe('or-model');
      busyLocal.add('local-x');
      expect(h.pollers.models().shown?.name).toBe('or-model');
      // The cloud chat ends: the local model is the only busy one now.
      h.activeTurns.delete('conv-1');
      expect(h.pollers.models().shown?.name).toBe('local-x');
    } finally {
      h.pollers.dispose();
    }
  });

  it('keeps the first of two busy cloud models shown when the second becomes busy', () => {
    const h = harness({ models: [LOCAL, CLOUD, CLOUD_2] });
    h.pollers.start();
    try {
      finishRequest('or-model', 'ok');
      finishRequest('or-model-2', 'ok');
      h.activeTurns.set('conv-1', 'or-model');
      expect(h.pollers.models().shown?.name).toBe('or-model');
      h.activeTurns.set('conv-2', 'or-model-2');
      expect(h.pollers.models().shown?.name).toBe('or-model');
      h.activeTurns.delete('conv-1');
      expect(h.pollers.models().shown?.name).toBe('or-model-2');
    } finally {
      h.pollers.dispose();
    }
  });
});

/**
 * A request that is still streaming: the reporter a client holds while the reply comes in.
 * `output` is what the stream sends; the request ends only when the test completes it.
 */
function openRequest(model: string) {
  return createRequestStatsReporter({
    body: JSON.stringify({ model }),
    url: 'https://openrouter.ai/api/v1/chat/completions',
    model,
    sentAtMs: Date.now(),
    clientClock: createRequestClientClock(),
    onCallbackError: () => undefined,
  });
}

describe('Follow active while a model streams', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('moves to a streaming cloud model when the followed local model has gone silent', async () => {
    const busyLocal = new Set(['local-x']);
    const h = harness({ busyLocal });
    h.pollers.start();
    try {
      const local = openRequest('local-x');
      local.output(310);
      expect(h.pollers.models().shown?.name).toBe('local-x');
      await vi.advanceTimersByTimeAsync(11_000);
      h.activeTurns.set('conv-1', 'or-model');
      const cloud = openRequest('or-model');
      cloud.output(310);
      expect(h.pollers.models().shown?.name).toBe('or-model');
      cloud.complete('stop');
      local.complete('stop');
    } finally {
      h.pollers.dispose();
    }
  });

  it('stays on the followed model while both stream', () => {
    const busyLocal = new Set(['local-x']);
    const h = harness({ busyLocal });
    h.pollers.start();
    try {
      openRequest('local-x').output(310);
      expect(h.pollers.models().shown?.name).toBe('local-x');
      h.activeTurns.set('conv-1', 'or-model');
      openRequest('or-model').output(310);
      expect(h.pollers.models().shown?.name).toBe('local-x');
    } finally {
      h.pollers.dispose();
    }
  });

  it('keeps a followed model that worked within 10 s, and switches once it has not', async () => {
    const busyLocal = new Set(['local-x']);
    const h = harness({ busyLocal });
    h.pollers.start();
    try {
      const local = openRequest('local-x');
      local.output(310);
      expect(h.pollers.models().shown?.name).toBe('local-x');
      h.activeTurns.set('conv-1', 'or-model');
      const cloud = openRequest('or-model');
      cloud.output(310);
      await vi.advanceTimersByTimeAsync(5_000);
      cloud.output(310);
      expect(h.pollers.models().shown?.name).toBe('local-x');
      await vi.advanceTimersByTimeAsync(6_000);
      cloud.output(310);
      expect(h.pollers.models().shown?.name).toBe('or-model');
    } finally {
      h.pollers.dispose();
    }
  });

  it('a manual pick of the local model wins over a streaming cloud model', () => {
    const busyLocal = new Set(['local-x']);
    const h = harness({ busyLocal, picked: 'local-x' });
    h.pollers.start();
    try {
      h.activeTurns.set('conv-1', 'or-model');
      openRequest('or-model').output(310);
      expect(h.pollers.models().shown?.name).toBe('local-x');
    } finally {
      h.pollers.dispose();
    }
  });

  it('a followed local model that only its document calls generating is not replaced', async () => {
    const busyLocal = new Set(['local-x']);
    const h = harness({ busyLocal, localSlotsBusy: true });
    h.pollers.start();
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.posts.at(-1)?.live?.state).toBe('generating');
      expect(h.pollers.models().shown?.name).toBe('local-x');
      h.activeTurns.set('conv-1', 'or-model');
      openRequest('or-model').output(310);
      expect(h.pollers.models().shown?.name).toBe('local-x');
    } finally {
      h.pollers.dispose();
    }
  });
});

describe('the cloud live speed', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows generating with a changing estimated speed while it streams, then no live state', async () => {
    const h = harness({ picked: 'or-model', confirmed: [] });
    h.activeTurns.set('conv-1', 'or-model');
    h.pollers.start();
    try {
      const request = openRequest('or-model');
      request.output(310);
      await vi.advanceTimersByTimeAsync(1_000);
      const first = h.posts.at(-1)?.live;
      expect(first?.state).toBe('generating');
      expect(first?.estimated).toBe(true);
      expect(typeof first?.tok_s).toBe('number');
      request.output(930);
      await vi.advanceTimersByTimeAsync(1_000);
      const second = h.posts.at(-1)?.live;
      expect(second?.tok_s).not.toBe(first?.tok_s);
      const graph = (): unknown[] => {
        const series: unknown = h.posts.at(-1)?.history?.tok_s;
        return Array.isArray(series) ? series : [];
      };
      expect(graph().length).toBeGreaterThan(1);
      h.pollers.clear();
      expect(graph()).toHaveLength(0);
      request.complete('stop');
      h.activeTurns.delete('conv-1');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.posts.at(-1)?.cloud).toBeTruthy();
      expect(h.posts.at(-1)?.live).toBeUndefined();
    } finally {
      h.pollers.dispose();
    }
  });
});

describe('a local Ollama model in the Monitor (F8)', () => {
  // No engine reader and no cloud route: the machine cards and Forge's own request rows.
  const OLLAMA: ModelConfig = ModelConfigSchema.parse({
    name: 'qwen-local',
    provider: 'ollama',
    endpoint: 'http://127.0.0.1:11434/v1',
  });
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is shown with its machine cards, its notice and its own request rows', async () => {
    const gpu = { index: 0, name: 'Test GPU', utilizationPercent: 12 } as GpuInfo;
    const h = harness({ gpus: [gpu], models: [OLLAMA], confirmed: [] });
    h.activeTurns.set('chat-1', 'qwen-local');
    h.pollers.start();
    try {
      expect(h.pollers.models().shown?.name).toBe('qwen-local');
      expect(h.pollers.models().models).toContainEqual({
        name: 'qwen-local',
        displayName: 'qwen-local',
        port: 11434,
        ready: true,
      });
      finishRequest('qwen-local', 'ok');
      finishRequest('or-model', 'ok');
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => {
        const last = h.posts.at(-1);
        expect(last?.hardware_static?.gpu_name).toBe('Test GPU');
        expect(last?.requests?.length).toBeGreaterThan(0);
      });
      // Every reading carries the notice, so a machine tick never clears it.
      const readings = h.posts.filter((post) => !('error' in post));
      expect(readings.length).toBeGreaterThan(0);
      expect(readings.every((post) => post.notice?.includes('qwen-local'))).toBe(true);
      const last = h.posts.at(-1);
      expect(last?.cloud).toBeUndefined();
      expect(
        last?.requests?.every((row) => (row as { model?: unknown }).model === 'qwen-local'),
      ).toBe(true);
      // Its machine readers only: no engine answer is asked for.
      expect(h.fetchImpl.mock.calls).toEqual([]);
    } finally {
      h.pollers.dispose();
    }
  });

  it('is not shown once its last request is 15 minutes old and no turn runs on it', () => {
    const h = harness({ models: [OLLAMA], confirmed: [] });
    h.pollers.start();
    try {
      finishRequest('qwen-local', 'ok');
      expect(h.pollers.models().shown?.name).toBe('qwen-local');
      vi.advanceTimersByTime(CLOUD_IDLE_MS - 1);
      expect(h.pollers.models().shown?.name).toBe('qwen-local');
      vi.advanceTimersByTime(1);
      expect(h.pollers.models().shown).toBeNull();
      expect(h.pollers.models().models).toEqual([]);
    } finally {
      h.pollers.dispose();
    }
  });
});
