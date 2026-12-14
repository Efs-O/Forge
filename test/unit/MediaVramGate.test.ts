import { describe, expect, it, vi } from 'vitest';
import {
  assertDevicesVramAvailable,
  type VramGateDevicesRequest,
} from '../../src/tools/imageGeneration/sdcppVramGate';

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
