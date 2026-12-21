import * as http from 'http';
import { randomBytes } from 'crypto';
import type * as vscode from 'vscode';
import type { IBackendPool } from './BackendPool';
import type { ForgeConfig } from '../config/types';
import {
  expandAlias,
  splitModelProfile,
  resolveModelName,
  AmbiguousModelError,
} from '../config/ConfigResolver';
import { probeHealthy, probeHttp } from './HealthCheck';
import {
  createForgeControlStatsBuilder,
  type ControlStatsBuilder,
  type ControlStats,
} from './controlStats';
// prettier-ignore
import {
  sendJson,
  requireModel,
  readJson,
  handleChat,
  CHAT_BODY_BYTES,
  bearerTokenMatches,
} from './controlHttp';
import { isJsonContentType, loopbackHostAllowed, originRefused } from './TailnetListener';
import type { ChatProxyFn } from '../llm/ControlChatProxy';
import { getLogger } from '../util/logger';
import type { IControlServerRegistry } from './ControlServerRegistry';
import type { AgentRoutes } from './agentRoutes';
import {
  addReachability,
  buildControlModelCatalog,
  type ControlModelCatalogEntry,
} from './ControlModelCatalog';
import {
  ensureModelLoaded,
  releaseHold,
  unloadModel,
  type ModelLifecycleContext,
  type UnloadModelResult,
} from './ControlModelLifecycle';
import { DEFAULT_RECLAIM_INTERVAL_MS, startPortReclaim } from './controlPortReclaim';
import { logDetachedRejection } from '../util/detachedPromise';

const log = getLogger();
const DEFAULT_PORT = 8799;
/** Upper bound on how long /ensure waits for a cold-loaded backend to answer. */
const READINESS_TIMEOUT_MS = 60_000;
/** Gap between readiness probes while a backend is warming up. */
const READINESS_INTERVAL_MS = 500;
/** A model acquired within this window is never LRU-evicted to make room. */
const EVICTION_GRACE_MS = 2_000;
/** The six model routes that demand the control token (GET /healthz is open;
 *  /agent/* carries its own per-window bearer, checked in agentRoutes.ts). */
const MODEL_ROUTES = new Set(['/stats', '/models', '/ensure', '/release', '/unload', '/chat']);
/** The subset of the model routes that take a JSON body on a POST. */
const MODEL_POST_ROUTES = new Set(['/ensure', '/release', '/unload', '/chat']);
/** The 401 a model route returns when the bearer token is absent or wrong. */
const MISSING_TOKEN_ERROR =
  'missing or stale token: read it from control-server.json (it changes when Forge restarts)';

/** Injectable knobs — defaults are production values; tests override them. */
export interface ControlServerDeps {
  /** Resolves true once the backend at baseUrl answers an HTTP request. */
  probe?: (baseUrl: string) => Promise<boolean>;
  /** True when ANY answer arrives at baseUrl — a 404 counts, since an engine that
   *  is up but serving another path is not stopped. Default `probeHttp`. */
  probeReachable?: (baseUrl: string) => Promise<boolean>;
  readinessTimeoutMs?: number;
  readinessIntervalMs?: number;
  evictionGraceMs?: number;
  /** How often a window that lost the configured port retries it. Default 5000 ms. */
  reclaimIntervalMs?: number;
  /** Runs a buffered cloud-provider completion inside the extension host (where
   *  SecretStorage is readable). Absent ⇒ POST /chat returns 501. */
  chatProxy?: ChatProxyFn;
  registry?: IControlServerRegistry;
  version?: string;
  stats?: ControlStatsBuilder;
  /** The token-guarded `/agent/*` routes (agentRoutes.ts). Absent ⇒ 404. */
  agentRoutes?: AgentRoutes;
}

export interface EnsureResult {
  status: number;
  body:
    | { baseUrl: string; model: string; backend: 'llama.cpp' | 'ollama' | 'managed-external' }
    | {
        error: string;
        candidates?: string[];
        /**
         * `POST /unload` only: will this refusal clear by itself? A chat turn or a
         * server still serving a request does (retryable: true); an active `/ensure`
         * hold does not until someone posts `/release` (retryable: false). Absent
         * means unknown, and a caller must not retry on a guess.
         */
        retryable?: boolean;
      };
}

export interface ControlStatus {
  listening: boolean;
  port: number;
  contractVersion: number;
  catalogVersion: string;
  models: ControlModelCatalogEntry[];
}

/** Loopback-only model-control API for external orchestrators. Lists models,
 * ensures/releases/unloads them, reports health/stats, and supports buffered
 * chat plus bearer-token agent routes. Consumers discover endpoints instead of
 * guessing ports; this server is bound to 127.0.0.1.
 */
export class ControlServer implements vscode.Disposable {
  private server: http.Server | null = null;
  /** model → number of active /ensure holders (ref count). */
  private readonly holds = new Map<string, number>();
  /** model → epoch ms of its last successful acquire (eviction grace window). */
  private readonly lastAcquiredAt = new Map<string, number>();
  /** Models between acquire start and readiness completion. */
  private readonly loadingModels = new Set<string>();
  /** Serializes /ensure AND /release so capacity/eviction decisions are atomic. */
  private chain: Promise<unknown> = Promise.resolve();
  private readonly port: number;
  private readonly probe: (baseUrl: string) => Promise<boolean>;
  private readonly probeReachable: (baseUrl: string) => Promise<boolean>;
  private readonly readinessTimeoutMs: number;
  private readonly readinessIntervalMs: number;
  private readonly reclaimIntervalMs: number;
  private readonly evictionGraceMs: number;
  private readonly chatProxy?: ChatProxyFn;
  private readonly registry?: IControlServerRegistry;
  private readonly version: string;
  private readonly stats: ControlStatsBuilder;
  private agentRoutes: AgentRoutes | undefined;
  private listeningPort: number | undefined;
  /** Stop function for the configured-port retry, while another process holds it. */
  private stopReclaim: (() => void) | undefined;
  /** Bearer token this instance demands on the model routes and publishes in
   *  the discovery record; a fresh random value per server instance. */
  private readonly controlToken = randomBytes(32).toString('hex');

  constructor(
    private readonly pool: IBackendPool,
    private config: ForgeConfig,
    deps: ControlServerDeps = {},
  ) {
    this.port = config.control_server?.port ?? DEFAULT_PORT;
    this.probe = deps.probe ?? probeHealthy;
    this.probeReachable = deps.probeReachable ?? ((url) => probeHttp(url).then((r) => r.reachable));
    this.readinessTimeoutMs = deps.readinessTimeoutMs ?? READINESS_TIMEOUT_MS;
    this.readinessIntervalMs = deps.readinessIntervalMs ?? READINESS_INTERVAL_MS;
    this.reclaimIntervalMs = deps.reclaimIntervalMs ?? DEFAULT_RECLAIM_INTERVAL_MS;
    this.evictionGraceMs = deps.evictionGraceMs ?? EVICTION_GRACE_MS;
    if (deps.chatProxy) this.chatProxy = deps.chatProxy;
    if (deps.registry) this.registry = deps.registry;
    this.version = deps.version ?? 'unknown';
    this.stats = deps.stats ?? createForgeControlStatsBuilder(() => this.config, this.version);
    if (deps.agentRoutes) this.agentRoutes = deps.agentRoutes;
    this.agentRoutes?.setEnabled(config.agent_bus?.enabled === true);
  }

  /** In-process stats snapshot shared with the Monitor panel. */
  buildStats(): ControlStats {
    return this.stats.build();
  }

  /** The same snapshot read past the reply cache: a caller that must see the rows written
   *  a moment ago (the Monitor's cloud day base). See `ControlStatsBuilder.buildFresh`. */
  buildFreshStats(): ControlStats {
    return this.stats.buildFresh();
  }

  applyForgeConfig(next: ForgeConfig): void {
    this.config = next;
    this.agentRoutes?.setEnabled(next.agent_bus?.enabled === true);
  }

  setAgentRoutes(routes: AgentRoutes | undefined): void {
    this.agentRoutes = routes;
    this.agentRoutes?.setEnabled(this.config.agent_bus?.enabled === true);
    if (this.listeningPort !== undefined) {
      this.agentRoutes?.onListening(`http://127.0.0.1:${this.listeningPort}`);
    }
  }

  start(): void {
    if (this.server) return;
    this.listenOn(this.port, false);
  }

  private listenOn(port: number, fallback: boolean): void {
    const server = http.createServer((req, res) => {
      logDetachedRejection(this.handle(req, res), 'backend: serve a control-server request');
    });
    server.on('error', (err: NodeJS.ErrnoException) => {
      if (this.server !== server) return;
      this.server = null;
      this.listeningPort = undefined;
      if (
        err.code === 'EADDRINUSE' &&
        !fallback &&
        this.agentRoutes &&
        this.config.agent_bus?.enabled
      ) {
        log.warn(
          `[ControlServer] port ${port} in use — starting this window's agent bus on an available localhost port.`,
        );
        this.listenOn(0, true);
        this.scheduleReclaim();
      } else if (err.code === 'EADDRINUSE') {
        const retrySeconds = this.reclaimIntervalMs / 1000;
        log.warn(`[ControlServer] port ${port} in use — retrying every ${retrySeconds}s.`);
        if (!fallback) this.scheduleReclaim();
      } else {
        log.error(`[ControlServer] ${err.message}`);
      }
    });
    // 127.0.0.1 only — never expose beyond localhost.
    server.listen(port, '127.0.0.1', () => {
      if (this.server !== server) return;
      this.onBound(server, fallback);
    });
    this.server = server;
  }

  /** Everything a listener does once it has bound: record the port, hand the
   *  URL to agentRoutes, and publish the discovery record (a fallback listener
   *  publishes nothing, so consumers keep finding the window that owns the port). */
  private onBound(server: http.Server, fallback: boolean): void {
    const address = server.address();
    if (!address || typeof address === 'string') return;
    this.listeningPort = address.port;
    const url = `http://127.0.0.1:${address.port}`;
    log.info(`[ControlServer] listening on ${url}`);
    this.agentRoutes?.onListening(url);
    try {
      if (!fallback)
        this.registry?.publish({
          url,
          pid: process.pid,
          startedAt: new Date().toISOString(),
          version: this.version,
          token: this.controlToken,
        });
      if (this.registry && !fallback)
        log.info(`[ControlServer] published discovery record for ${url}`);
    } catch (err) {
      log.error('[ControlServer] failed to publish discovery record', err);
    }
  }

  private scheduleReclaim(): void {
    this.stopReclaim ??= startPortReclaim({
      port: this.port,
      intervalMs: this.reclaimIntervalMs,
      createServer: () =>
        http.createServer((req, res) =>
          logDetachedRejection(this.handle(req, res), 'backend: serve a control-server request'),
        ),
      onBound: (server) => this.adoptReclaimed(server),
    });
  }

  /** Adopt the listener that won the configured port: it replaces the fallback
   *  (or absent) listener and publishes the discovery record, which overwrites
   *  a record left by a dead window. */
  private adoptReclaimed(server: http.Server): void {
    this.stopReclaim = undefined;
    const previous = this.server;
    this.server = server;
    previous?.close();
    server.on('error', (err: NodeJS.ErrnoException) => log.error(`[ControlServer] ${err.message}`));
    log.info(`[ControlServer] took back port ${this.port}`);
    this.onBound(server, false);
  }

  dispose(): void {
    this.stopReclaim?.();
    this.stopReclaim = undefined;
    this.server?.close();
    this.server = null;
    this.listeningPort = undefined;
    this.agentRoutes?.dispose();
    try {
      this.registry?.removeIfOwned(process.pid);
    } catch (err) {
      log.error('[ControlServer] failed to remove discovery record', err);
    }
  }

  // ── public API for in-process callers (command palette) ─────────────────────

  /** Ensure a model is loaded + warm; same result shape as POST /ensure. */
  ensureModel(model: string): Promise<EnsureResult> {
    return this.serialize(() => ensureModelLoaded(this.lifecycleContext(), model));
  }

  /** Release one hold on a model (mirror of POST /release). Serialized so it
   *  cannot interleave with an in-flight /ensure mid-`holds` mutation. Throws
   *  `AmbiguousModelError` when a fuzzy name matches more than one model —
   *  callers must never guess between candidates. */
  releaseHold(model: string): Promise<boolean> {
    return this.serialize(async () => {
      const resolved = this.resolveBase(model);
      if (!('name' in resolved)) {
        // The ambiguity refusal is the only EnsureResult body that carries
        // `candidates` — the success body has none, so the key proves the branch.
        const body = resolved.body;
        const candidates = 'candidates' in body ? body.candidates : undefined;
        throw new AmbiguousModelError(model, candidates ?? []);
      }
      return releaseHold(this.lifecycleContext(), resolved.name);
    });
  }

  /**
   * Eager teardown of one model — the path `POST /unload` takes, exposed so
   * in-extension callers (the media tools) reach the same lifecycle instead of
   * POSTing to a port: holds and a chat turn in use are refused, and `stop: true`
   * also stops a managed engine's own process. Runs on this server's own chain, so
   * capacity and eviction decisions stay atomic across every holder of these maps.
   */
  async unloadModel(model: string, stop: unknown = false): Promise<UnloadModelResult> {
    return this.serialize(() => unloadModel(this.lifecycleContext(), model, stop));
  }

  status(): ControlStatus {
    const catalog = this.modelCatalog();
    return {
      listening: this.server !== null,
      port: this.listeningPort ?? this.port,
      ...catalog,
    };
  }

  /** The bearer token this instance demands on the model routes and publishes
   *  in the discovery record. Tests read it here; consumers read the record. */
  get token(): string {
    return this.controlToken;
  }

  // ── request routing ─────────────────────────────────────────────────────────

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const method = req.method ?? 'GET';
      const path = (req.url ?? '/').split('?')[0];

      // Every route, /agent/* included: refuse a Host that is not this exact
      // loopback listener (DNS rebinding), then a browser request — an Origin
      // header, or a Sec-Fetch-Site that is present and not "none". A plain
      // non-browser client (curl, forge.sh, another extension) sends neither.
      if (!loopbackHostAllowed(req.headers.host, this.listeningPort ?? this.port)) {
        return sendJson(res, 403, { error: 'forbidden host' });
      }
      const secFetchSite = req.headers['sec-fetch-site'];
      if (
        originRefused(req.headers.origin) ||
        (secFetchSite !== undefined && secFetchSite !== 'none')
      ) {
        return sendJson(res, 403, { error: 'browser requests are refused' });
      }

      if (path.startsWith('/agent/')) {
        if (!this.agentRoutes)
          return sendJson(res, 404, { error: `no route for ${method} ${path}` });
        return await this.agentRoutes.handle(req, res);
      }
      if (method === 'GET' && path === '/healthz') {
        return sendJson(res, 200, { ok: true });
      }
      // The six model routes demand the control token.
      if (
        MODEL_ROUTES.has(path) &&
        !bearerTokenMatches(req.headers.authorization, this.controlToken)
      ) {
        return sendJson(res, 401, { error: MISSING_TOKEN_ERROR });
      }
      // Model POSTs must be application/json — a forced CORS preflight a
      // cross-origin page cannot complete. /agent/* is exempt: forge.sh posts
      // text/plain and form-urlencoded and must keep working.
      if (
        method === 'POST' &&
        MODEL_POST_ROUTES.has(path) &&
        !isJsonContentType(req.headers['content-type'])
      ) {
        return sendJson(res, 415, { error: 'Content-Type must be application/json' });
      }
      return await this.dispatchControlRoute(req, res, method, path);
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async dispatchControlRoute(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    path: string,
  ): Promise<void> {
    if (method === 'GET' && path === '/stats') {
      return sendJson(res, 200, this.stats.build());
    }
    if (method === 'GET' && path === '/models') {
      const catalog = this.modelCatalog();
      if (new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('fresh') === '1') {
        await addReachability(catalog, this.config, this.probeReachable);
      }
      return sendJson(res, 200, catalog);
    }
    if (method === 'POST' && path === '/ensure') {
      const model = requireModel(await readJson(req));
      if (!model) return sendJson(res, 400, { error: 'model is required' });
      const result = await this.serialize(() => ensureModelLoaded(this.lifecycleContext(), model));
      return sendJson(res, result.status, result.body);
    }
    if (method === 'POST' && path === '/release') {
      const model = requireModel(await readJson(req));
      if (!model) return sendJson(res, 400, { error: 'model is required' });
      const resolved = this.resolveBase(model);
      if (!('name' in resolved)) return sendJson(res, resolved.status, resolved.body);
      const released = await this.serialize(async () =>
        releaseHold(this.lifecycleContext(), resolved.name),
      );
      return sendJson(res, 200, { released });
    }
    if (method === 'POST' && path === '/unload') {
      const body = await readJson(req);
      const model = requireModel(body);
      if (!model) return sendJson(res, 400, { error: 'model is required' });
      const result = await this.unloadModel(model, body['stop']);
      return sendJson(res, result.status, result.body);
    }
    if (method === 'POST' && path === '/chat') {
      // Not serialized: /chat neither loads nor evicts a local backend, so it
      // must run concurrently rather than block behind /ensure or /release.
      const { status, body } = await handleChat(
        this.chatProxy,
        await readJson(req, CHAT_BODY_BYTES),
      );
      return sendJson(res, status, body);
    }
    return sendJson(res, 404, { error: `no route for ${method} ${path}` });
  }

  private modelCatalog(): Pick<ControlStatus, 'contractVersion' | 'catalogVersion' | 'models'> {
    return buildControlModelCatalog({
      config: this.config,
      pool: this.pool,
      holds: this.holds,
      loadingModels: this.loadingModels,
      lastAcquiredAt: this.lastAcquiredAt,
      evictionGraceMs: this.evictionGraceMs,
      chatAvailable: this.chatProxy !== undefined,
    });
  }

  /** Normalize a control-API model id to the base model name: aliases expand and
   *  a trailing @profile is stripped (profiles are request-time only, F6). */
  private baseName(model: string): string {
    return splitModelProfile(expandAlias(this.config, model)).base;
  }

  /** Resolve aliases and profiles before fuzzy matching; ambiguity is a 400 and unknown names reach route 404s. */
  private resolveBase(requested: string): { name: string } | EnsureResult {
    const base = this.baseName(requested);
    if (this.config.models.some((m) => m.name === base)) return { name: base };
    try {
      return { name: resolveModelName(this.config, base) };
    } catch (err) {
      if (err instanceof AmbiguousModelError) {
        return { status: 400, body: { error: err.message, candidates: err.candidates } };
      }
      return { name: base };
    }
  }

  /**
   * The lifecycle state, exposed for the model starter (`ModelStarterEnsure`). The maps are
   * shared BY DESIGN: one `holds` ref count, one `loadingModels` set and one `resolveBase`
   * for :8799 and :8798, so a remote ensure cannot double-load what this server is already
   * loading, and a hold taken over :8798 is visible to a `POST /unload` over :8799.
   * `serialize` is this server's own chain, so a starter ensure is atomic with every other
   * consumer's. No routes are added to :8799 by this.
   */
  lifecycleContext(): ModelLifecycleContext {
    return {
      config: this.config,
      pool: this.pool,
      holds: this.holds,
      loadingModels: this.loadingModels,
      lastAcquiredAt: this.lastAcquiredAt,
      probe: this.probe,
      probeReachable: this.probeReachable,
      readinessTimeoutMs: this.readinessTimeoutMs,
      readinessIntervalMs: this.readinessIntervalMs,
      evictionGraceMs: this.evictionGraceMs,
      resolveBase: (requested) => this.resolveBase(requested),
      serialize: <T>(fn: () => Promise<T>) => this.serialize(fn),
    };
  }

  // ── helpers ─────────────────────────────────────────────────────────────────

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
