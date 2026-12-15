import * as vscode from 'vscode';
import type { ForgeConfig } from '../config/types';
import { WhisperCppRunner, type WhisperCppOptions } from './WhisperCppRunner';
import { WhisperServerProcess, type WhisperServerProcessOptions } from './WhisperServerProcess';
import { WhisperServerRunner } from './WhisperServerRunner';
import type { VoiceConfig } from '../config/types';
import type { WhisperRunner } from './VoiceTypes';
import { logDetachedRejection } from '../util/detachedPromise';

/**
 * The extension-level whisper-runner service (SIDEBAR_VOICE_INPUT_PLAN.md §4,
 * HIGH-2 + HIGH-A). One lazy `WhisperServerProcess` per extension host, with
 * ONE resolution function both consumers route through — the sidebar and the
 * remote/Telegram channel — so a sidebar-first dictation can never break
 * Telegram voice in the lease window, and a foreign window's server on the
 * machine port is never adopted.
 *
 * Resolution order, per the plan:
 * 1. this window's own server is live → use it (`start()` returns at once);
 * 2. the port is free → start our own server, with the extension-level
 *    start confirmer;
 * 3. the port is held by another window → the one-shot `WhisperCppRunner`
 *    when `voice.whisper_binary` is set, else the named error below.
 * A start failing with "already in use" (the port was taken between the
 * resolution probe and the spawn, or our idle-stopped server lost the port)
 * drops through to the same fallback: the gateStartup throw never escapes to
 * either consumer.
 *
 * Lifetime: consumers never dispose the server; it is torn down only at
 * extension deactivate through ONE order-independent disposer that awaits the
 * provider's dispose first, then the server (Claude M1 — no subscription-order
 * assumption is load-bearing). The existing idle timer frees the VRAM
 * between uses.
 */

/** The named error for a foreign window holding the port with no CLI binary. */
export const FOREIGN_SERVER_ERROR =
  'whisper-server is held by another Forge window; set voice.whisper_binary for the CLI fallback';

/** The named error when NEITHER backend can run (Claude L4). */
export const CLI_DISABLED_ERROR =
  'voice.server is disabled and no voice.whisper_binary is configured for the CLI fallback';

/** The named error when no runner can be resolved at all. */
const VOICE_DISABLED_ERROR = 'voice input is disabled (set voice.enabled in config)';

export interface ResolvedVoiceRunner {
  readonly runner: WhisperRunner;
  /** Wrap a request so the idle timer cannot stop the server mid-use. Absent for the CLI runner. */
  readonly withActivity?: (<T>(operation: () => Promise<T>) => Promise<T>) | undefined;
}

export type StartConfirmer = (detail: string) => Promise<boolean>;

export interface SharedWhisperRunnerDeps {
  /** Test seam: the port probe. Defaults to a 1 s HTTP GET against the base URL. */
  readonly probeFn?: ((baseUrl: string) => Promise<boolean>) | undefined;
  /** Test seam: server construction. Defaults to a real `WhisperServerProcess`. */
  readonly createServer?:
    | ((options: WhisperServerProcessOptions) => WhisperServerProcess)
    | undefined;
  /** Test seam: CLI runner construction. Defaults to a real `WhisperCppRunner`. */
  readonly createCliRunner?: ((options: WhisperCppOptions) => WhisperRunner) | undefined;
}

/** The extension-level confirmer: the same modal channel the transport manager supplies. */
async function confirmWhisperServerStartModal(detail: string): Promise<boolean> {
  const answer = await vscode.window.showWarningMessage(
    detail,
    { modal: true },
    'Start Whisper server',
  );
  return answer === 'Start Whisper server';
}

/** Maps the plan's `whisperCompute` (moved here so both consumers share it). */
function whisperCompute(compute: VoiceConfig['compute']): Partial<WhisperCppOptions> {
  if (!compute) return {};
  return {
    ...(compute.gpu !== undefined ? { useGpu: compute.gpu } : {}),
    ...(compute.device !== undefined ? { gpuDevice: compute.device } : {}),
    ...(compute.threads !== undefined ? { threads: compute.threads } : {}),
    ...(compute.beam_size !== undefined ? { beamSize: compute.beam_size } : {}),
    ...(compute.flash_attn !== undefined ? { flashAttn: compute.flash_attn } : {}),
  };
}

function isPortConflict(error: unknown): boolean {
  return error instanceof Error && /already in use/.test(error.message);
}

/** True when something answers the base URL within a second (the server's own probe shape). */
async function probePort(baseUrl: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1_000);
  try {
    await fetch(baseUrl, { method: 'GET', signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** One built server plus its in-flight work accounting (Claude M2/M1). */
interface ServerLease {
  server: WhisperServerProcess;
  /** In-flight `withActivity` wraps; a retired lease disposes when it hits 0. */
  active: number;
  retired: boolean;
}

export class SharedWhisperRunnerService {
  private lease: ServerLease | undefined;
  /** Retired leases waiting for their last in-flight wrap to settle (Claude M1/L5). */
  private retiring: ServerLease[] = [];
  private signature: string | undefined;
  /** FIX-4: the in-flight construction, so concurrent cold resolves share ONE server. */
  private inFlight: { signature: string; promise: Promise<ResolvedVoiceRunner> } | undefined;

  constructor(private readonly deps: SharedWhisperRunnerDeps = {}) {}

  /**
   * Resolve the runner for one request. Called per transcription by both
   * consumers, so a config change (port, binary, model) is picked up: a
   * changed signature retires the old server — deferred while work is in
   * flight — and builds a new one.
   */
  async resolve(
    config: ForgeConfig,
    confirmStart?: StartConfirmer | undefined,
  ): Promise<ResolvedVoiceRunner> {
    const voice = config.voice;
    if (voice?.enabled !== true || !voice.whisper_model) throw new Error(VOICE_DISABLED_ERROR);
    const serverConfig = voice.server?.enabled === true ? voice.server : undefined;
    const compute = whisperCompute(voice.compute);
    if (!serverConfig) return this.cliRunner(voice, compute, 'disabled');

    const binary = serverConfig.binary;
    if (!binary) throw new Error('voice.server.binary is required when voice.server.enabled: true');
    const port = serverConfig.port ?? 8092;
    const signature = JSON.stringify([
      binary,
      voice.whisper_model,
      port,
      serverConfig.idle_timeout_ms,
      compute,
    ]);
    // FIX-4 (Claude M2): concurrent cold resolves used to each build a server;
    // the second overwrote the first and the lost instance could hold the port
    // forever. One in-flight construction per signature; later callers await it.
    if (this.inFlight && this.inFlight.signature === signature) {
      return await this.inFlight.promise;
    }
    const promise = this.buildAndStart(voice, serverConfig, compute, signature, confirmStart);
    this.inFlight = { signature, promise };
    try {
      return await promise;
    } finally {
      if (this.inFlight?.promise === promise) this.inFlight = undefined;
    }
  }

  private async buildAndStart(
    voice: NonNullable<ForgeConfig['voice']>,
    serverConfig: NonNullable<NonNullable<ForgeConfig['voice']>['server']>,
    compute: Partial<WhisperCppOptions>,
    signature: string,
    confirmStart?: StartConfirmer | undefined,
  ): Promise<ResolvedVoiceRunner> {
    const port = serverConfig.port ?? 8092;
    if (!this.lease || this.signature !== signature) {
      this.retireLease();
      const probe = this.deps.probeFn ?? ((url: string) => probePort(url));
      if (await probe(`http://127.0.0.1:${port}`)) {
        // Held by another window (or by our own idle-stopped server while a
        // foreign one took the port): never adopt it — its idle timer cannot
        // see our `withActivity`.
        return this.cliRunner(voice, compute, 'foreign');
      }
      const options: WhisperServerProcessOptions = {
        binary: serverConfig.binary ?? '',
        model: voice.whisper_model ?? '',
        port,
        idleTimeoutMs: serverConfig.idle_timeout_ms,
        confirmOnStart: serverConfig.confirm_on_start,
        confirmStart: confirmStart ?? confirmWhisperServerStartModal,
        ...compute,
      };
      const server = this.deps.createServer?.(options) ?? new WhisperServerProcess(options);
      this.lease = { server, active: 0, retired: false };
      this.retiring = [];
      this.signature = signature;
    }
    const lease = this.lease;
    try {
      // Live own server: returns at once. Dead own server with a free port:
      // restarts it. Dead own server with the port now foreign: throws
      // "already in use" below and drops to the fallback.
      await lease.server.start();
    } catch (error) {
      if (!isPortConflict(error)) throw error;
      return this.cliRunner(voice, compute, 'foreign');
    }
    const model = voice.whisper_model ?? '';
    return {
      runner: new WhisperServerRunner({
        baseUrl: lease.server.baseUrl(),
        model,
        useGpu: compute.useGpu,
      }),
      // FIX-9 (Claude L5): the wrap is accounted on the lease so a config
      // change cannot dispose this server while a consumer is mid-request.
      withActivity: (operation) => this.runActivity(lease, operation),
    };
  }

  /** Retire the current server WITHOUT tearing it down under in-flight work. */
  private retireLease(): void {
    const lease = this.lease;
    this.lease = undefined;
    this.signature = undefined;
    this.retiring = [];
    if (!lease) return;
    if (lease.active > 0) {
      lease.retired = true;
      this.retiring.push(lease);
      return;
    }
    logDetachedRejection(lease.server.dispose(), 'SharedWhisperRunner.retireLease.dispose');
  }

  private async runActivity<T>(lease: ServerLease, operation: () => Promise<T>): Promise<T> {
    lease.active += 1;
    try {
      return await lease.server.withActivity(operation);
    } finally {
      lease.active -= 1;
      if (lease.retired && lease.active === 0) {
        this.retiring = this.retiring.filter((entry) => entry !== lease);
        await lease.server.dispose();
      }
    }
  }

  private cliRunner(
    voice: NonNullable<ForgeConfig['voice']>,
    compute: Partial<WhisperCppOptions>,
    cause: 'foreign' | 'disabled',
  ): ResolvedVoiceRunner {
    const binary = voice.whisper_binary;
    if (!binary) {
      // Claude L4: a disabled server with no binary is not a foreign port holder.
      throw new Error(cause === 'disabled' ? CLI_DISABLED_ERROR : FOREIGN_SERVER_ERROR);
    }
    return {
      runner:
        this.deps.createCliRunner?.({ binary, model: voice.whisper_model ?? '', ...compute }) ??
        new WhisperCppRunner({ binary, model: voice.whisper_model ?? '', ...compute }),
    };
  }

  /** Deactivate only: consumers never call this. */
  async dispose(): Promise<void> {
    const lease = this.lease;
    const retiring = this.retiring;
    this.lease = undefined;
    this.retiring = [];
    this.signature = undefined;
    this.inFlight = undefined;
    await Promise.all([
      lease?.server.dispose(),
      ...retiring.map((entry) => entry.server.dispose()),
    ]);
  }
}

/**
 * The one instance for this extension host. Both consumers reach it through
 * here, which is what makes "two consumers, one construction" true rather
 * than a naming claim.
 */
let singleton: SharedWhisperRunnerService | undefined;

export function getSharedWhisperRunnerService(
  deps: SharedWhisperRunnerDeps = {},
): SharedWhisperRunnerService {
  if (!singleton) singleton = new SharedWhisperRunnerService(deps);
  return singleton;
}

/** Deactivate hook for `context.subscriptions`; a no-op when no server was built. */
export async function disposeSharedWhisperRunner(): Promise<void> {
  const service = singleton;
  singleton = undefined;
  await service?.dispose();
}

/**
 * The single deactivate disposer for the sidebar voice pair (Claude M1):
 * ORDER-INDEPENDENT — one subscription entry that awaits the provider's
 * dispose and then the shared server, so no disposal-order assumption is
 * load-bearing. Consumers never dispose the server; a window without the
 * lease or with a foreign port holder never builds one at all.
 */
export function registerSidebarVoiceDisposal(
  context: { subscriptions: { push(disposable: { dispose(): void }): void } },
  providerDispose: () => Promise<void>,
): void {
  context.subscriptions.push({
    dispose: () => {
      logDetachedRejection(
        (async () => {
          await providerDispose();
          await disposeSharedWhisperRunner();
        })(),
        'extension: dispose the sidebar provider and the shared whisper runner',
      );
    },
  });
}

/** Test seam: drop the host singleton between cases. */
export function resetSharedWhisperRunnerService(): void {
  singleton = undefined;
}
