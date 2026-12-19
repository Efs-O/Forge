import { type ChildProcess } from 'child_process';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ForgeConfig } from '../config/types';
import { spawnLlamaServer, killLlamaProcess } from './llamaProcess';
import {
  waitForHealthy,
  probeHealthy,
  probeServedModel,
  type HealthCheckResult,
} from './HealthCheck';
import { logDetachedRejection } from '../util/detachedPromise';
import { getLogger } from '../util/logger';

/** EmbeddingGemma 300M's trained context window. Override via embeddings.n_ctx. */
const DEFAULT_EMBEDDING_CTX = 2048;
const DEFAULT_EMBEDDING_IDLE_TIMEOUT_MS = 120_000;

export function embeddingModelMatches(servedModel: string, configuredModelPath: string): boolean {
  return (
    path.normalize(path.resolve(servedModel)) === path.normalize(path.resolve(configuredModelPath))
  );
}

export class EmbeddingBackend implements vscode.Disposable {
  private proc: ChildProcess | null = null;
  private ready = false;
  private ownsProcess = false;
  private startAbort: AbortController | null = null;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private activeUses = 0;
  private output: vscode.OutputChannel | null = null;
  private currentSignature: string | null = null;
  private reconfigurePromise: Promise<void> | null = null;
  private lastExitMessage: string | null = null;

  constructor(private config: ForgeConfig) {}

  applyForgeConfig(next: ForgeConfig): void {
    const nextSignature = embeddingServerSignature(next);
    const shouldRestart = this.currentSignature !== null && this.currentSignature !== nextSignature;
    this.config = next;
    if (!shouldRestart) return;

    // A server adopted from another owner cannot be stopped by this window,
    // but its cached readiness still needs revalidation against the new config.
    if (!this.proc || !this.ownsProcess) {
      this.ready = false;
      this.currentSignature = null;
      return;
    }

    this.reconfigurePromise = this.stop().finally(() => {
      this.reconfigurePromise = null;
    });
  }

  isConfigured(): boolean {
    return this.config.embeddings?.enabled === true;
  }

  isReady(): boolean {
    return this.ready;
  }

  /** Returns confirmation metadata only when a new Forge-owned server is needed. */
  startApproval(): { detail: string } | undefined {
    const cfg = this.config.embeddings;
    if (!cfg?.enabled || cfg.confirm_on_start === false || this.ready || this.startPromise) {
      return undefined;
    }
    const timeout = this.idleTimeoutMs();
    return {
      detail:
        'Semantic code search will start EmbeddingGemma alongside the active model. ' +
        'It may consume significant additional VRAM and could cause an out-of-memory failure. ' +
        `If approved, Forge will unload it after ${Math.round(timeout / 1000)} seconds of inactivity.`,
    };
  }

  /** Keep the server alive while an indexing or query operation is running. */
  async withActivity<T>(operation: () => Promise<T>): Promise<T> {
    this.activeUses++;
    this.clearIdleTimer();
    try {
      return await operation();
    } catch (err) {
      if (this.lastExitMessage) {
        const cause = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Forge: the embedding server ${this.lastExitMessage}; it will restart automatically on the next semantic search. ` +
            `Request failed: ${cause}`,
        );
      }
      throw err;
    } finally {
      this.activeUses--;
      this.scheduleIdleStop();
    }
  }

  baseUrl(): string {
    const host = this.config.llama_server.host ?? '127.0.0.1';
    const port = this.config.embeddings?.port ?? 8091;
    return `http://${host}:${port}`;
  }

  showConsole(): void {
    this.output ??= vscode.window.createOutputChannel('Forge - embeddings');
    this.output.show(true);
  }

  async start(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.reconfigurePromise) await raceWithAbort(this.reconfigurePromise, signal);
    if (this.stopPromise) await raceWithAbort(this.stopPromise, signal);
    if (this.startPromise) {
      const existing = this.startPromise;
      return raceWithAbort(existing, signal, () => {
        if (isTimeoutAbort(signal)) this.abortTimedOutStart(existing);
      });
    }
    const promise = this.startInternal().finally(() => {
      if (this.startPromise === promise) this.startPromise = null;
    });
    this.startPromise = promise;
    // Keep the in-flight promise until startInternal settles so a subsequent start()
    // chains on it instead of racing; swallow unobserved rejections if all callers abort.
    void promise.catch(() => {});
    return raceWithAbort(promise, signal, () => {
      if (isTimeoutAbort(signal)) this.abortTimedOutStart(promise);
    });
  }

  private abortTimedOutStart(expectedPromise: Promise<void>): void {
    if (this.startPromise === expectedPromise) this.startPromise = null;
    logDetachedRejection(this.stop(), 'backend: stop timed-out embedding start');
  }

  private async tryAdoptHealthyServer(
    baseUrl: string,
    port: number,
    modelPath: string,
    signature: string | null,
  ): Promise<boolean> {
    if (!(await probeHealthy(baseUrl))) return false;
    const servedModel = await probeServedModel(baseUrl);
    if (!servedModel) {
      throw new Error(
        `Embedding endpoint ${baseUrl} is already in use, but Forge could not verify its model. ` +
          'Stop the existing server or configure embeddings.port to an unused port.',
      );
    }
    if (!embeddingModelMatches(servedModel, modelPath)) {
      throw new Error(
        `Embedding endpoint ${baseUrl} serves "${servedModel}", not the configured model "${modelPath}". ` +
          'Stop the existing server or configure embeddings.port to an unused port.',
      );
    }
    this.ready = true;
    this.ownsProcess = false;
    this.currentSignature = signature;
    this.output ??= vscode.window.createOutputChannel('Forge - embeddings');
    this.output.appendLine(`[Forge] Adopted existing embedding server on port ${port}.`);
    getLogger().info(
      `[EmbeddingBackend] Adopted existing embedding server on ${baseUrl} (port ${port}).`,
    );
    return true;
  }

  private async startInternal(): Promise<void> {
    const cfg = this.config.embeddings;
    const binary = this.config.llama_server.binary;
    if (!cfg?.enabled) {
      throw new Error(
        'Forge: embeddings are disabled. Set embeddings.enabled: true in config.yaml.',
      );
    }
    if (!cfg.model_path) {
      throw new Error('Forge: embeddings.model_path is not configured.');
    }
    if (!binary) {
      throw new Error('Forge: llama_server.binary is required when embeddings are enabled.');
    }

    const signature = embeddingServerSignature(this.config);
    if (this.ready && this.currentSignature === signature) {
      // An adopted server has no child to watch for exit, so recheck it is still up.
      if (this.proc || (await probeHealthy(this.baseUrl()))) return;
      this.ready = false;
      this.currentSignature = null;
    }
    if (this.proc || this.currentSignature !== signature) {
      await this.stop();
    }

    const host = this.config.llama_server.host ?? '127.0.0.1';
    const port = cfg.port ?? 8091;
    const baseUrl = `http://${host}:${port}`;
    if (await this.tryAdoptHealthyServer(baseUrl, port, cfg.model_path, signature)) return;

    const args = composeEmbeddingServerArgs(this.config);
    this.startAbort = new AbortController();
    this.output ??= vscode.window.createOutputChannel('Forge - embeddings');
    this.output.clear();
    this.output.appendLine(`> ${binary} ${args.join(' ')}`);
    this.output.appendLine('');

    // Record the launch configuration immediately so a hot reload during
    // startup can still cancel this process when its arguments change.
    this.currentSignature = signature;
    getLogger().info(`[EmbeddingBackend] Starting embedding server on ${baseUrl} (port ${port}).`);
    this.proc = spawnLlamaServer(binary, args);
    const proc = this.proc;
    this.ownsProcess = true;
    proc.once('exit', (code, signal) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.ready = false;
      this.ownsProcess = false;
      this.currentSignature = null;
      this.clearIdleTimer();
      this.lastExitMessage = `exited (code ${code ?? 'unknown'}${signal ? `, signal ${signal}` : ''})`;
      this.output?.appendLine(
        `[Forge] Embedding server ${this.lastExitMessage}. It will restart on the next semantic search.`,
      );
    });
    proc.once('error', (err) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.ready = false;
      this.ownsProcess = false;
      this.currentSignature = null;
      this.clearIdleTimer();
      this.lastExitMessage = `failed (${err.message})`;
      this.output?.appendLine(
        `[Forge] Embedding server ${this.lastExitMessage}. It will restart on the next semantic search.`,
      );
    });
    proc.stdout?.on('data', (chunk: Buffer) => this.output?.append(chunk.toString()));
    proc.stderr?.on('data', (chunk: Buffer) => this.output?.append(chunk.toString()));

    const result = await waitForHealthyOrAbort(
      waitForHealthy({ baseUrl }, proc, this.startAbort.signal),
      this.startAbort.signal,
    );
    if (!result.ok) {
      await this.stop();
      if (
        result.reason !== 'aborted' &&
        (await this.tryAdoptHealthyServer(baseUrl, port, cfg.model_path, signature))
      ) {
        return;
      }
      const message = `Embedding server failed to start on ${baseUrl}: ${result.message}`;
      getLogger().warn(`[EmbeddingBackend] ${message}`);
      throw new Error(message);
    }

    this.ready = true;
    this.currentSignature = signature;
    this.lastExitMessage = null;
    getLogger().info(`[EmbeddingBackend] Embedding server ready on ${baseUrl}.`);
    this.scheduleIdleStop();
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    const stopping = this.stopInternal().finally(() => {
      if (this.stopPromise === stopping) this.stopPromise = null;
    });
    this.stopPromise = stopping;
    return stopping;
  }

  private async stopInternal(): Promise<void> {
    this.clearIdleTimer();
    this.ready = false;
    this.currentSignature = null;
    this.startAbort?.abort();
    this.startAbort = null;
    this.ownsProcess = false;
    if (!this.proc) return;

    const proc = this.proc;
    this.proc = null;
    try {
      await killLlamaProcess(proc);
    } catch (err) {
      this.proc = proc;
      this.ownsProcess = true;
      throw err;
    }
  }

  private idleTimeoutMs(): number {
    return this.config.embeddings?.idle_timeout_ms ?? DEFAULT_EMBEDDING_IDLE_TIMEOUT_MS;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private scheduleIdleStop(): void {
    this.clearIdleTimer();
    // Never terminate a server Forge did not spawn; it may belong to another
    // Forge window or an external caller that owns its lifecycle.
    if (!this.proc || !this.ownsProcess || this.activeUses > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.activeUses === 0 && this.proc)
        logDetachedRejection(this.stop(), 'backend: stop the embedding backend');
    }, this.idleTimeoutMs());
  }

  /**
   * VS Code disposal hook. Registered via context.subscriptions so the spawned
   * embedding `llama-server` is torn down on deactivate / window close instead
   * of leaking. Best-effort: stop() is async, dispose() is sync.
   */
  dispose(): void {
    logDetachedRejection(this.stop(), 'backend: stop the embedding backend');
    this.output?.dispose();
    this.output = null;
  }
}

function isTimeoutAbort(signal?: AbortSignal): boolean {
  const reason: unknown = signal?.reason;
  return reason instanceof Error && reason.name === 'TimeoutError';
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  onAbortCallback?: () => void,
): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      onAbortCallback?.();
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function waitForHealthyOrAbort(
  healthPromise: Promise<HealthCheckResult>,
  signal: AbortSignal,
): Promise<HealthCheckResult> {
  if (signal.aborted) {
    return Promise.resolve({ ok: false, reason: 'aborted', message: 'Aborted' });
  }
  return new Promise<HealthCheckResult>((resolve, reject) => {
    const onAbort = (): void => {
      resolve({ ok: false, reason: 'aborted', message: 'Aborted' });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    healthPromise.then(
      (result) => {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function embeddingServerSignature(config: ForgeConfig): string | null {
  const binary = config.llama_server.binary;
  if (!config.embeddings?.enabled || !config.embeddings.model_path || !binary) return null;
  return JSON.stringify([path.resolve(binary), composeEmbeddingServerArgs(config)]);
}

export function composeEmbeddingServerArgs(config: ForgeConfig): string[] {
  const modelPath = config.embeddings?.model_path;
  if (!modelPath) throw new Error('Forge: embeddings.model_path is not configured.');

  const host = config.llama_server.host ?? '127.0.0.1';
  const port = config.embeddings?.port ?? 8091;
  const args = ['-m', modelPath, '--host', host, '--port', String(port), '--embedding'];

  const gpuLayers = config.llama_server.n_gpu_layers;
  if (gpuLayers !== undefined) args.push('--n-gpu-layers', String(gpuLayers));
  const device = config.embeddings?.device;
  if (device) args.push('--device', device);

  // Embedding inputs are pooled non-causally, so llama.cpp cannot split one
  // input across physical batches: the whole chunk must fit in n_ubatch or the
  // request fails with HTTP 500 "input is too large to process". Chunks from
  // chunking.ts run to 120 lines (well over llama.cpp's 512 default), so ctx,
  // batch and ubatch are pinned together to the embedding model's own window.
  // The chat model's llama_server ctx/batch are deliberately NOT inherited —
  // they describe a different model with a different window.
  const ctx = config.embeddings?.n_ctx ?? DEFAULT_EMBEDDING_CTX;
  args.push('--ctx-size', String(ctx));
  args.push('--batch-size', String(ctx));
  args.push('--ubatch-size', String(ctx));

  const threads = config.llama_server.n_threads;
  if (threads !== undefined && threads > 0) args.push('--threads', String(threads));

  const threadsBatch = config.llama_server.n_threads_batch;
  if (threadsBatch !== undefined && threadsBatch > 0)
    args.push('--threads-batch', String(threadsBatch));

  return args;
}
