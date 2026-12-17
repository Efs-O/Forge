/**
 * The extension-level shared whisper-runner service (SIDEBAR_VOICE_INPUT_PLAN.md
 * §4, HIGH-2/HIGH-A) and its two consumers.
 *
 * One lazy server per extension host, ONE resolution function both consumers
 * route through, no consumer dispose, and the gateStartup throw never escapes.
 * Every case here drives the real classes with fake seams — no port, no model.
 */
import * as fs from 'fs/promises';
import * as path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLI_DISABLED_ERROR,
  FOREIGN_SERVER_ERROR,
  SharedWhisperRunnerService,
  registerSidebarVoiceDisposal,
} from '../../src/voice/SharedWhisperRunner';
import { DEFAULT_WHISPER_SERVER_PORT } from '../../src/config/voiceSchema';
import { buildVoiceBridge } from '../../src/remote/remoteVoiceWiring';
import type { RemoteVoiceBridgeOptions } from '../../src/remote/RemoteVoiceBridge';
import type { RemoteChannel } from '../../src/remote/types';
import type { ForgeConfig } from '../../src/config/types';
import type { WhisperRunner } from '../../src/voice/VoiceTypes';
import type { WhisperServerProcess } from '../../src/voice/WhisperServerProcess';
import { testConfig } from '../support/configFixture';

/** A `WhisperServerProcess` stand-in counting every lifecycle call. */
class FakeServer {
  startCalls = 0;
  disposed = false;
  activities = 0;
  startThrows: Error | undefined;
  readonly options: Record<string, unknown>;
  constructor(options: Record<string, unknown>) {
    this.options = options;
  }
  baseUrl(): string {
    return `http://127.0.0.1:${this.options['port'] ?? DEFAULT_WHISPER_SERVER_PORT}`;
  }
  async start(): Promise<void> {
    this.startCalls += 1;
    if (this.startThrows) throw this.startThrows;
  }
  async withActivity<T>(operation: () => Promise<T>): Promise<T> {
    this.activities += 1;
    return await operation();
  }
  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

const cliRunner: WhisperRunner = {
  transcribe: async () => ({
    text: 'cli transcript',
    transcribeMs: 1,
    backend: 'whisper.cpp',
    model: 'fake',
    device: 'cpu',
    biasPromptUsed: false,
  }),
};

function voiceConfig(): ForgeConfig {
  return testConfig({
    voice: {
      enabled: true,
      whisper_model: 'model.bin',
      whisper_binary: 'whisper-cli.exe',
      language: 'auto',
      bias_prompt: '',
      trim_silence: true,
      server: {
        enabled: true,
        binary: 'whisper-server.exe',
        port: 8092,
        idle_timeout_ms: 600_000,
        confirm_on_start: true,
        max_context: 0,
      },
    },
  });
}

let servers: FakeServer[];
let created: number;

beforeEach(() => {
  servers = [];
  created = 0;
});

function deps(
  probeBusy: boolean,
  startThrows?: Error,
): NonNullable<ConstructorParameters<typeof SharedWhisperRunnerService>[0]> {
  return {
    probeFn: async () => probeBusy,
    createServer: (options) => {
      created += 1;
      const server = new FakeServer({ ...options });
      server.startThrows = startThrows;
      servers.push(server);
      return server as unknown as WhisperServerProcess;
    },
    createCliRunner: () => cliRunner,
  };
}

describe('shared whisper-runner resolution (AC12)', () => {
  it('uses the CLI runner when a foreign window holds the port and the binary is set', async () => {
    const service = new SharedWhisperRunnerService(deps(true));
    const resolved = await service.resolve(voiceConfig());
    expect(created).toBe(0);
    expect(resolved.withActivity).toBeUndefined();
    expect((await resolved.runner.transcribe('x.wav', { language: 'auto' })).text).toBe(
      'cli transcript',
    );
  });

  it('throws the named error when the port is foreign and no CLI binary is set', async () => {
    const service = new SharedWhisperRunnerService(deps(true));
    const config = voiceConfig();
    delete (config.voice as { whisper_binary?: string }).whisper_binary;
    await expect(service.resolve(config)).rejects.toThrow(FOREIGN_SERVER_ERROR);
  });

  it('drops through to the same fallback when our start fails with "already in use"', async () => {
    // Port free at the resolution probe, taken in the gap before the spawn.
    const service = new SharedWhisperRunnerService(
      deps(
        false,
        new Error(
          'voice.server.port 8092 is already in use; Forge will not adopt an externally started whisper-server',
        ),
      ),
    );
    const resolved = await service.resolve(voiceConfig());
    expect(created).toBe(1);
    expect(resolved.withActivity).toBeUndefined();
  });

  it('starts our own server on a free port and wraps requests in withActivity', async () => {
    const service = new SharedWhisperRunnerService(deps(false));
    const confirmer = async () => true;
    const resolved = await service.resolve(voiceConfig(), confirmer);
    expect(created).toBe(1);
    expect(servers[0]?.options['confirmStart']).toBe(confirmer);
    expect(servers[0]?.options['confirmOnStart']).toBe(true);
    expect(typeof resolved.withActivity).toBe('function');
    const ran = await resolved.withActivity?.(async () => 'done');
    expect(ran).toBe('done');
    expect(servers[0]?.activities).toBe(1);
  });

  it('two concurrent cold resolves construct ONE server (FIX-4)', async () => {
    const service = new SharedWhisperRunnerService(deps(false));
    const [first, second] = await Promise.all([
      service.resolve(voiceConfig()),
      service.resolve(voiceConfig()),
    ]);
    expect(created).toBe(1);
    expect(servers).toHaveLength(1);
    expect(typeof first.withActivity).toBe('function');
    expect(typeof second.withActivity).toBe('function');
    expect(await first.withActivity?.(async () => 'done')).toBe('done');
    expect(servers[0]?.activities).toBe(1);
  });

  it('a config change defers the old server dispose until in-flight work settles (FIX-9)', async () => {
    const service = new SharedWhisperRunnerService(deps(false));
    const first = await service.resolve(voiceConfig());
    expect(created).toBe(1);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const activity = first.withActivity?.(async () => {
      await gate;
      return 'done';
    });
    // A config change mid-request: the old server is retired but its wrap is
    // still running, so its dispose must NOT run yet.
    const changed = voiceConfig();
    changed.voice!.server = {
      enabled: true,
      binary: 'whisper-server.exe',
      port: 8093,
      idle_timeout_ms: 600_000,
      confirm_on_start: true,
      max_context: 0,
    };
    await service.resolve(changed);
    expect(created).toBe(2);
    expect(servers[0]?.disposed).toBe(false);
    release();
    expect(await activity).toBe('done');
    // Once the wrap settles, the retired server goes; the new one stays.
    expect(servers[0]?.disposed).toBe(true);
    expect(servers[1]?.disposed).toBe(false);
  });

  it('deactivate disposes a retired server whose wrap is still in flight (FIX-A)', async () => {
    const service = new SharedWhisperRunnerService(deps(false));
    const first = await service.resolve(voiceConfig());
    expect(created).toBe(1);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const activity = first.withActivity?.(async () => {
      await gate;
      return 'done';
    });
    // A config change mid-request retires the old server while its wrap runs.
    const changed = voiceConfig();
    changed.voice!.server = {
      enabled: true,
      binary: 'whisper-server.exe',
      port: 8093,
      idle_timeout_ms: 600_000,
      confirm_on_start: true,
      max_context: 0,
    };
    await service.resolve(changed);
    expect(created).toBe(2);
    // Window close mid-wrap: dispose must tear down the retired server too —
    // the `retiring` list survives the reset it used to get (validator N2).
    await service.dispose();
    expect(servers[0]?.disposed).toBe(true);
    expect(servers[1]?.disposed).toBe(true);
    release();
    expect(await activity).toBe('done');
  });

  it('a replaced lease is retired through the same accounting, not orphaned (FIX-A)', async () => {
    // Two concurrent resolves with DIFFERENT signatures both pass the lease
    // gate; the second replaces the first (validator N1). The loser must be
    // retired through the lease accounting, not left alive until its idle
    // timer.
    let releaseProbe: () => void = () => undefined;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const service = new SharedWhisperRunnerService({
      probeFn: async (url: string) => {
        if (url.includes(':8093')) await probeGate;
        return false;
      },
      createServer: (options) => {
        created += 1;
        const server = new FakeServer({ ...options });
        servers.push(server);
        return server as unknown as WhisperServerProcess;
      },
      createCliRunner: () => cliRunner,
    });
    const configB = voiceConfig();
    configB.voice!.server = {
      enabled: true,
      binary: 'whisper-server.exe',
      port: 8093,
      idle_timeout_ms: 600_000,
      confirm_on_start: true,
      max_context: 0,
    };
    const first = service.resolve(voiceConfig());
    const second = service.resolve(configB);
    const resolvedA = await first;
    // Lease 1 is live with an in-flight wrap while the second resolve is gated.
    let releaseActivity: () => void = () => undefined;
    const activityGate = new Promise<void>((resolve) => {
      releaseActivity = resolve;
    });
    const activity = resolvedA.withActivity?.(async () => {
      await activityGate;
      return 'done';
    });
    releaseProbe();
    const resolvedB = await second;
    expect(created).toBe(2);
    expect(typeof resolvedB.withActivity).toBe('function');
    // The loser is retired and tracked, NOT disposed under its running wrap.
    expect(servers[0]?.disposed).toBe(false);
    releaseActivity();
    expect(await activity).toBe('done');
    // Once the wrap settles the replaced server goes — no survivor until idle.
    expect(servers[0]?.disposed).toBe(true);
    expect(servers[1]?.disposed).toBe(false);
  });

  it('a rejected resolve clears the in-flight slot so the next one retries (FIX-C, validator N3)', async () => {
    let builds = 0;
    const service = new SharedWhisperRunnerService({
      probeFn: async () => false,
      createServer: (options) => {
        builds += 1;
        if (builds === 1) throw new Error('whisper-server binary could not be spawned');
        const server = new FakeServer({ ...options });
        servers.push(server);
        return server as unknown as WhisperServerProcess;
      },
      createCliRunner: () => cliRunner,
    });
    await expect(service.resolve(voiceConfig())).rejects.toThrow('could not be spawned');
    // The finally cleared the slot while it was still current, so the retry
    // constructs fresh instead of awaiting the rejected promise again.
    const resolved = await service.resolve(voiceConfig());
    expect(builds).toBe(2);
    expect(servers).toHaveLength(1);
    expect(typeof resolved.withActivity).toBe('function');
  });

  it('a disabled server with no CLI binary names the real cause (Claude L4/FIX-8)', async () => {
    const service = new SharedWhisperRunnerService(deps(false));
    const config = voiceConfig();
    delete (config.voice as { whisper_binary?: string }).whisper_binary;
    delete (config.voice as { server?: unknown }).server;
    await expect(service.resolve(config)).rejects.toThrow(CLI_DISABLED_ERROR);
  });

  it('resolves to the own live server on a second request without rebuilding (AC6)', async () => {
    const service = new SharedWhisperRunnerService(deps(false));
    await service.resolve(voiceConfig());
    await service.resolve(voiceConfig());
    expect(created).toBe(1);
    expect(servers[0]?.startCalls).toBe(2);
  });
});

describe('the remote channel routes through the same function (AC6, AC11, AC12)', () => {
  function builtOptions(shared: SharedWhisperRunnerService): RemoteVoiceBridgeOptions {
    let captured: RemoteVoiceBridgeOptions | undefined;
    const bundle = buildVoiceBridge(
      { name: 'telegram' } as unknown as RemoteChannel,
      voiceConfig(),
      { write: () => undefined } as never,
      { shared },
      (options) => {
        captured = options;
        return {} as never;
      },
    );
    expect(bundle).toBeDefined();
    return captured as RemoteVoiceBridgeOptions;
  }

  it('two consumers share ONE construction and a channel restart does not stop the server', async () => {
    const service = new SharedWhisperRunnerService(deps(false));
    // Consumer 1: the remote channel, through the real wiring function.
    builtOptions(service);
    // Consumer 2: the sidebar path, the same resolution function.
    await service.resolve(voiceConfig());
    expect(created).toBe(1);
    // The channel's bundle dispose must NOT stop the shared server (AC6).
    const bundle = buildVoiceBridge(
      { name: 'telegram' } as unknown as RemoteChannel,
      voiceConfig(),
      { write: () => undefined } as never,
      { shared: service },
      () => ({}) as never,
    );
    await bundle?.dispose();
    expect(servers[0]?.disposed).toBe(false);
  });

  it('a remote transcription with the port held takes the fallback, never the gate throw', async () => {
    const service = new SharedWhisperRunnerService(deps(true));
    const options = builtOptions(service);
    const transcript = await options.runner.transcribe('x.wav', { language: 'auto' });
    expect(transcript.backend).toBe('whisper.cpp');
    expect(created).toBe(0);
  });

  it('the remote withActivity wrapper resolves through the same function', async () => {
    const service = new SharedWhisperRunnerService(deps(false));
    const options = builtOptions(service);
    const ran = await options.withActivity?.(async () => 'done');
    expect(ran).toBe('done');
    expect(servers[0]?.activities).toBe(1);
  });

  it('two channels without a passed shared instance each build their own; the second degrades to the CLI fallback (FIX-D, validator N4)', async () => {
    // RemoteTransportManager falls back to ONE service per channel when none
    // is passed (production passes one from activate()). Pin the graceful
    // degradation: the second channel's probe sees the port the first took and
    // lands on the CLI runner instead of throwing.
    let portHeld = false;
    const perChannelDeps: NonNullable<ConstructorParameters<typeof SharedWhisperRunnerService>[0]> =
      {
        probeFn: async () => portHeld,
        createServer: (options) => {
          created += 1;
          portHeld = true;
          const server = new FakeServer({ ...options });
          servers.push(server);
          return server as unknown as WhisperServerProcess;
        },
        createCliRunner: () => cliRunner,
      };
    const firstChannel = new SharedWhisperRunnerService(perChannelDeps);
    const secondChannel = new SharedWhisperRunnerService(perChannelDeps);
    const optionsA = builtOptions(firstChannel);
    const optionsB = builtOptions(secondChannel);
    // Channel 1 resolves the server path: ONE server built, port now held.
    expect(await optionsA.withActivity?.(async () => 'done')).toBe('done');
    expect(created).toBe(1);
    // Channel 2's own service probes the same port — held — and degrades to
    // the CLI runner; no throw, no second server.
    expect((await optionsB.runner.transcribe('x.wav', { language: 'auto' })).text).toBe(
      'cli transcript',
    );
    expect(created).toBe(1);
    expect(servers[0]?.disposed).toBe(false); // consumers never dispose it
  });

  it('the transport manager builds one fallback service per channel when none is passed (FIX-D)', async () => {
    const source = await fs.readFile(
      path.resolve(__dirname, '../../src/remote/RemoteTransportManager.ts'),
      'utf8',
    );
    expect(
      source.indexOf('this.options.sharedWhisperRunner ?? new SharedWhisperRunnerService()'),
    ).toBeGreaterThan(-1);
  });
});

describe('deactivate ordering (AC11, Claude M1)', () => {
  it('the single disposer awaits provider-then-server, order-independent', async () => {
    const service = new SharedWhisperRunnerService(deps(false));
    await service.resolve(voiceConfig());
    const order: string[] = [];
    const subscriptions: Array<{ dispose(): void }> = [];
    registerSidebarVoiceDisposal(
      { subscriptions },
      async () => {
        order.push('provider');
      },
      service,
    );
    // ONE entry, no order assumption: it awaits the provider, then the server.
    expect(subscriptions).toHaveLength(1);
    subscriptions[0]!.dispose();
    await vi.waitFor(() => expect(servers[0]?.disposed).toBe(true));
    expect(order).toEqual(['provider']);
  });

  it('the activation file registers ONE order-independent voice disposer', async () => {
    const source = await fs.readFile(
      path.resolve(__dirname, '../../src/vscode/extensionActivation.ts'),
      'utf8',
    );
    expect(
      source.indexOf(
        'registerSidebarVoiceDisposal(context, () => sidebarProvider.dispose(), sharedWhisperRunner)',
      ),
    ).toBeGreaterThan(-1);
    expect(source.indexOf('registerSharedWhisperRunnerDisposal')).toBe(-1);
  });
});
