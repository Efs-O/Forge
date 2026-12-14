import { describe, expect, it, vi } from 'vitest';
import {
  assertDevicesVramAvailable,
  type VramGateDevicesRequest,
} from '../../src/tools/imageGeneration/sdcppVramGate';
import {
  REASON_OWN_CONVERSATION_MODEL,
  freedContextFor,
} from '../../src/tools/media/mediaGpuFreeing';
import { assertMediaEngineVram } from '../../src/tools/media/mediaToolDeps';
import type { MediaMusicEngineConfig } from '../../src/config/mediaSchema';
import { testConfig } from '../support/configFixture';

function gpu(index: number, memoryTotalMb = 16_000, memoryUsedMb = 4_000) {
  return {
    index,
    name: `test-gpu-${index}`,
    memoryTotalMb,
    memoryUsedMb,
    utilizationPercent: 0,
    temperatureC: 30,
  };
}

function request(probe: NonNullable<VramGateDevicesRequest['probe']>): VramGateDevicesRequest {
  return {
    label: 'generate_video: engine h3',
    configKey: 'media.video.engines[0]',
    deviceConfigKey: 'media.video.engines[0].cuda_devices',
    cudaDevices: [0, 1],
    minFreeVramMb: 11_000,
    modelPath: 'C:\\models\\h3.safetensors',
    alternatives: [],
    alternativeMessage: 'another GPU with enough free memory',
    nothingRan: 'no video was generated',
    holdersHint: 'another model or GPU process',
    probe,
  };
}

describe('the shared media VRAM gate', () => {
  it('refuses a render below the configured free-VRAM minimum', async () => {
    await expect(
      assertDevicesVramAvailable(request(async () => [gpu(0, 16_000, 5_001)])),
    ).rejects.toThrow(/only 10[.,]999 MB free.*11[.,]000 MB is required/);
  });

  it('refuses when the GPU probe fails', async () => {
    await expect(
      assertDevicesVramAvailable(
        request(async () => {
          throw new Error('nvidia-smi probe failed');
        }),
      ),
    ).rejects.toThrow(/could not check free VRAM.*nvidia-smi probe failed/);
  });

  it('allows above the minimum and checks every configured device', async () => {
    const probe = vi.fn(async () => [gpu(0, 16_000, 4_999), gpu(1, 16_000, 4_999)]);
    await expect(assertDevicesVramAvailable(request(probe))).resolves.toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('keeps the holders advice when the caller did not name a holder it will not touch', async () => {
    // The other side of the pair below, pinned so a change to the refusal cannot
    // quietly drop the only advice a stranger's process can act on.
    const failure = await assertDevicesVramAvailable(
      request(async () => [gpu(0, 16_000, 12_000)]),
    ).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    expect(failure?.message).toMatch(/only 4[.,]000 MB free/);
    expect(failure?.message).toContain(
      'Stop whatever holds that card (another model or GPU process)',
    );
  });

  it('drops the holders advice when the holder is the model serving this conversation', async () => {
    // Review pass 2, item 2 (2026-12-14): the refusal told the agent to "stop
    // whatever holds that card" for a card the tool has just explained it will not
    // free, because its holder is the chat's own model. The advice is the part that
    // was wrong; who is on the card is still said, by `freedContext`.
    const freedContext =
      'Nothing was unloaded. GPU 0 is held by chat-model: the chat model serving ' +
      'this conversation, which this tool does not unload, because this turn has ' +
      'yet to write would load it back onto that card while the render runs.';
    const failure = await assertDevicesVramAvailable({
      ...request(async () => [gpu(0, 16_000, 12_000)]),
      freedContext,
      ownModelHoldsCard: true,
    }).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    expect(failure?.message).toMatch(/only 4[.,]000 MB free/);
    expect(failure?.message).not.toContain('Stop whatever holds that card');
    expect(failure?.message).not.toContain('another model or GPU process');
    // The refusal still names what is on the card, and still names a way out.
    expect(failure?.message).toContain(freedContext);
    expect(failure?.message).toContain('Use another GPU with enough free memory.');
  });
});

describe('the free-on-refusal seam (F-22)', () => {
  /** One card, one read. `reads` is consumed in order; the last entry repeats. */
  function sequencedProbe(reads: Array<{ total: number; used: number }>) {
    let index = 0;
    return vi.fn(async () => {
      const read = reads[Math.min(index, reads.length - 1)]!;
      index += 1;
      return [gpu(0, read.total, read.used)];
    });
  }

  it('runs the free zero times when the card already passes', async () => {
    const free = vi.fn(async () => ({ unloaded: [], untouched: [] }));
    await expect(
      assertDevicesVramAvailable({
        ...request(sequencedProbe([{ total: 16_000, used: 4_000 }])),
        cudaDevices: [0],
        freeing: { cards: [0], free, settle: vi.fn(async () => undefined) },
      }),
    ).resolves.toBeUndefined();
    expect(free).not.toHaveBeenCalled();
  });

  it('frees once on refusal and passes the re-gate when the card clears', async () => {
    const free = vi.fn(async () => ({ unloaded: ['other-chat-model'], untouched: [] }));
    const settle = vi.fn(async () => undefined);
    await expect(
      assertDevicesVramAvailable({
        ...request(
          sequencedProbe([
            { total: 16_000, used: 12_000 },
            { total: 16_000, used: 4_000 },
          ]),
        ),
        cudaDevices: [0],
        freeing: { cards: [0], free, settle },
      }),
    ).resolves.toBeUndefined();
    expect(free).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it('re-gates with what the free did and drops the holders advice for the own model', async () => {
    const free = vi.fn(async () => ({
      unloaded: ['other-chat-model'],
      untouched: [{ name: 'chat-model', reason: REASON_OWN_CONVERSATION_MODEL }],
    }));
    const failure = await assertDevicesVramAvailable({
      ...request(sequencedProbe([{ total: 16_000, used: 12_000 }])),
      cudaDevices: [0],
      freeing: { cards: [0], free, settle: vi.fn(async () => undefined) },
    }).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    expect(free).toHaveBeenCalledTimes(1);
    // The re-gate read still says the card is short, so the refusal answers for
    // the card instead of telling the agent to stop a model the free just refused
    // to stop.
    expect(failure?.message).toMatch(/only 4[.,]000 MB free/);
    expect(failure?.message).not.toContain('Stop whatever holds that card');
    // The re-gate carries what the free did (the unloaded sentence names it),
    // and the own model on the card drops the holders advice: the agent cannot
    // stop the model serving its own conversation.
    expect(failure?.message).toContain(
      'This call already unloaded other-chat-model for GPU 0, and that was not enough; ' +
        'the next turn loads them again.',
    );
    expect(failure?.message).toContain('Use another GPU with enough free memory.');
  });

  it('does not settle when the free unloaded nothing', async () => {
    const settle = vi.fn(async () => undefined);
    const free = vi.fn(async () => ({
      unloaded: [],
      untouched: [{ name: 'chat-model', reason: REASON_OWN_CONVERSATION_MODEL }],
    }));
    // First read short, second read clear (something outside Forge let go), so
    // the seam runs and re-gates — but nothing was unloaded, so there is no
    // driver reclaim to wait for.
    await expect(
      assertDevicesVramAvailable({
        ...request(
          sequencedProbe([
            { total: 16_000, used: 12_000 },
            { total: 16_000, used: 4_000 },
          ]),
        ),
        cudaDevices: [0],
        freeing: { cards: [0], free, settle },
      }),
    ).resolves.toBeUndefined();
    expect(free).toHaveBeenCalledTimes(1);
    expect(settle).not.toHaveBeenCalled();
  });
});

describe('one refusal wording for both gates (review 4d8a1722, 2026-12-14)', () => {
  /** The same free result both gates can be handed: one model went, one stayed. */
  const FREED = {
    unloaded: ['other-chat-model'],
    untouched: [{ name: 'chat-model', reason: REASON_OWN_CONVERSATION_MODEL }],
  };

  const engine: MediaMusicEngineConfig = {
    id: 'gate-test',
    kind: 'comfyui_sa3',
    checkpoint: 'c.safetensors',
    text_encoder: 'te.safetensors',
    cuda_devices: [0],
    min_free_vram_mb: 11_000,
    max_seconds: 380,
  };

  it('sends one freed result through both gates and gets one sentence back', async () => {
    const short = async () => [gpu(0, 16_000, 12_000)];
    const shared = freedContextFor(FREED, [0]).text;
    // Gate 1: the shared device gate, which both image tools and the video
    // engine's early check go through.
    const viaImageGate = await assertDevicesVramAvailable({
      ...request(short),
      cudaDevices: [0],
      freeing: { cards: [0], free: async () => FREED, settle: async () => undefined },
    }).then(
      () => undefined,
      (error: unknown) => (error as Error).message,
    );
    // Gate 2: the media runner's guard, under the lease.
    const viaMediaGuard = await assertMediaEngineVram(
      {
        getConfig: () => testConfig(),
        adaptersDir: '',
        lifecycle: {
          loadedModels: () => [],
          isBusy: () => false,
          unloadModel: async () => ({ unloaded: true }),
        },
        gpuProbe: short,
      },
      engine,
      {
        label: 'generate_music: engine "gate-test"',
        configKey: 'media.music.engines[0]',
        modelPath: 'c.safetensors',
        nothingRan: 'no track was generated',
        alternativeMessage: 'another configured music engine',
        freed: FREED,
      },
    ).then(
      () => undefined,
      (error: unknown) => (error as Error).message,
    );

    expect(viaImageGate).toContain(shared);
    expect(viaMediaGuard).toContain(shared);
    // Neither may tell the agent to stop what holds the card: both have just
    // said they will not unload the model sitting on it.
    expect(viaImageGate).not.toContain('Stop whatever holds that card');
    expect(viaMediaGuard).not.toContain('Stop whatever holds that card');
  });
});
