import * as vscode from 'vscode';
import type { ForgeConfig } from '../../config/types';
import { WhisperCppRunner, type WhisperCppOptions } from '../../voice/WhisperCppRunner';
import {
  WhisperServerProcess,
  type WhisperServerProcessOptions,
} from '../../voice/WhisperServerProcess';
import { WhisperServerRunner } from '../../voice/WhisperServerRunner';
import type { VoiceConfig } from '../../config/types';
import type { WhisperRunner } from '../../voice/VoiceTypes';
import { logDetachedRejection } from '../../util/detachedPromise';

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
 * extension deactivate, after every provider dispose (the disposer is
 * registered in `context.subscriptions` before the provider's, so VS Code's
 * LIFO order runs the provider first). The existing idle timer frees the VRAM
 * between uses.
 */

/** The named error for a foreign window holding the port with no CLI binary. */
export const FOREIGN_SERVER_ERROR =
  'whisper-server is held by another Forge window; set voice.whisper_binary for the CLI fallback';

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

export class SharedWhisperRunnerService {
  private server: WhisperServerProcess | undefined;
  private signature: string | undefined;

  constructor(private readonly deps: SharedWhisperRunnerDeps = {}) {}

  /**
   * Resolve the runner for one request. Called per transcription by both
   * consumers, so a config change (port, binary, model) is picked up: a
   * changed signature disposes the old server and builds a new one.
   */
  async resolve(
    config: ForgeConfig,
    confirmStart?: StartConfirmer | undefined,
  ): Promise<ResolvedVoiceRunner> {
    const voice = config.voice;
    if (voice?.enabled !== true || !voice.whisper_model) throw new Error(VOICE_DISABLED_ERROR);
    const serverConfig = voice.server?.enabled === true ? voice.server : undefined;
    const compute = whisperCompute(voice.compute);
    if (!serverConfig) return this.cliRunner(voice, compute);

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
    if (!this.server || this.signature !== signature) {
      await this.server?.dispose();
      const probe = this.deps.probeFn ?? ((url: string) => probePort(url));
      if (await probe(`http://127.0.0.1:${port}`)) {
        // Held by another window (or by our own idle-stopped server while a
        // foreign one took the port): never adopt it — its idle timer cannot
        // see our `withActivity`.
        return this.cliRunner(voice, compute);
      }
      const options: WhisperServerProcessOptions = {
        binary,
        model: voice.whisper_model,
        port,
        idleTimeoutMs: serverConfig.idle_timeout_ms,
        confirmOnStart: serverConfig.confirm_on_start,
        confirmStart: confirmStart ?? confirmWhisperServerStartModal,
        ...compute,
      };
      this.server = this.deps.createServer?.(options) ?? new WhisperServerProcess(options);
      this.signature = signature;
    }
    try {
      // Live own server: returns at once. Dead own server with a free port:
      // restarts it. Dead own server with the port now foreign: throws
      // "already in use" below and drops to the fallback.
      await this.server.start();
    } catch (error) {
      if (!isPortConflict(error)) throw error;
      return this.cliRunner(voice, compute);
    }
    const server = this.server;
    const model = voice.whisper_model;
    return {
      runner: new WhisperServerRunner({ baseUrl: server.baseUrl(), model, useGpu: compute.useGpu }),
      withActivity: (operation) => server.withActivity(operation),
    };
  }

  private cliRunner(
    voice: NonNullable<ForgeConfig['voice']>,
    compute: Partial<WhisperCppOptions>,
  ): ResolvedVoiceRunner {
    const binary = voice.whisper_binary;
    if (!binary) throw new Error(FOREIGN_SERVER_ERROR);
    return {
      runner:
        this.deps.createCliRunner?.({ binary, model: voice.whisper_model ?? '', ...compute }) ??
        new WhisperCppRunner({ binary, model: voice.whisper_model ?? '', ...compute }),
    };
  }

  /** Deactivate only: consumers never call this. */
  async dispose(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.signature = undefined;
    await server?.dispose();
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
 * Registers the extension-level lifetime (plan §4): push this BEFORE the
 * provider's disposer, so VS Code's LIFO order tears down every provider
 * first and the shared server last (Claude LOW-4). Exported and seam-shaped
 * so the ordering is testable without a full activation.
 */
export function registerSharedWhisperRunnerDisposal(context: {
  subscriptions: { push(disposable: { dispose(): void }): void };
}): void {
  context.subscriptions.push({
    dispose: () => {
      logDetachedRejection(
        disposeSharedWhisperRunner(),
        'extension: dispose the shared whisper runner',
      );
    },
  });
}

/** Test seam: drop the host singleton between cases. */
export function resetSharedWhisperRunnerService(): void {
  singleton = undefined;
}
