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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FOREIGN_SERVER_ERROR,
  SharedWhisperRunnerService,
  disposeSharedWhisperRunner,
  getSharedWhisperRunnerService,
  registerSharedWhisperRunnerDisposal,
  resetSharedWhisperRunnerService,
  type SharedWhisperRunnerDeps,
} from '../../src/sidebar/voice/SharedWhisperRunner';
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
    return `http://127.0.0.1:${this.options['port'] ?? 8092}`;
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
      },
    },
  });
}

let servers: FakeServer[];
let created: number;

beforeEach(() => {
  resetSharedWhisperRunnerService();
  servers = [];
  created = 0;
});

afterEach(async () => {
  await disposeSharedWhisperRunner();
});

function deps(probeBusy: boolean, startThrows?: Error): SharedWhisperRunnerDeps {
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
});

describe('deactivate ordering (AC11, Claude LOW-4)', () => {
  it('LIFO dispose tears the provider down before the shared server', async () => {
    const service = getSharedWhisperRunnerService(deps(false));
    await service.resolve(voiceConfig());
    const order: string[] = [];
    const subscriptions: Array<{ dispose(): void }> = [];
    // Registration site: the runner's disposer is pushed BEFORE the provider's.
    registerSharedWhisperRunnerDisposal({ subscriptions });
    subscriptions.push({ dispose: () => order.push('provider') });
    // VS Code disposes subscriptions last-in-first-out.
    for (const entry of [...subscriptions].reverse()) entry.dispose();
    expect(order).toEqual(['provider']);
    await vi.waitFor(() => expect(servers[0]?.disposed).toBe(true));
  });

  it('the activation file registers the runner before the provider disposer', async () => {
    const source = await fs.readFile(
      path.resolve(__dirname, '../../src/vscode/extensionActivation.ts'),
      'utf8',
    );
    const runnerAt = source.indexOf('registerSharedWhisperRunnerDisposal(context)');
    const providerAt = source.indexOf('logDetachedRejection(sidebarProvider.dispose()');
    expect(runnerAt).toBeGreaterThan(-1);
    expect(providerAt).toBeGreaterThan(-1);
    expect(runnerAt).toBeLessThan(providerAt);
  });
});
