import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { ToolDefinition } from '../../src/llm/types';
import type { SdcppImageBackendConfig } from '../../src/config/types';
import { ImageGenerationConfigSchema } from '../../src/config/imageGenerationSchema';
import type { GpuInfo } from '../../src/system/systemProbes';
import {
  generateSdcppImage,
  SDCPP_SIZES,
  sdcppSizeFor,
  type SdServerHandle,
} from '../../src/tools/imageGeneration/sdcppImageBackend';
import { describeWithBackends } from '../../src/tools/imageGeneration/generateImageToolFormat';
import { REASON_OWN_CONVERSATION_MODEL } from '../../src/tools/media/mediaGpuFreeing';

// The transport default is the point of two tests below, so the module that
// owns the raised-timeout Agent is stood in for a spy rather than a real Agent.
const localFetch = vi.hoisted(() => vi.fn());
vi.mock('../../src/llm/localLlamaFetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/llm/localLlamaFetch')>()),
  localLlamaFetch: localFetch,
}));

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function sdcppConfig(overrides: Record<string, unknown> = {}): SdcppImageBackendConfig {
  const parsed = ImageGenerationConfigSchema.parse({
    backends: [
      {
        name: 'qwen-local',
        provider: 'sdcpp',
        binary: 'V:/Tools/sd.cpp/sd-server.exe',
        diffusion_model: 'V:/models/Qwen-Image-2.1/qwen_image_2.1-Q4_K.gguf',
        text_encoder: 'V:/models/Qwen-Image-2.1/Qwen3VL-8B-Instruct-Q4_K_M.gguf',
        vae: 'V:/models/Qwen-Image-2.1/qwen_image_2.1_vae_bf16.safetensors',
        cuda_device: 2,
        text_encoder_on_cpu: true,
        port: 8093,
        min_free_vram_mb: 7000,
        idle_timeout_ms: 600_000,
        request_timeout_ms: 300_000,
        defaults: { steps: 20, cfg_scale: 6, sampler: 'euler', width: 1024, height: 1024 },
        extra_args: [],
        confirm_on_start: true,
        confirm_each: false,
        ...overrides,
      },
    ],
  });
  const backend = parsed?.backends[0];
  if (!backend || backend.provider !== 'sdcpp') throw new Error('config did not parse as sdcpp.');
  return backend;
}

function gpu(index: number, usedMb: number | null, totalMb: number | null = 32768): GpuInfo {
  return {
    index,
    name: `RTX 5060 Ti ${index}`,
    memoryUsedMb: usedMb,
    memoryTotalMb: totalMb,
    utilizationPercent: 0,
    temperatureC: 40,
  };
}

/**
 * Fake of `SdServerBackend`: it keeps the contract the module is written
 * against (`withActivity` runs `beforeSpawn` exactly when a spawn is needed, and
 * `stopAfterAbort` implements the plan's cross-window rule) without a process, a
 * GPU or a port. `stopAfterAbort` counts its calls so the abort rule is asserted,
 * not just exercised.
 */
function fakeServer(options: { adopted?: boolean; spawnNeeded?: boolean } = {}) {
  let stopCalls = 0;
  const handle: SdServerHandle = {
    baseUrl: () => 'http://127.0.0.1:8093',
    withActivity: async (operation, startOptions) => {
      if (startOptions?.beforeSpawn && options.spawnNeeded !== false) {
        await startOptions.beforeSpawn();
      }
      return operation();
    },
    stopAfterAbort: async () => {
      stopCalls++;
      return options.adopted
        ? 'The sd-server on port 8093 belongs to another Forge window, so Forge left it running.'
        : 'Forge stopped its own sd-server, the only way to cancel a render, so the card is free again.';
    },
  };
  return { handle, stopCalls: () => stopCalls };
}

/** Rejects when the request's signal aborts, like undici does. */
async function rejectOnAbort(signal?: AbortSignal): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const abort = () => reject(new Error('The operation was aborted'));
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

const enoughVram = async () => [gpu(2, 1000)];

describe('sdcpp size mapping', () => {
  it('maps the enum names to the plan pixels and falls back to the configured defaults', () => {
    const config = sdcppConfig({
      defaults: { steps: 20, cfg_scale: 6, sampler: 'euler', width: 512, height: 768 },
    });
    expect(sdcppSizeFor('square', config)).toEqual({ width: 1328, height: 1328 });
    expect(sdcppSizeFor('portrait', config)).toEqual({ width: 928, height: 1664 });
    expect(sdcppSizeFor('landscape', config)).toEqual({ width: 1664, height: 928 });
    expect(sdcppSizeFor(undefined, config)).toEqual({ width: 512, height: 768 });
    expect(sdcppSizeFor('', config)).toEqual({ width: 512, height: 768 });
    expect(Object.keys(SDCPP_SIZES)).toEqual(['square', 'portrait', 'landscape']);
  });

  it('refuses an unknown size by naming the allowed ones', () => {
    expect(() => sdcppSizeFor('wide', sdcppConfig())).toThrow(
      /size "wide" is not one of square, portrait, landscape/,
    );
  });

  it('uses backend sizes when configured and validates the example block at load', () => {
    const custom = {
      square: { width: 1024, height: 1024 },
      portrait: { width: 864, height: 1536 },
      landscape: { width: 1536, height: 864 },
    };
    expect(sdcppSizeFor('portrait', sdcppConfig({ sizes: custom }))).toEqual(custom.portrait);

    const source = fs.readFileSync(path.join(process.cwd(), 'config/config.example.yaml'), 'utf8');
    const exampleBlock = source.match(
      /^ {4}# - name: qwen-image-local[\s\S]*?(?=\n\n# view_video)/m,
    )?.[0];
    if (!exampleBlock) throw new Error('commented sdcpp example block was not found');
    const uncommented = exampleBlock.replace(/^ {4}# ?/gm, '');
    const backends = parseYaml(uncommented) as unknown[];
    // The block is an item in the image_generation backend array, parsed here
    // as a standalone one-backend config to exercise the same Zod boundary.
    const parsed = ImageGenerationConfigSchema.parse({ backends });
    const local = parsed?.backends[0];
    if (!local || local.provider !== 'sdcpp') throw new Error('example backend did not parse');
    expect(local.text_encoder_on_cpu).toBe(false);
    expect(local.min_free_vram_mb).toBe(11200);
    expect(local.idle_timeout_ms).toBe(300000);
    expect(local.request_timeout_ms).toBe(240000);
    expect(local.extra_args).toEqual([
      '--offload-to-cpu',
      '--sigmas',
      '1.0,0.978453,0.95418,0.926626,0.89508,0.845148,0.704534,0.414568,0.0',
      '--vae-tiling',
      '--vae-relative-tile-size',
      '2',
    ]);
    for (const size of Object.values(local.sizes ?? {})) {
      expect(size.width % 16).toBe(0);
      expect(size.height % 16).toBe(0);
    }
    expect(local.max_vram_gib).toBe(10.25);
    expect(local.defaults.seed).toBe(7);

    const parsedConfig = ImageGenerationConfigSchema.parse({
      backends: [sdcppConfig({ sizes: custom })],
    });
    if (!parsedConfig) throw new Error('image config did not parse');
    const described = describeWithBackends(
      {
        type: 'function',
        function: {
          name: 'generate_image',
          description: '',
          parameters: { type: 'object', properties: {} },
        },
      } as ToolDefinition,
      parsedConfig,
    );
    const properties = described.function.parameters['properties'] as Record<
      string,
      { description?: string }
    >;
    expect(properties['backend']?.description).toContain('portrait 864x1536');
  });

  it('validates size grid, seed bounds, and fractional VRAM caps', () => {
    expect(sdcppConfig({ max_vram_gib: 10.25 }).max_vram_gib).toBe(10.25);
    expect(() => sdcppConfig({ max_vram_gib: 0.5 })).toThrow();
    expect(() =>
      sdcppConfig({
        sizes: {
          square: { width: 1025, height: 1024 },
          portrait: { width: 864, height: 1536 },
          landscape: { width: 1536, height: 864 },
        },
      }),
    ).toThrow();
    expect(() =>
      sdcppConfig({
        defaults: {
          steps: 8,
          cfg_scale: 1,
          sampler: 'euler',
          width: 16,
          height: 16,
          seed: 2_147_483_648,
        },
      }),
    ).toThrow();
  });
});

describe('generateSdcppImage request', () => {
  it('POSTs /sdapi/v1/txt2img with the config defaults and returns the base64 image', async () => {
    const seen: { url: string; body: Record<string, unknown> }[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(
        JSON.stringify({ images: [PNG.toString('base64')], info: '{"seed":1111}' }),
      );
    }) as unknown as typeof fetch;
    const server = fakeServer();

    const image = await generateSdcppImage({
      backend: sdcppConfig(),
      server: server.handle,
      prompt: 'a red fox',
      size: 'portrait',
      alternatives: ['grok-imagine'],
      seed: () => 1111,
      probe: enoughVram,
      fetchImpl,
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe('http://127.0.0.1:8093/sdapi/v1/txt2img');
    expect(seen[0]?.body).toMatchObject({
      prompt: 'a red fox',
      width: 928,
      height: 1664,
      steps: 20,
      cfg_scale: 6,
      seed: 1111,
      batch_size: 1,
    });
    expect(image.bytes).toEqual(PNG);
    expect(image.mime).toBe('image/png');
    expect(image).toMatchObject({ seed: 1111, width: 928, height: 1664 });
  });

  it('runs the VRAM gate only when a spawn is needed', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ images: [PNG.toString('base64')] })),
    ) as unknown as typeof fetch;
    const probe = vi.fn(enoughVram);
    const warm = fakeServer({ spawnNeeded: false });
    const image = await generateSdcppImage({
      backend: sdcppConfig({ min_free_vram_mb: 999_999 }),
      server: warm.handle,
      prompt: 'fox',
      alternatives: ['grok-imagine'],
      probe,
      fetchImpl,
    });
    expect(image.mime).toBe('image/png');
    expect(probe).not.toHaveBeenCalled();
  });

  it('names the alternative backend for HTTP 500, an OOM body, and an empty images[0]', async () => {
    const base = {
      backend: sdcppConfig(),
      server: fakeServer().handle,
      prompt: 'fox',
      alternatives: ['grok-imagine'],
      probe: enoughVram,
    };
    await expect(
      generateSdcppImage({
        ...base,
        fetchImpl: vi.fn(
          async () => new Response('server exploded', { status: 500 }),
        ) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(
      /qwen-local: sd-server returned HTTP 500 for \/sdapi\/v1\/txt2img: server exploded.*grok-imagine/,
    );

    await expect(
      generateSdcppImage({
        ...base,
        fetchImpl: vi.fn(
          async () => new Response('ggml_cuda_free: out of memory', { status: 500 }),
        ) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/qwen-local: out of memory on GPU 2.*grok-imagine/);

    await expect(
      generateSdcppImage({
        ...base,
        fetchImpl: vi.fn(
          async () => new Response(JSON.stringify({ images: [] })),
        ) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/no image in images\[0\].*grok-imagine/);
  });

  it('refuses bytes that are not an image, using the shared sniffer', async () => {
    await expect(
      generateSdcppImage({
        backend: sdcppConfig(),
        server: fakeServer().handle,
        prompt: 'fox',
        alternatives: [],
        probe: enoughVram,
        fetchImpl: vi.fn(
          async () =>
            new Response(JSON.stringify({ images: [Buffer.from('<html>').toString('base64')] })),
        ) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/not a PNG, JPEG, GIF, BMP or WebP image/);
  });

  it('sends the render through localLlamaFetch when no transport is injected', async () => {
    // Global `fetch` would put the request under undici's default 300 s headers
    // timeout, which a cold render crosses; the shared local Agent raises it.
    localFetch.mockReset();
    localFetch.mockImplementation(
      async () => new Response(JSON.stringify({ images: [PNG.toString('base64')] })),
    );
    const image = await generateSdcppImage({
      backend: sdcppConfig(),
      server: fakeServer().handle,
      prompt: 'fox',
      alternatives: ['grok-imagine'],
      probe: enoughVram,
    });
    expect(localFetch).toHaveBeenCalledTimes(1);
    expect(String(localFetch.mock.calls[0]?.[0])).toBe('http://127.0.0.1:8093/sdapi/v1/txt2img');
    expect(image.mime).toBe('image/png');
  });

  it('reports a transport fault with its cause chain, not bare "fetch failed"', async () => {
    await expect(
      generateSdcppImage({
        backend: sdcppConfig(),
        server: fakeServer().handle,
        prompt: 'fox',
        alternatives: ['grok-imagine'],
        probe: enoughVram,
        fetchImpl: vi.fn(async () => {
          throw new Error('fetch failed', {
            cause: Object.assign(new Error('Headers Timeout Error'), {
              code: 'UND_ERR_HEADERS_TIMEOUT',
            }),
          });
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/fetch failed: Headers Timeout Error \(UND_ERR_HEADERS_TIMEOUT\)/);
  });
});

describe('sdcpp VRAM gate (criterion 7)', () => {
  it('refuses below min_free_vram_mb naming free MB, required MB and the alternative backend', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ images: [PNG.toString('base64')] })),
    ) as unknown as typeof fetch;
    await expect(
      generateSdcppImage({
        backend: sdcppConfig({ min_free_vram_mb: 7000 }),
        server: fakeServer().handle,
        prompt: 'fox',
        alternatives: ['grok-imagine'],
        probe: async () => [gpu(2, 28000)],
        fetchImpl,
      }),
    ).rejects.toThrow(
      /qwen-local: only 4[,.]?768 MB free on GPU 2.*as of this nvidia-smi read; 7[,.]?000 MB is required to load "qwen_image_2\.1-Q4_K\.gguf".*grok-imagine/,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('fails closed on a probe error, an unknown device index, and null memory fields', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ images: [PNG.toString('base64')] })),
    ) as unknown as typeof fetch;
    const base = {
      backend: sdcppConfig(),
      server: fakeServer().handle,
      prompt: 'fox',
      alternatives: ['grok-imagine'],
      fetchImpl,
    };
    await expect(
      generateSdcppImage({
        ...base,
        probe: async () => {
          throw new Error('nvidia-smi is not on PATH');
        },
      }),
    ).rejects.toThrow(/could not check free VRAM on CUDA device 2.*grok-imagine/);

    await expect(generateSdcppImage({ ...base, probe: async () => [gpu(0, 100)] })).rejects.toThrow(
      /no GPU at index 2.*image_generation\.backends\.qwen-local\.cuda_device/,
    );

    await expect(
      generateSdcppImage({ ...base, probe: async () => [gpu(2, null, null)] }),
    ).rejects.toThrow(/no memory figures for GPU 2.*grok-imagine/);

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('forwards the freeing seam to the gate and runs it once on refusal (F-22)', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ images: [PNG.toString('base64')] })),
    ) as unknown as typeof fetch;
    const free = vi.fn(async () => ({
      unloaded: ['other-chat-model'],
      untouched: [{ name: 'chat-model', reason: REASON_OWN_CONVERSATION_MODEL }],
    }));
    const settle = vi.fn(async () => undefined);
    await expect(
      generateSdcppImage({
        backend: sdcppConfig({ min_free_vram_mb: 7000 }),
        server: fakeServer().handle,
        prompt: 'fox',
        alternatives: ['grok-imagine'],
        probe: async () => [gpu(2, 28000)],
        freeing: { cards: [2], free, settle },
        fetchImpl,
      }),
    ).rejects.toThrow(/only 4[,.]?768 MB free on GPU 2/);
    // The request's seam reached the gate: the free ran exactly once on the
    // refusal, the settle waited for the driver's reclaim, and the refusal names
    // what the free did instead of only telling the agent to chase a holder.
    expect(free).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it('never runs the freeing seam when no spawn is needed (F-22)', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ images: [PNG.toString('base64')] })),
    ) as unknown as typeof fetch;
    const free = vi.fn(async () => ({ unloaded: [], untouched: [] }));
    const warm = fakeServer({ spawnNeeded: false });
    await generateSdcppImage({
      backend: sdcppConfig(),
      server: warm.handle,
      prompt: 'fox',
      alternatives: ['grok-imagine'],
      probe: async () => [gpu(2, 1000)],
      freeing: { cards: [2], free },
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalled();
    expect(free).not.toHaveBeenCalled();
  });
});

describe('sdcpp abort and timeout (criterion 9)', () => {
  it('stops the owned server when the turn is cancelled mid-render', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      rejectOnAbort(init?.signal ?? undefined),
    ) as unknown as typeof fetch;
    const server = fakeServer();

    const render = generateSdcppImage({
      backend: sdcppConfig(),
      server: server.handle,
      prompt: 'a fox by the sea',
      alternatives: ['grok-imagine'],
      signal: controller.signal,
      probe: enoughVram,
      fetchImpl,
    });
    // Abort with the request in flight, so its signal is what ends it.
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    controller.abort();

    await expect(render).rejects.toThrow(
      /the turn was cancelled while a fox by the sea was rendering.*Forge stopped its own sd-server/,
    );
    expect(server.stopCalls()).toBe(1);
  });

  it('leaves an adopted server running and says whose it is', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      rejectOnAbort(init?.signal ?? undefined),
    ) as unknown as typeof fetch;
    const server = fakeServer({ adopted: true });
    controller.abort();

    await expect(
      generateSdcppImage({
        backend: sdcppConfig(),
        server: server.handle,
        prompt: 'fox',
        alternatives: [],
        signal: controller.signal,
        probe: enoughVram,
        fetchImpl,
      }),
    ).rejects.toThrow(
      /the turn was cancelled while fox was rendering.*belongs to another Forge window/,
    );
    expect(server.stopCalls()).toBe(1);
  });

  it('names request_timeout_ms and the alternative backend when the render times out', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      rejectOnAbort(init?.signal ?? undefined),
    ) as unknown as typeof fetch;
    await expect(
      generateSdcppImage({
        backend: sdcppConfig({ request_timeout_ms: 1 }),
        server: fakeServer().handle,
        prompt: 'fox',
        alternatives: ['grok-imagine'],
        probe: enoughVram,
        fetchImpl,
      }),
    ).rejects.toThrow(/exceeded request_timeout_ms \(1 ms\).*grok-imagine/);
  });
});
