import { readFileSync } from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseLlamaPrometheus,
  parseLlamaSlots,
  readLlamaStats,
} from '../../src/monitor/llamaServerStats';
import { readStrataMetrics } from '../../src/monitor/strataStats';
import { ForgeConfigSchema } from '../../src/config/schema';
import { ModelConfigSchema } from '../../src/config/modelSchema';
import { NOTHING_LOADED, noStatsReaderMessage } from '../../src/monitor/monitorTypes';
import type { UpsStats } from '../../src/monitor/monitorTypes';
import { createMonitorReaders } from '../../src/monitor/monitorReaders';
import type { ForgeConfig, ModelConfig } from '../../src/config/types';
import { getLogger } from '../../src/util/logger';

// The CPU sampler is stateful; the test counts how many times each tick samples it.
const cpuSampler = vi.hoisted(() => ({ sample: vi.fn((): number | null => null) }));
vi.mock('../../src/system/systemProbes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/system/systemProbes')>()),
  createCpuLoadSampler: () => cpuSampler,
}));

// The UPS read is stubbed: no socket, and the test says what the UPS answered.
const nutStats = vi.hoisted(() =>
  vi.fn<(spec: string, signal?: AbortSignal) => Promise<UpsStats>>(async () => ({
    values: { 'ups.status': 'OL' },
  })),
);
vi.mock('../../src/monitor/nutClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/monitor/nutClient')>()),
  readNutStats: nutStats,
}));

/** The vendored Strata page, as it sits in the repository (not the built copy). */
const VENDOR = 'webview-ui/vendor/strata-monitor';

describe('Monitor readers', () => {
  it('reads both llama.cpp slot JSON shapes and only unlabelled named gauges', () => {
    expect(
      parseLlamaSlots([
        { id: 0, n_ctx: 8192, is_processing: true, n_prompt_tokens: 128 },
        { id: 1, n_ctx: 8192, is_processing: false },
      ]),
    ).toEqual({
      active: 1,
      total: 2,
      slots: [
        { id: 0, state: 'processing', used: 128, size: 8192, decoded: null },
        { id: 1, state: 'idle', used: null, size: 8192, decoded: null },
      ],
    });
    expect(parseLlamaSlots([{ state: 1, n_past: 17, n_ctx: 2048 }])?.slots[0]).toEqual({
      id: 0,
      state: 'processing',
      used: 17,
      size: 2048,
      decoded: null,
    });
    expect(
      parseLlamaPrometheus(
        '# HELP llamacpp:prompt_tokens_seconds rate\n# TYPE x gauge\nllamacpp:prompt_tokens_seconds 4.5\nllamacpp:predicted_tokens_seconds 7\nllamacpp:requests_processing{slot="0"} 1\nunknown 99',
      ),
    ).toEqual({
      'llamacpp:prompt_tokens_seconds': 4.5,
      'llamacpp:predicted_tokens_seconds': 7,
    });
  });

  it('reads each slot id and its decoded count from next_token or the top level', () => {
    const parsed = parseLlamaSlots([
      { id: 3, is_processing: true, n_ctx: 4096, next_token: [{ n_decoded: 120 }] },
      { id: 4, is_processing: true, n_ctx: 4096, n_decoded: 7 },
      { is_processing: false, n_ctx: 4096, next_token: [{ has_next_token: false }] },
    ]);
    expect(parsed?.slots.map((slot) => [slot.id, slot.state, slot.decoded])).toEqual([
      [3, 'processing', 120],
      [4, 'processing', 7],
      [2, 'idle', null],
    ]);
    // next_token wins over a top-level count when both are sent.
    expect(
      parseLlamaSlots([{ id: 0, n_decoded: 9, next_token: [{ n_decoded: 120 }] }])?.slots[0]
        ?.decoded,
    ).toBe(120);
  });

  it('passes the whole Strata /metrics document through, asking for every kept request', async () => {
    const document = {
      engine: { model: 'm', max_context: 8192 },
      live: { state: 'idle', tok_s: null },
      requests: [
        { time: 1, finish: 'stop', lane: 'Forge Monitor' },
        { time: 2, finish: 'stop', lane: null },
      ],
      requests_kept: 2,
      // A fix4 server names the chat behind each request (`lane`) and lists them
      // newest first (`lanes`); the page reads both, so nothing may drop them here.
      lanes: [
        { lane: 'Forge Monitor', requests: 1, drafts_offered: 40, state: 'idle', tok_s: null },
      ],
      hardware: { gpu_util: 12 },
      history: { tok_s: [1, 2] },
      ups: { 'ups.status': 'OL' },
    };
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify(document), { status: 200 }),
    ) as unknown as typeof fetch;
    await expect(
      readStrataMetrics(
        'http://127.0.0.1:8091/v1',
        'secret',
        new AbortController().signal,
        fetchImpl,
      ),
    ).resolves.toEqual(document);
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:8091/metrics?requests=all', {
      signal: expect.any(AbortSignal),
      headers: { Accept: 'application/json', Authorization: 'Bearer secret' },
    });
  });

  it('keeps a Strata document whose forge block is still null', async () => {
    // Strata sends `"forge": null` until its first Forge stats poll lands (right after a
    // restart) and again once that reply is 60 s old; the rest must still reach the page.
    const document = { engine: { model: 'm' }, live: { state: 'idle' }, forge: null, ups: null };
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify(document), { status: 200 }),
    ) as unknown as typeof fetch;
    const result = await readStrataMetrics(
      'http://127.0.0.1:8091/v1',
      undefined,
      new AbortController().signal,
      fetchImpl,
    );
    expect(result).toEqual({ engine: { model: 'm' }, live: { state: 'idle' }, ups: null });
    expect('forge' in result).toBe(false);
  });

  it('returns the exact HTTP failure text for Strata', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('', { status: 401 }),
    ) as unknown as typeof fetch;
    const result = await readStrataMetrics(
      'http://127.0.0.1:8080/v1',
      undefined,
      new AbortController().signal,
      fetchImpl,
    );
    expect(result.error).toBe('/metrics answered HTTP 401');
  });

  it('uses the exact speed and missing-stats card text', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('', { status: 404 }),
    ) as unknown as typeof fetch;
    const result = await readLlamaStats(
      'http://127.0.0.1:8080',
      new AbortController().signal,
      fetchImpl,
    );
    expect(result.error).toBe("Speed needs llama-server's --metrics flag.");
    expect(noStatsReaderMessage('Strata demo')).toBe(
      'No stats reader set for "Strata demo": add stats: llama or stats: strata to its engine in ~/.forge/policy.yaml.',
    );
  });

  it('credits Strata in the exact footer line the panel shows', () => {
    const html = readFileSync('webview-ui/monitor.html', 'utf8');
    expect(html).toContain(
      '<p class="monitor-credit">Monitor page from Strata (github.com/Niko1221/Strata), MIT License.</p>',
    );
  });

  it('carries the Forge header row: the chip mark and the word, nothing clickable', () => {
    const html = readFileSync('webview-ui/monitor.html', 'utf8');
    expect(html).toContain('<header class="st-header">');
    expect(html).toContain('<span class="st-header__brand">Forge</span>');
    // The chip is inlined so the CSP needs no image source, and one constant colours it.
    expect(html).toContain('--forge-chip: #949494');
    expect(html).toContain('class="forge-header__mark"');
    expect(html).toContain('fill="currentColor"');
    // No tabs, no links: the header is a wordmark, not a navigation strip.
    expect(html).not.toContain('st-tabs');
    expect(html).not.toContain('role="tablist"');
    expect(html.slice(0, html.indexOf('<div class="monitor">'))).not.toContain('<a ');
  });

  it('ships Strata MIT and OFL next to the vendored page', () => {
    expect(readFileSync(`${VENDOR}/LICENSE`, 'utf8').startsWith('MIT License')).toBe(true);
    const fonts = readFileSync(`${VENDOR}/fonts/OFL.txt`, 'utf8');
    expect(fonts).toContain('SIL Open Font License, Version 1.1');
  });

  it('rejects a non-loopback UPS with the documented wording', () => {
    const result = ForgeConfigSchema.safeParse({
      models: [],
      active_model: null,
      llama_server: {},
      monitor: { ups: 'ups@192.168.1.5' },
    });
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues[0].message).toBe(
        'monitor.ups must point at this machine (127.0.0.1, ::1 or localhost); Forge does not reach other hosts for UPS readings.',
      );
  });

  it('refuses stats on a model entry with the documented wording', () => {
    const result = ModelConfigSchema.safeParse({ name: 'demo', stats: 'strata' });
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues.find((issue) => issue.path[0] === 'stats')?.message).toBe(
        'stats belongs on the engine in ~/.forge/policy.yaml, not on a model entry',
      );
  });
});

describe('Monitor readers: host CPU percent', () => {
  it('samples the CPU once per hardware tick and carries the stored reading into every document', async () => {
    cpuSampler.sample.mockReset();
    cpuSampler.sample.mockReturnValueOnce(null).mockReturnValueOnce(37);
    // A fake llama.cpp: an idle slot list and no metrics, so the engine answers and its
    // document carries the hardware block. Every request goes through the fake, not the network.
    const fetchImpl = vi.fn<typeof fetch>(
      async (input) =>
        new Response(String(input).endsWith('/slots') ? '[]' : '{}', { status: 200 }),
    );
    const model = ModelConfigSchema.parse({
      name: 'demo',
      provider: 'llama.cpp',
      gguf_path: '/models/demo.gguf',
      num_ctx: 8192,
    });
    const cloud = ModelConfigSchema.parse({ name: 'or-model', provider: 'openrouter' });
    const readers = createMonitorReaders({
      getConfig: () =>
        ForgeConfigSchema.parse({
          models: [model],
          active_model: 'demo',
          llama_server: { binary: 'llama-server' },
        }),
      pool: { modelBaseUrl: () => 'http://127.0.0.1:8080' } as never,
      getStats: () => ({}) as never,
      getSecret: async () => undefined,
      probeGpus: async () => [],
      fetchImpl,
      shown: () => model,
      cloudBlock: () => ({}) as never,
      liveOutput: () => undefined,
    });
    const signal = new AbortController().signal;

    await readers.hardwareReading(signal);
    expect(cpuSampler.sample).toHaveBeenCalledTimes(1);
    const second = await readers.hardwareReading(signal);
    expect(cpuSampler.sample).toHaveBeenCalledTimes(2);
    expect(second?.hardware?.cpu).toBe(37);

    // The llama.cpp reading (which samples history) and the cloud document both carry 37,
    // and neither of them samples the CPU again.
    const llama = await readers.engineReading(signal);
    expect(llama?.hardware?.cpu).toBe(37);
    // The llama.cpp read goes through the injected fetch, not the network.
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:8080/slots', expect.anything());
    const cpuHistory: unknown = llama?.history?.cpu;
    expect(Array.isArray(cpuHistory) && cpuHistory.at(-1)).toBe(37);
    expect(readers.assemble(cloud).hardware?.cpu).toBe(37);
    expect(cpuSampler.sample).toHaveBeenCalledTimes(2);
  });
});

describe('Monitor readers: GPU probe failures in the log', () => {
  it('logs each distinct GPU probe failure once, not on every tick', async () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    try {
      let message = 'nvidia-smi is not on PATH';
      const model = ModelConfigSchema.parse({
        name: 'demo',
        provider: 'llama.cpp',
        gguf_path: '/models/demo.gguf',
        num_ctx: 8192,
      });
      const readers = createMonitorReaders({
        getConfig: () =>
          ForgeConfigSchema.parse({
            models: [model],
            active_model: 'demo',
            llama_server: { binary: 'llama-server' },
          }),
        pool: {} as never,
        getStats: () => ({}) as never,
        getSecret: async () => undefined,
        probeGpus: async () => {
          throw new Error(message);
        },
        fetchImpl: fetch,
        shown: () => model,
        cloudBlock: () => ({}) as never,
        liveOutput: () => undefined,
      });
      const signal = new AbortController().signal;

      await readers.hardwareReading(signal);
      await readers.hardwareReading(signal);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain('nvidia-smi is not on PATH');

      // A different failure is a new message, so it logs again.
      message = 'NVIDIA driver is not responding';
      await readers.hardwareReading(signal);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[1]?.[0]).toContain('NVIDIA driver is not responding');
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('Monitor readers: CPU sensors on a busy machine', () => {
  const CPU_URL = 'http://127.0.0.1:8085/data.json';
  const GOOD = [
    { SensorId: '/intelcpu/0/temperature/10', Text: 'CPU Package', Value: '73,0 °C' },
    { SensorId: '/intelcpu/0/power/0', Text: 'CPU Package', Value: '150,0 W' },
    { SensorId: '/intelcpu/0/clock/1', Text: 'CPU Core #1', Value: '5000,0 MHz' },
  ];
  const READING = { cpu_temp: 73, cpu_power: 150, cpu_clock: 5000 };
  const slow = (): never => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  };
  const refused = (): never => {
    throw new TypeError('fetch failed');
  };
  const good = (): Response => new Response(JSON.stringify(GOOD), { status: 200 });

  /** `engineDocument` is merged over the Strata document the engine answers with; `ups`
   *  is the `monitor.ups` config key. */
  function setup(
    entry: Partial<ModelConfig>,
    strataHardware: Record<string, unknown> = {},
    engineDocument: Record<string, unknown> = {},
    ups?: string,
  ) {
    const sensors = vi.fn<() => Response>(good);
    const fetchImpl = vi.fn<typeof fetch>(async (input) =>
      String(input) === CPU_URL
        ? sensors()
        : new Response(JSON.stringify({ hardware: strataHardware, ...engineDocument }), {
            status: 200,
          }),
    );
    const model = { ...ModelConfigSchema.parse({ name: 'demo', num_ctx: 8192 }), ...entry };
    const config = ForgeConfigSchema.parse({
      models: [{ name: 'demo', ...strata('http://127.0.0.1:8091/v1'), stats: undefined }],
      active_model: 'demo',
      monitor: { cpu: CPU_URL, ...(ups ? { ups } : {}) },
    });
    const readers = createMonitorReaders({
      getConfig: () => config,
      pool: { modelBaseUrl: () => 'http://127.0.0.1:8080' } as never,
      getStats: () => ({}) as never,
      getSecret: async () => undefined,
      probeGpus: async () => [],
      fetchImpl,
      shown: () => model,
      cloudBlock: () => ({}) as never,
      liveOutput: () => undefined,
    });
    return { readers, sensors, fetchImpl, signal: new AbortController().signal };
  }
  // `stats` comes from the engine's policy entry, so the schema refuses it on a model.
  const strata = (endpoint: string) => ({
    provider: 'openai-compatible' as const,
    stats: 'strata' as const,
    endpoint,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    nutStats.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the last reading through slow answers, and blanks it after a minute of them', async () => {
    const { readers, sensors, signal } = setup({});
    expect((await readers.cpuReading(signal))?.hardware).toMatchObject(READING);

    sensors.mockImplementation(slow);
    vi.advanceTimersByTime(11_000);
    expect((await readers.cpuReading(signal))?.hardware).toMatchObject(READING);
    // No back-off after a slow answer: the very next tick asks again.
    vi.advanceTimersByTime(1_000);
    await readers.cpuReading(signal);
    expect(sensors).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(60_000);
    expect((await readers.cpuReading(signal))?.hardware).not.toHaveProperty('cpu_temp');
  });

  it('blanks the reading and backs off for 30 s when the sensor server is gone', async () => {
    const { readers, sensors, signal } = setup({});
    await readers.cpuReading(signal);
    sensors.mockImplementation(refused);
    expect((await readers.cpuReading(signal))?.hardware).not.toHaveProperty('cpu_temp');
    vi.advanceTimersByTime(29_000);
    await readers.cpuReading(signal);
    expect(sensors).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1_000);
    await readers.cpuReading(signal);
    expect(sensors).toHaveBeenCalledTimes(3);
  });

  it('fills what a local Strata server left blank, and adds the clock', async () => {
    const { readers, signal } = setup(strata('http://127.0.0.1:8091/v1'), {
      cpu: 100,
      cpu_temp: null,
      cpu_power: null,
      all_gpu_power: 200,
    });
    expect(await readers.cpuReading(signal)).toBeUndefined();
    expect((await readers.engineReading(signal))?.hardware).toEqual({
      cpu: 100,
      all_gpu_power: 200,
      measured_power: 350,
      ...READING,
    });
  });

  it('shows no reading older than a minute', async () => {
    const { readers, signal } = setup(strata('http://127.0.0.1:8091/v1'), { cpu: 5 });
    await readers.cpuReading(signal);
    vi.advanceTimersByTime(60_000);
    expect((await readers.engineReading(signal))?.hardware).toEqual({ cpu: 5 });
  });

  it("keeps a Strata server's own values when it has them", async () => {
    const own = { cpu_temp: 60, cpu_power: 80, all_gpu_power: 200, measured_power: 280 };
    const { readers, signal } = setup(strata('http://127.0.0.1:8091/v1'), own);
    await readers.cpuReading(signal);
    expect((await readers.engineReading(signal))?.hardware).toEqual({ ...own, cpu_clock: 5000 });
  });

  it("never puts this machine's sensors on a Strata server that runs elsewhere", async () => {
    const { readers, sensors, signal } = setup(strata('http://192.168.1.20:8091/v1'), { cpu: 5 });
    expect(await readers.cpuReading(signal)).toBeUndefined();
    expect(sensors).not.toHaveBeenCalled();
    expect((await readers.engineReading(signal))?.hardware).toEqual({ cpu: 5 });
  });

  it('never hands a local Strata engine a llama document from the UPS poll', async () => {
    const { readers, signal } = setup(strata('http://127.0.0.1:8091/v1'), {}, {}, 'ups@127.0.0.1');
    expect(await readers.upsReading(signal)).toBeUndefined();
    // The reading is stored for the engine's document, not posted on its own.
    expect(nutStats).toHaveBeenCalledTimes(1);
  });

  it('fills the UPS into a local Strata document that sends none, from the stored reading', async () => {
    const { readers, signal } = setup(
      strata('http://127.0.0.1:8091/v1'),
      {},
      { ups: null },
      'ups@127.0.0.1',
    );
    await readers.upsReading(signal);
    expect((await readers.engineReading(signal))?.ups).toEqual({ 'ups.status': 'OL' });
  });

  it("keeps a Strata server's own UPS block, and leaves a failed UPS read out", async () => {
    const own = { 'ups.status': 'OB DISCHRG' };
    const { readers, signal } = setup(
      strata('http://127.0.0.1:8091/v1'),
      {},
      { ups: own },
      'ups@127.0.0.1',
    );
    await readers.upsReading(signal);
    expect((await readers.engineReading(signal))?.ups).toEqual(own);

    nutStats.mockResolvedValueOnce({ values: {}, error: 'no UPS answered' });
    const failed = setup(strata('http://127.0.0.1:8091/v1'), {}, { ups: null }, 'ups@127.0.0.1');
    await failed.readers.upsReading(failed.signal);
    expect((await failed.readers.engineReading(failed.signal))?.ups).toEqual({
      error: 'no UPS answered',
    });
  });

  it('fills the CPU sparklines a local Strata engine has no series for, one sample per reading', async () => {
    const { readers, signal } = setup(strata('http://127.0.0.1:8091/v1'), { all_gpu_power: 200 });
    await readers.cpuReading(signal);
    await readers.engineReading(signal);
    const document = await readers.engineReading(signal);
    // 200 W GPUs + 150 W CPU package; the CPU temperature from the sensor tree.
    expect(document?.history).toEqual({ cpu_temp: [73, 73], measured_power: [350, 350] });
  });

  it("keeps a Strata server's own CPU sparklines, and creates no history without hardware", async () => {
    const engineHistory = { cpu_temp: [60], measured_power: [280] };
    const kept = setup(strata('http://127.0.0.1:8091/v1'), {}, { history: engineHistory });
    await kept.readers.cpuReading(kept.signal);
    expect((await kept.readers.engineReading(kept.signal))?.history).toEqual(engineHistory);

    const bare = setup(strata('http://127.0.0.1:8091/v1'), {}, { hardware: undefined });
    await bare.readers.cpuReading(bare.signal);
    expect((await bare.readers.engineReading(bare.signal))?.history).toBeUndefined();
  });

  it('starts the CPU sparklines again on resetStrataSensors, and keeps the next samples', async () => {
    const { readers, signal } = setup(strata('http://127.0.0.1:8091/v1'), {});
    await readers.cpuReading(signal);
    await readers.engineReading(signal);
    expect((await readers.engineReading(signal))?.history).toEqual({
      cpu_temp: [73, 73],
      measured_power: [null, null],
    });
    readers.resetStrataSensors();
    expect((await readers.engineReading(signal))?.history).toEqual({
      cpu_temp: [73],
      measured_power: [null],
    });
  });

  it('gives an error document no sensor sample and no UPS fill', async () => {
    const { readers, fetchImpl, signal } = setup(
      strata('http://127.0.0.1:8091/v1'),
      { all_gpu_power: 200 },
      {},
      'ups@127.0.0.1',
    );
    await readers.cpuReading(signal);
    await readers.upsReading(signal);
    // The next engine answer is a 500: the document carries only the error.
    fetchImpl.mockResolvedValueOnce(new Response('nope', { status: 500 }));
    const failed = await readers.engineReading(signal);
    expect(failed?.error).toBeDefined();
    expect(failed).not.toHaveProperty('ups');
    expect(failed).not.toHaveProperty('history');
    // The failed read left no sample behind: the next good reading has the first one only.
    const good = await readers.engineReading(signal);
    expect(good?.history).toEqual({ cpu_temp: [73], measured_power: [350] });
  });

  it("fills only the history key the engine lacks, from Forge's own series", async () => {
    const onlyTemp = setup(
      strata('http://127.0.0.1:8091/v1'),
      { all_gpu_power: 200 },
      {
        history: { cpu_temp: [60] },
      },
    );
    await onlyTemp.readers.cpuReading(onlyTemp.signal);
    expect((await onlyTemp.readers.engineReading(onlyTemp.signal))?.history).toEqual({
      cpu_temp: [60],
      measured_power: [350],
    });

    const onlyPower = setup(
      strata('http://127.0.0.1:8091/v1'),
      { all_gpu_power: 200 },
      {
        history: { measured_power: [280] },
      },
    );
    await onlyPower.readers.cpuReading(onlyPower.signal);
    expect((await onlyPower.readers.engineReading(onlyPower.signal))?.history).toEqual({
      cpu_temp: [73],
      measured_power: [280],
    });
  });
});

describe('Monitor readers: host data for lane B (F7, F8, F13, F19)', () => {
  const signal = new AbortController().signal;
  const GPU = [
    {
      index: 0,
      name: 'Test GPU',
      utilizationPercent: 12,
      memoryUsedMb: 1024,
      memoryTotalMb: 8192,
      temperatureC: 50,
      powerDrawW: 90,
    },
  ];

  /** Readers over one config, showing `shown()`; the llama.cpp server answers `/slots` from
   *  `slots()` and `/metrics` with one predicted-tokens bucket. */
  function readersFor(
    config: ForgeConfig,
    shown: () => ModelConfig | undefined,
    slots: () => unknown[] = () => [],
    predicted = 999,
  ) {
    const fetchImpl = vi.fn<typeof fetch>(async (input) =>
      String(input).endsWith('/slots')
        ? new Response(JSON.stringify(slots()), { status: 200 })
        : new Response(`llamacpp:predicted_tokens_seconds ${predicted}\n`, { status: 200 }),
    );
    const readers = createMonitorReaders({
      getConfig: () => config,
      pool: { modelBaseUrl: () => 'http://127.0.0.1:8080' } as never,
      getStats: () => ({}) as never,
      getSecret: async () => undefined,
      probeGpus: async () => GPU as never,
      fetchImpl,
      shown,
      cloudBlock: () => ({}) as never,
      liveOutput: () => undefined,
    });
    return { readers, fetchImpl };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows a local Ollama model its machine cards and request data, with a notice and no engine', async () => {
    const config = ForgeConfigSchema.parse({
      models: [{ name: 'qwen-local', provider: 'ollama', endpoint: 'http://127.0.0.1:11434/v1' }],
      active_model: 'qwen-local',
    });
    const model = config.models[0];
    const { readers } = readersFor(config, () => model);
    const engine = await readers.engineReading(signal);
    expect(engine?.notice).toBe(
      'No live engine stats for qwen-local — machine and Forge request data only',
    );
    expect(engine?.error).toBeUndefined();
    const hardware = await readers.hardwareReading(signal);
    expect(hardware?.hardware).toHaveProperty('gpus');
    // The notice rides on every reading, so a machine tick does not clear it.
    expect(hardware?.notice).toBe(
      'No live engine stats for qwen-local — machine and Forge request data only',
    );
  });

  it('shows no cards for a CLI agent model, which has no machine to read', async () => {
    const config = ForgeConfigSchema.parse({
      models: [{ name: 'claude-cli', provider: 'cli', cli: 'claude' }],
      active_model: 'claude-cli',
    });
    const model = config.models[0];
    const { readers } = readersFor(config, () => model);
    expect(await readers.hardwareReading(signal)).toBeUndefined();
    expect(await readers.engineReading(signal)).toBeUndefined();
  });

  it('posts the empty state as blank, and a stats-less external engine as a blank error', async () => {
    const config = ForgeConfigSchema.parse({
      models: [
        {
          name: 'ext',
          provider: 'openai-compatible',
          endpoint: 'http://127.0.0.1:9000/v1',
          unload_path: '/unload',
        },
      ],
      active_model: 'ext',
    });
    const none = readersFor(config, () => undefined);
    expect(await none.readers.engineReading(signal)).toEqual(NOTHING_LOADED);
    expect(NOTHING_LOADED.blank).toBe(true);
    const external = readersFor(config, () => config.models[0]);
    const failed = await external.readers.engineReading(signal);
    expect(failed).toEqual({ error: noStatsReaderMessage('ext'), blank: true });
  });

  describe('llama.cpp decode speed and its history', () => {
    const LLAMA = ForgeConfigSchema.parse({
      models: [
        { name: 'gemma', gguf_path: 'gemma.gguf' },
        { name: 'nemo', gguf_path: 'nemo.gguf' },
      ],
      llama_server: { binary: 'llama-server' },
      active_model: 'gemma',
    });
    const gemma = LLAMA.models[0];
    const nemo = LLAMA.models[1];
    /** One slot that is generating, with its `n_decoded` count. */
    const decoding = (decoded: number) => [
      { id: 0, is_processing: true, next_token: [{ n_decoded: decoded }] },
    ];

    it('takes the live speed from the slots counts, and not from the Prometheus bucket', async () => {
      let decoded = 100;
      const { readers } = readersFor(
        LLAMA,
        () => gemma,
        () => decoding(decoded),
      );
      // The first read has nothing to compare with: no speed yet.
      expect((await readers.engineReading(signal))?.history?.tok_s).toEqual([null]);
      decoded = 140;
      vi.advanceTimersByTime(2000);
      // 40 tokens over two seconds: 20 tok/s. The bucket (999) never enters the graph.
      expect((await readers.engineReading(signal))?.history?.tok_s).toEqual([null, 20]);
    });

    it('starts the graphs and the speed again when the shown model changes', async () => {
      let shown = gemma;
      let decoded = 100;
      const { readers } = readersFor(
        LLAMA,
        () => shown,
        () => decoding(decoded),
      );
      await readers.engineReading(signal);
      decoded = 140;
      vi.advanceTimersByTime(2000);
      expect((await readers.engineReading(signal))?.history?.tok_s).toEqual([null, 20]);
      // Another model: its own first sample, and no speed carried over from gemma.
      shown = nemo;
      decoded = 10;
      vi.advanceTimersByTime(1000);
      expect((await readers.engineReading(signal))?.history?.tok_s).toEqual([null]);
    });
  });
});
