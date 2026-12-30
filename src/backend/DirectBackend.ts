import { type ChildProcess } from 'child_process';
import * as vscode from 'vscode';
import type { BackendController } from './BackendController';
import type { ForgeConfig, ModelConfig } from '../config/types';
import { composeLlamaServerArgs } from './LlamaServerArgs';
import { spawnLlamaServer, killLlamaProcess } from './llamaProcess';
import { waitForHealthy, probeHttp, probeHealthy, probeServedModel } from './HealthCheck';
import { startAdoptedServerMonitor } from './adoptedServerMonitor';
import { attachServerDiagnostics, describeStartupFailure } from './serverDiagnostics';
import { assertModelFilesExist, servedModelMatches } from './modelFileChecks';
import { ModelServerStartError } from './ModelServerStartError';
import { ensureOllamaReady, normalizeOllamaEndpoint, releaseOllamaModel } from './OllamaAdapter';
import { isCloudProvider } from '../llm/CloudProviders';
import { expandAlias, resolveSpawnModel, splitModelProfile } from '../config/ConfigResolver';
import { getLogger } from '../util/logger';

const log = getLogger();
/**
 * ONE "Forge - llama-server" channel for the whole extension host.
 *
 * Each DirectBackend used to create its own lazily and none were ever
 * disposed, so every spawn/stop cycle left another identically-named entry in
 * the Output dropdown — and with several slots live at once the real ones were
 * indistinguishable from each other and from the dead ones. Sharing one
 * channel removes the leak; the per-server banner below replaces the clear()
 * each backend used to do, which would now wipe another slot's output.
 */
// shared resource: one llama-server output channel per host, disposed in deactivate().
let sharedServerChannel: vscode.OutputChannel | undefined;

function serverChannel(): vscode.OutputChannel {
  sharedServerChannel ??= vscode.window.createOutputChannel('Forge - llama-server');
  return sharedServerChannel;
}

/** Called from `deactivate()`; the channel outlives any single backend. */
export function disposeServerChannel(): void {
  sharedServerChannel?.dispose();
  sharedServerChannel = undefined;
}

export class DirectBackend implements BackendController {
  private proc: ChildProcess | null = null;
  private ready = false;
  private startAbort: AbortController | null = null;

  private readonly host: string;
  private readonly port: number;
  private activeModel: ModelConfig | null = null;
  private currentBaseUrl: string;
  private adoptPollTimer: ReturnType<typeof setInterval> | null = null;
  /** A compatible server started by another Forge window. It can be used, but
   * this backend has no child-process handle and must never kill it on unload. */
  private adoptedServer = false;
  private onExitCb: (() => void) | null = null;

  constructor(
    private config: ForgeConfig,
    portOverride?: number,
  ) {
    this.host = config.llama_server.host ?? '127.0.0.1';
    this.port = portOverride ?? config.llama_server.port ?? 8080;
    this.currentBaseUrl = `http://${this.host}:${this.port}`;
  }

  /** Replace merged Forge config after YAML reload (same reference shared with SidebarProvider). */
  applyForgeConfig(next: ForgeConfig): void {
    this.config = next;
  }

  baseUrl(): string {
    return this.currentBaseUrl;
  }

  isReady(): boolean {
    return this.ready;
  }

  /**
   * OS pid of the llama-server this backend spawned, or null when there is no
   * process of ours behind it — an Ollama model, a server adopted from another
   * window, or one that has not started. Read by the machine report, which is
   * otherwise unable to tell the user which VRAM consumer is Forge's own.
   */
  serverPid(): number | null {
    return this.proc?.pid ?? null;
  }

  showConsole(): void {
    serverChannel().show(true);
  }

  loadedModel(): string | null {
    return this.activeModel?.name ?? null;
  }

  /** Fired when a ready llama-server dies WITHOUT Forge stopping it (external
   *  kill, crash, adopted server vanishing) — never on stop()/hotSwap(). Lets
   *  the pool reconcile its slot table instead of reporting loaded=true for a
   *  dead process (RELAY_SMOKE_FINDINGS.md F5; untracked history, git show
   *  9e66c367:docs/archive/validation/RELAY_SMOKE_FINDINGS.md). */
  onUnexpectedExit(cb: () => void): void {
    this.onExitCb = cb;
  }

  async start(): Promise<void> {
    if (!this.config.active_model) {
      throw new Error('Forge: no active model selected. Pick a model before starting the backend.');
    }
    await this.hotSwap(this.config.active_model);
  }

  /**
   * Erase this client's attachment state. Callers MUST have finished releasing
   * the underlying resources first: `releaseActiveOllamaModel` reads
   * `activeModel` and `stopLlamaServer` reads `adoptedServer`, so clearing
   * either before those run turns them into silent no-ops.
   */
  private resetAttachmentState(): void {
    this.ready = false;
    this.startAbort?.abort();
    this.startAbort = null;
    this.stopAdoptedMonitor();
    this.adoptedServer = false;
    this.activeModel = null;
    this.currentBaseUrl = `http://${this.host}:${this.port}`;
  }

  /**
   * Release this client's attachment to a server another Forge window owns.
   * Never terminates a process — that is `stop()`'s job and only valid for a
   * server this backend spawned. Safe on a server that already vanished.
   */
  async detach(): Promise<void> {
    this.resetAttachmentState();
    log.info('[DirectBackend] detached from adopted server');
  }

  async stop(): Promise<void> {
    // Halt new work before releasing anything, but keep the ownership metadata
    // the two release paths below need — see resetAttachmentState.
    this.ready = false;
    this.startAbort?.abort();
    this.startAbort = null;
    this.stopAdoptedMonitor();

    await this.releaseActiveOllamaModel();
    await this.stopLlamaServer();
    this.resetAttachmentState();
    log.info('[DirectBackend] stopped');
  }

  async hotSwap(modelName: string): Promise<void> {
    const nextModel = this.resolveModel(modelName);
    if (isCloudProvider(nextModel.provider)) {
      throw new Error(
        `Model "${nextModel.name}" is a ${nextModel.provider} cloud-provider model — it has no local ` +
          `backend to load. It is called directly via the provider's API from the Forge sidebar.`,
      );
    }
    if (this.activeModel?.name === nextModel.name && this.ready) {
      // `ready` can be stale for daemon-backed models: the ollama server may
      // have died since. Re-verify cheaply; if dead, fall through to the full
      // re-ensure (which can auto-start the daemon).
      if (nextModel.provider !== 'ollama' || (await probeHealthy(this.currentBaseUrl))) {
        return;
      }
      this.ready = false;
    }

    // Old-model teardown is best-effort: a dead/hung daemon must never block
    // swapping AWAY from it. The adopted-server poll timer dies with the swap
    // too, so it cannot later flip `ready` for the wrong backend.
    this.stopAdoptedMonitor();
    await this.releaseActiveOllamaModel();

    if (this.activeModel?.provider === 'llama.cpp' || this.proc) {
      await this.stopLlamaServer();
    }

    this.ready = false;
    this.startAbort = new AbortController();

    if (nextModel.provider === 'ollama') {
      if (!nextModel.endpoint) {
        throw new Error(`Model "${nextModel.name}" is missing an Ollama endpoint.`);
      }
      await ensureOllamaReady(nextModel.endpoint, this.startAbort.signal, this.config.ollama);
      // Do not gate chat on /api/show or a model catalog. Ollama cloud aliases
      // can be callable through /api/chat while absent from local metadata.
      // The real chat request is the authoritative availability check.
      this.activeModel = nextModel;
      this.currentBaseUrl = normalizeOllamaEndpoint(nextModel.endpoint);
      this.ready = true;
      log.info(`[DirectBackend] switched to Ollama model ${modelName}`);
      return;
    }

    await this.startLlamaServer(nextModel);
    this.activeModel = nextModel;
    this.currentBaseUrl = `http://${this.host}:${this.port}`;
    this.ready = true;
    log.info(`[DirectBackend] switched to llama.cpp model ${modelName}`);
  }

  private async tryAdoptExistingServer(baseUrl: string, model: ModelConfig): Promise<boolean> {
    // If a server is already running on this port (e.g. another VS Code window),
    // adopt it instead of spawning a second process and doubling VRAM usage.
    // Adoption MUST be model-aware: every window computes the same fixed port
    // set, so a healthy server on this port may be serving a DIFFERENT model.
    // Adopting it blindly would silently answer requests with the wrong model.
    const existing = await probeHttp(baseUrl);
    if (existing.ok) {
      const served = await probeServedModel(baseUrl);
      if (!servedModelMatches(served, model)) {
        const servedLabel = served ?? 'an unidentifiable model';
        throw new Error(
          `Port ${this.port} is already serving ${servedLabel}, not "${model.name}" ` +
            `(gguf: ${model.gguf_path ?? '?'}). Refusing to adopt it as the wrong model. ` +
            `Another VS Code window likely owns this port — close that model there, or ` +
            `route this load through the control server so it can free a slot.`,
        );
      }
      log.info(
        `[DirectBackend] port ${this.port} already serving ${model.name} — adopting existing server`,
      );
      const adopted = serverChannel();
      adopted.appendLine(`\n=== ${model.name} — port ${this.port} (adopted) ===`);
      adopted.appendLine(
        `[Forge] Adopted existing llama-server on port ${this.port} (started by another VS Code window).`,
      );
      adopted.appendLine(
        `[Forge] Live output is in that window. Polling every 5 s: /health decides liveness ` +
          `(two misses in a row = gone); /slots is read for the slot line and a busy server ` +
          `does not answer it while it is prefilling.\n`,
      );
      adopted.show(true);
      this.adoptedServer = true;
      this.startAdoptedMonitor();
      return true;
    }

    // A non-Forge HTTP service on the configured port is not a cold
    // llama-server. Starting another process there cannot succeed, and the
    // old readiness loop misreported its HTTP 404 as a 120-second timeout.
    if (existing.reachable) {
      const status = existing.status ?? 'unknown';
      const detail = existing.statusText ? ` ${existing.statusText}` : '';
      throw new ModelServerStartError(
        `Port ${this.port} is occupied by an HTTP service: GET ${baseUrl}/v1/models ` +
          `returned HTTP ${status}${detail}. Stop that service or configure a free llama-server port.`,
      );
    }
    return false;
  }

  private async startLlamaServer(model: ModelConfig): Promise<void> {
    // A model may override the global binary (e.g. a patched llama.cpp fork for
    // one model). Absent = the shared llama_server.binary, so every other model
    // and the default are unchanged.
    const binary = model.llama_server_binary ?? this.config.llama_server.binary;
    if (!binary) {
      throw new ModelServerStartError(
        'llama_server.binary is not configured. Set llama_server.binary in config.yaml to point to your llama-server executable.',
      );
    }

    const baseUrl = `http://${this.host}:${this.port}`;
    if (await this.tryAdoptExistingServer(baseUrl, model)) return;

    // Fail fast with the real cause when a configured file is absent. Otherwise
    // llama-server just exits with code 1 and the user only sees a generic
    // "failed to start", burying the fact that the GGUF path is wrong/missing.
    assertModelFilesExist(model);

    const args = composeLlamaServerArgs(
      binary,
      model,
      this.config.llama_server,
      this.host,
      this.port,
    );

    const spawned = serverChannel();
    spawned.appendLine(`
=== ${model.name} — port ${this.port} ===`);
    spawned.appendLine(`> ${binary} ${args.join(' ')}`);
    spawned.appendLine('');
    spawned.show(true);
    log.info(`[DirectBackend] spawn: ${binary} ${args.join(' ')}`);

    this.proc = spawnLlamaServer(binary, args);
    this.adoptedServer = false;
    const proc = this.proc;
    const diagnostics = attachServerDiagnostics(proc, {
      modelName: model.name,
      channel: () => serverChannel(),
      isCurrent: () => this.proc === proc,
      onUnexpectedExit: () => {
        this.proc = null;
        this.ready = false;
        this.onExitCb?.();
      },
    });

    const abort = this.startAbort;
    log.info(
      `[DirectBackend] waiting for llama-server health model=${model.name} ` +
        `url=http://${this.host}:${this.port}`,
    );
    const result = await waitForHealthy(
      {
        baseUrl: `http://${this.host}:${this.port}`,
        timeoutMs: model.startup_timeout_ms ?? 120_000,
      },
      proc,
      abort?.signal,
    );

    if (!result.ok) {
      log.error(
        `[DirectBackend] llama-server health check failed model=${model.name} ` +
          `reason=${result.reason} message=${result.message}`,
      );
      await this.stopLlamaServer();
      throw new ModelServerStartError(
        `llama-server failed to start: ${result.message}` +
          describeStartupFailure(diagnostics.stderrTail(), binary),
      );
    }

    log.info(
      `[DirectBackend] llama-server health check passed model=${model.name} ` +
        `pid=${proc.pid ?? '?'} startup_ms=${Date.now() - diagnostics.startedAt}`,
    );
    log.info('[DirectBackend] ready');
  }

  private startAdoptedMonitor(): void {
    if (this.adoptPollTimer) return;
    this.adoptPollTimer = startAdoptedServerMonitor({
      baseUrl: `http://${this.host}:${this.port}`,
      log: (line) => serverChannel().appendLine(line),
      onLost: () => {
        this.ready = false;
        this.stopAdoptedMonitor();
        this.onExitCb?.();
      },
    });
  }

  private stopAdoptedMonitor(): void {
    if (this.adoptPollTimer) {
      clearInterval(this.adoptPollTimer);
      this.adoptPollTimer = null;
    }
  }

  /** Best-effort keep_alive:0 release of the active Ollama model. Never throws:
   *  an unreachable daemon must not wedge stop()/hotSwap(). */
  private async releaseActiveOllamaModel(): Promise<void> {
    if (this.activeModel?.provider !== 'ollama' || !this.activeModel.endpoint) return;
    try {
      await releaseOllamaModel(this.activeModel.endpoint, this.activeModel.name);
    } catch (err) {
      log.warn(
        `[DirectBackend] best-effort ollama release of "${this.activeModel.name}" failed: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async stopLlamaServer(): Promise<void> {
    if (!this.proc) {
      if (this.adoptedServer) {
        throw new Error(
          `Cannot unload the llama-server on port ${this.port}: it is owned by another Forge window. ` +
            'Close that window or unload the model there to release its VRAM.',
        );
      }
      return;
    }
    const proc = this.proc;
    this.proc = null; // Suppress unexpected-exit reconciliation during teardown.
    try {
      await killLlamaProcess(proc);
    } catch (err) {
      this.proc = proc; // Keep ownership so a failed stop can be retried.
      throw err;
    }
  }

  private resolveModel(name: string): ModelConfig {
    // Spawn-time resolution: a trailing @profile never forces a respawn, so we
    // key on the base model and flatten its spawn facts (F6). Profiles are
    // request-time only and are applied later by the agent loop / chat proxy.
    const { base } = splitModelProfile(expandAlias(this.config, name));
    const model = resolveSpawnModel(this.config, base);
    return {
      ...model,
      provider: model.provider ?? 'llama.cpp',
    };
  }
}
