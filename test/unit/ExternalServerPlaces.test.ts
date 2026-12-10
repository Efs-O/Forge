/**
 * How many chats a managed server runs at once, as the server reports it.
 *
 * Forge reads `GET /metrics` (Strata: `engine.batch_slots`; `engine` present without a
 * positive `batch_slots` means one place) and, when that is not Strata's shape, `GET
 * /props` (llama.cpp: `total_slots`). Every read is injected through `fetch`; nothing
 * here touches a real server. An answer in neither shape, or none in time, means NO
 * limit, so a failed read never fails or delays a turn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readServerPlaces } from '../../src/backend/ExternalModelResidencyProbe';
import { ExternalModelServers } from '../../src/backend/ExternalModelServers';
import type { ForgeConfig } from '../../src/config/types';

const probeHttpMock = vi.hoisted(() => vi.fn(async () => ({ reachable: false, ok: false })));
vi.mock('../../src/backend/HealthCheck', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/backend/HealthCheck')>();
  return { ...actual, probeHttp: probeHttpMock };
});

vi.mock('vscode', () => ({
  window: {
    showWarningMessage: () => Promise.resolve(undefined),
    createOutputChannel: () => ({ appendLine: () => {}, clear: () => {}, show: () => {} }),
  },
}));

const ENDPOINT = 'http://127.0.0.1:8091';

type Reply = Response | 'timeout';

/** A `fetch` stand-in: one reply per path, every call recorded. A missing path is a 404. */
function fakeFetch(replies: Record<string, Reply>): { fetchImpl: typeof fetch; paths: string[] } {
  const paths: string[] = [];
  const fetchImpl = (async (url: string) => {
    const path = new URL(String(url)).pathname;
    paths.push(path);
    const reply = replies[path];
    if (reply === 'timeout') {
      const error = new Error('The operation was aborted due to timeout');
      error.name = 'TimeoutError';
      throw error;
    }
    return reply ?? new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchImpl, paths };
}

const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });

describe('readServerPlaces', () => {
  it('reads a Strata multi server as its batch_slots', async () => {
    const { fetchImpl, paths } = fakeFetch({ '/metrics': json({ engine: { batch_slots: 2 } }) });
    expect(await readServerPlaces(ENDPOINT, undefined, fetchImpl)).toBe(2);
    expect(paths).toEqual(['/metrics']);
  });

  it('reads a Strata engine without batch_slots as one place', async () => {
    const { fetchImpl } = fakeFetch({ '/metrics': json({ engine: {} }) });
    expect(await readServerPlaces(ENDPOINT, undefined, fetchImpl)).toBe(1);
  });

  it('reads batch_slots of 0 as one place', async () => {
    const { fetchImpl } = fakeFetch({ '/metrics': json({ engine: { batch_slots: 0 } }) });
    expect(await readServerPlaces(ENDPOINT, undefined, fetchImpl)).toBe(1);
  });

  it('reads a llama.cpp server as its total_slots when /metrics is not Strata JSON', async () => {
    const { fetchImpl, paths } = fakeFetch({
      '/metrics': new Response('# HELP llamacpp:prompt_tokens_total\n', { status: 200 }),
      '/props': json({ total_slots: 4 }),
    });
    expect(await readServerPlaces(ENDPOINT, undefined, fetchImpl)).toBe(4);
    expect(paths).toEqual(['/metrics', '/props']);
  });

  it('sends the token as a bearer header when there is one', async () => {
    const seen: Array<string | null> = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers).get('Authorization'));
      return json({ engine: { batch_slots: 2 } });
    }) as unknown as typeof fetch;
    await readServerPlaces(ENDPOINT, 'secret-token', fetchImpl);
    expect(seen).toEqual(['Bearer secret-token']);
  });

  it('answers no limit when nothing answers in time', async () => {
    const { fetchImpl, paths } = fakeFetch({ '/metrics': 'timeout', '/props': 'timeout' });
    expect(await readServerPlaces(ENDPOINT, undefined, fetchImpl)).toBeUndefined();
    expect(paths).toEqual(['/metrics', '/props']);
  });

  it('answers no limit for replies in neither shape', async () => {
    const { fetchImpl } = fakeFetch({
      '/metrics': json({ engine: { batch_slots: -1 } }),
      '/props': json({ total_slots: 0 }),
    });
    expect(await readServerPlaces(ENDPOINT, undefined, fetchImpl)).toBeUndefined();
  });

  it('answers no limit for a body that is not JSON or has no engine object', async () => {
    const { fetchImpl } = fakeFetch({
      '/metrics': new Response('<html>', { status: 200 }),
      '/props': json({ something: 'else' }),
    });
    expect(await readServerPlaces(ENDPOINT, undefined, fetchImpl)).toBeUndefined();
  });

  it('answers no limit when the server is not running', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    });
    const fetchImpl = (async () => {
      throw refused;
    }) as unknown as typeof fetch;
    expect(await readServerPlaces(ENDPOINT, undefined, fetchImpl)).toBeUndefined();
  });
});

describe('ExternalModelServers places cache', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T10:00:00Z'));
    probeHttpMock.mockReset();
    probeHttpMock.mockResolvedValue({ reachable: false, ok: false });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * One managed Strata entry on ENDPOINT. `/metrics` reports `slots()` places and is
   * counted; `POST /unload` answers 200. The spawner is a fake that does nothing.
   */
  function servers(slots: () => number): {
    external: ExternalModelServers;
    metricsReads: () => number;
    spawnImpl: ReturnType<typeof vi.fn>;
  } {
    let reads = 0;
    const config = {
      models: [
        {
          name: 'strata',
          provider: 'openai-compatible',
          endpoint: ENDPOINT,
          unload_path: '/unload',
          start_command: ['start.exe'],
          stop_command: ['stop.exe'],
        },
      ],
      active_model: 'strata',
      llama_server: { port: 9100 },
    } as unknown as ForgeConfig;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === '/metrics') {
        reads += 1;
        return json({ engine: { batch_slots: slots() } });
      }
      if (path === '/unload' && init?.method === 'POST') {
        return new Response('{"status":"unloaded"}', { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
    const spawnImpl = vi.fn(() => ({ unref: () => undefined }));
    const external = new ExternalModelServers(
      () => config,
      async () => undefined,
      fetchImpl,
      spawnImpl,
    );
    return { external, metricsReads: () => reads, spawnImpl };
  }

  it('reuses one answer for 30 seconds, then reads again', async () => {
    const { external, metricsReads } = servers(() => 2);
    expect(await external.placesOf('strata')).toBe(2);
    expect(await external.placesOf('strata')).toBe(2);
    expect(metricsReads()).toBe(1);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(await external.placesOf('strata')).toBe(2);
    expect(metricsReads()).toBe(2);
  });

  it('drops the answer when Forge starts that server', async () => {
    let slots = 2;
    const { external, metricsReads } = servers(() => slots);
    expect(await external.placesOf('strata')).toBe(2);
    // The server is down, then comes up with another number of places.
    slots = 3;
    probeHttpMock
      .mockResolvedValueOnce({ reachable: false, ok: false })
      .mockResolvedValue({ reachable: true, ok: true });
    const started = external.ensureStarted('strata');
    await vi.advanceTimersByTimeAsync(10_000);
    await started;
    expect(await external.placesOf('strata')).toBe(3);
    expect(metricsReads()).toBe(2);
  });

  it('drops the answer when Forge stops that server', async () => {
    let slots = 2;
    const { external, metricsReads, spawnImpl } = servers(() => slots);
    expect(await external.placesOf('strata')).toBe(2);
    slots = 1;
    // Reachable before the stop (so it is stopped), unreachable after it.
    probeHttpMock
      .mockResolvedValueOnce({ reachable: true, ok: true })
      .mockResolvedValue({ reachable: false, ok: false });
    await external.unloadAndStop('strata');
    expect(spawnImpl).toHaveBeenCalledWith('stop.exe', [], expect.anything());
    expect(await external.placesOf('strata')).toBe(1);
    expect(metricsReads()).toBe(2);
  });

  /**
   * The same one managed Strata entry, except `/metrics` parks on a gate the test
   * releases, so a start or stop can land while a places read is in flight. The
   * reply is built before the park, so the in-flight read answers the number it
   * started with even after the test changes it. `secondModel` adds a managed entry
   * with no `endpoint`, which `ensureStarted` forgets without naming an origin.
   */
  function parkedServers(secondModel: boolean): {
    external: ExternalModelServers;
    metricsReads: () => number;
    setSlots: (slots: number) => void;
    release: () => void;
  } {
    let reads = 0;
    let slots = 2;
    let releaseGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const models = [
      {
        name: 'strata',
        provider: 'openai-compatible',
        endpoint: ENDPOINT,
        unload_path: '/unload',
        start_command: ['start.exe'],
        stop_command: ['stop.exe'],
      },
      ...(secondModel
        ? [{ name: 'endpointless', provider: 'openai-compatible', unload_path: '/unload' }]
        : []),
    ];
    const config = {
      models,
      active_model: 'strata',
      llama_server: { port: 9100 },
    } as unknown as ForgeConfig;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === '/metrics') {
        reads += 1;
        const answer = json({ engine: { batch_slots: slots } });
        await gate;
        return answer;
      }
      if (path === '/unload' && init?.method === 'POST') {
        return new Response('{"status":"unloaded"}', { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
    const spawnImpl = vi.fn(() => ({ unref: () => undefined }));
    const external = new ExternalModelServers(
      () => config,
      async () => undefined,
      fetchImpl,
      spawnImpl,
    );
    return {
      external,
      metricsReads: () => reads,
      setSlots: (next) => {
        slots = next;
      },
      release: () => releaseGate(),
    };
  }

  it('does not cache a read in flight across an unload and stop', async () => {
    const parked = parkedServers(false);
    const inFlight = parked.external.placesOf('strata');
    await vi.advanceTimersByTimeAsync(0); // the read has reached /metrics and parked there
    expect(parked.metricsReads()).toBe(1);
    // Reachable before the stop (so it is stopped), and the server comes back with
    // another number of places while the read is still in flight. `unloadAndStop`
    // needs no timer advance, so the 2 s read timeout cannot fire under the clock.
    probeHttpMock.mockResolvedValueOnce({ reachable: true, ok: true });
    parked.setSlots(3);
    await parked.external.unloadAndStop('strata');
    parked.release();
    expect(await inFlight).toBe(2); // the answer it started with is still returned ...
    expect(await parked.external.placesOf('strata')).toBe(3); // ... but it was not cached over
    expect(parked.metricsReads()).toBe(2);
  });

  it('does not cache a read in flight across a start of a model with no endpoint', async () => {
    const parked = parkedServers(true);
    const inFlight = parked.external.placesOf('strata');
    await vi.advanceTimersByTimeAsync(0);
    expect(parked.metricsReads()).toBe(1);
    parked.setSlots(3);
    // The forget names no origin (that model has no `endpoint`), and must still
    // invalidate the read in flight for the other server's origin.
    await parked.external.ensureStarted('endpointless');
    parked.release();
    expect(await inFlight).toBe(2);
    expect(await parked.external.placesOf('strata')).toBe(3);
    expect(parked.metricsReads()).toBe(2);
  });

  it('caches an answer of no places for 30 seconds', async () => {
    // `batch_slots: -1` is neither Strata's shape nor llama.cpp's `/props` (404
    // here), so the server reported no places at all.
    const { external, metricsReads } = servers(() => -1);
    expect(await external.placesOf('strata')).toBeUndefined();
    expect(await external.placesOf('strata')).toBeUndefined();
    expect(metricsReads()).toBe(1);
  });
});
