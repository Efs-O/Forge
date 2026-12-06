import * as http from 'http';
import { randomUUID } from 'crypto';
import type * as vscode from 'vscode';
import { mergeGroupsIntoModel } from '../config/ConfigResolver';
import type { ForgeConfig, ModelConfig } from '../config/types';
import { normalizeOllamaEndpoint } from '../backend/OllamaAdapter';
import type { IBackendPool } from '../backend/poolTypes';
import { createTailnetListener, type TailnetListener } from '../backend/TailnetListener';
import { sendJson } from '../backend/httpJson';
import { getLogger } from '../util/logger';
import { isCloudProvider } from './CloudProviders';
import { resolveCloudRequestTarget } from './CloudRequestResolver';
import { forwardCloudRequest } from './CloudRelayForward';
import { isOllamaCloudModel } from './ModelRouteClassifier';
import { REMOTE_MEDIA_ROUTES } from '../media/remoteMediaContract';
import {
  createMediaRoutes,
  type MediaRouteHandler,
  type RemoteMediaPort,
} from '../media/remoteMediaRoutes';

/** The cloud relay's complete HTTP surface; changes are CI-locked. The four
 *  model routes and the five media routes the laptop reaches (`REMOTE_MEDIA_ROUTES`). */
export const CLOUD_RELAY_ROUTES = Object.freeze([
  'GET /v1/models',
  'POST /v1/chat/completions',
  'POST /api/chat',
  'POST /api/generate',
  ...REMOTE_MEDIA_ROUTES,
] as const);

/** The media routes are the only ones this server does not answer itself. */
type MediaRoute = (typeof REMOTE_MEDIA_ROUTES)[number];

function asMediaRoute(route: string): MediaRoute | undefined {
  return REMOTE_MEDIA_ROUTES.find((known) => known === route);
}

/** The address an `/api/chat` route may forward to: the model's own endpoint,
 *  and only when that route was asked for and the endpoint is loopback.
 *  Returning the address is what lets the caller both refuse and forward without
 *  re-deriving the route or asserting the config field. */
function loopbackOllamaEndpoint(route: string, endpoint: string | undefined): string | undefined {
  if (route !== 'POST /api/chat') return undefined;
  return endpoint && isLoopbackEndpoint(endpoint) ? endpoint : undefined;
}

const log = getLogger();

export interface CloudRelayWiring {
  applyConfig(): void;
  dispose(): void;
}

function isLoopbackEndpoint(endpoint: string): boolean {
  try {
    const host = new URL(endpoint).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

function logLocalRequest(
  route: string,
  model: string,
  status: number,
  startedAt: number,
  bytesIn: number,
  bytesOut: number,
): void {
  log.info(
    `[CloudRelay] id=${randomUUID()} route=${route} model=${model} status=${status} ` +
      `duration_ms=${Date.now() - startedAt} bytes_in=${bytesIn} bytes_out=${bytesOut}`,
  );
}

class CloudRelayServer implements CloudRelayWiring {
  private listener: TailnetListener | null = null;
  private activePort: number | undefined;
  private activeBodyCap: number | undefined;
  private readonly inFlight = new Set<AbortController>();
  private disposed = false;
  private readonly getMedia: () => RemoteMediaPort | undefined;

  private readonly mediaRoutes: Record<MediaRoute, MediaRouteHandler>;

  constructor(
    private readonly extensionContext: vscode.ExtensionContext,
    private readonly getConfig: () => ForgeConfig,
    /** The window's media job runner, when this window wires one. Absent means
     *  every media route answers 404: the kill switch, not a broken listener. */
    media: RemoteMediaPort | (() => RemoteMediaPort | undefined) | undefined,
    /** The window's pool: a relayed request to a managed external server
     *  (Strata) frees this machine's local models first, as any other request
     *  path does. Absent means the relay has no pool to free. */
    private readonly pool?: IBackendPool,
  ) {
    this.getMedia = typeof media === 'function' ? media : () => media;
    this.mediaRoutes = createMediaRoutes(this.getMedia);
  }

  private get media(): RemoteMediaPort | undefined {
    return this.getMedia();
  }

  applyConfig(): void {
    const relay = this.getConfig().cloud_relay;
    // Turning either switch off stops the render that is running, before the
    // listener is even considered: a disabled media block must not leave a
    // job holding the GPU.
    this.media?.applyConfig();
    if (this.disposed || !relay?.enabled) {
      this.stopListener();
      return;
    }
    const bodyCap = relay.max_body_mb * 1024 * 1024;
    if (this.listener && this.activePort === relay.port && this.activeBodyCap === bodyCap) return;
    this.stopListener();
    this.activePort = relay.port;
    this.activeBodyCap = bodyCap;
    this.listener = createTailnetListener({
      port: relay.port,
      routes: CLOUD_RELAY_ROUTES,
      maxBodyBytes: bodyCap,
      label: 'CloudRelay',
      requestTimeoutMs: 0,
      headersTimeoutMs: 60_000,
      log,
      originError: 'Origin header is not accepted by the cloud relay',
      onRejected: (route, status, startedAt, bytesIn) =>
        logLocalRequest(route, '-', status, startedAt, bytesIn, 0),
      onRequest: (req, res, route, body) => this.handle(req, res, route, body),
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopListener();
  }

  private stopListener(): void {
    for (const controller of this.inFlight) controller.abort();
    this.inFlight.clear();
    this.listener?.dispose();
    this.listener = null;
    this.activePort = undefined;
    this.activeBodyCap = undefined;
  }

  private async handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    const mediaRoute = asMediaRoute(route);
    if (mediaRoute) {
      // The media routes are answered by the job runner, and the jobs survive
      // this server restarting: a port or body-cap change rebuilds the
      // listener, never the queue.
      await this.mediaRoutes[mediaRoute](req, res, body);
      return;
    }
    const startedAt = Date.now();
    const bytesIn = Buffer.byteLength(JSON.stringify(body));
    if (route === 'GET /v1/models') {
      return this.handleModelsList(res, route, startedAt, bytesIn);
    }
    const resolved = this.resolveRequestedModel(res, route, body, startedAt, bytesIn);
    if (!resolved) return;
    const { name, model } = resolved;
    if (route === 'POST /api/generate') {
      return this.handleGenerateRoute(res, route, body, name, model, startedAt, bytesIn);
    }
    const isOllamaRoute = route === 'POST /api/chat';
    if (
      (isOllamaRoute && !isOllamaCloudModel(model)) ||
      (!isOllamaRoute && !this.isRelayModel(model))
    ) {
      return this.sendLoggedError(
        res,
        route,
        name,
        404,
        `model "${name}" is not valid for ${route}`,
        startedAt,
        bytesIn,
      );
    }
    // Past the 422 below the address is set, so `resolveTarget` can branch on it
    // instead of re-deriving the route and asserting the config field.
    const ollamaEndpoint = loopbackOllamaEndpoint(route, model.endpoint);
    if (isOllamaRoute && ollamaEndpoint === undefined) {
      return this.sendLoggedError(
        res,
        route,
        name,
        422,
        'desktop Ollama cloud endpoint must be loopback',
        startedAt,
        bytesIn,
      );
    }
    const controller = new AbortController();
    this.inFlight.add(controller);
    await forwardCloudRequest({
      req,
      res,
      body,
      model,
      route,
      upstreamPath: isOllamaRoute ? '/api/chat' : '/v1/chat/completions',
      resolveTarget: (targetModel) =>
        ollamaEndpoint !== undefined
          ? Promise.resolve({ baseUrl: normalizeOllamaEndpoint(ollamaEndpoint), apiKey: '' })
          : resolveCloudRequestTarget(
              targetModel,
              this.extensionContext.secrets,
              undefined,
              'chat',
              (m) => this.pool?.prepareExternal?.(m.name),
            ),
      shutdownSignal: controller.signal,
      logLine: (line) => log.info(line),
    });
    this.inFlight.delete(controller);
  }

  private sendLoggedError(
    res: http.ServerResponse,
    route: string,
    modelName: string,
    status: number,
    message: string,
    startedAt: number,
    bytesIn: number,
  ): void {
    const result = { error: { message } };
    const output = JSON.stringify(result);
    sendJson(res, status, result);
    logLocalRequest(route, modelName, status, startedAt, bytesIn, Buffer.byteLength(output));
  }

  private handleModelsList(
    res: http.ServerResponse,
    route: string,
    startedAt: number,
    bytesIn: number,
  ): void {
    const entries = this.allowlisted();
    const models = entries.flatMap(({ configured, model }) => {
      if (!this.isRelayModel(model)) return [];
      return [
        {
          id: configured.name,
          owned_by: 'forge-relay',
          kind: model.provider === 'ollama' ? 'ollama' : 'openai',
        },
      ];
    });
    const result = { object: 'list', data: models };
    const output = JSON.stringify(result);
    sendJson(res, 200, result);
    logLocalRequest(route, '-', 200, startedAt, bytesIn, Buffer.byteLength(output));
  }

  private resolveRequestedModel(
    res: http.ServerResponse,
    route: string,
    body: Record<string, unknown>,
    startedAt: number,
    bytesIn: number,
  ): { name: string; model: ModelConfig } | undefined {
    const name = typeof body.model === 'string' ? body.model : '';
    if (!name.trim()) {
      this.sendLoggedError(
        res,
        route,
        '-',
        400,
        'body.model must be a non-empty string',
        startedAt,
        bytesIn,
      );
      return undefined;
    }
    const model = this.findAllowedModel(name);
    if (!model) {
      const gone = this.noLongerOnDesktop(name);
      this.sendLoggedError(
        res,
        route,
        name || '-',
        404,
        `model "${name}" is not allowlisted by the desktop cloud relay` +
          (gone
            ? ` — "${name}" is no longer configured on the desktop: it is still ` +
              'listed in `cloud_relay.models`, but the model entry is gone.'
            : ''),
        startedAt,
        bytesIn,
      );
      return undefined;
    }
    return { name, model };
  }

  private handleGenerateRoute(
    res: http.ServerResponse,
    route: string,
    body: Record<string, unknown>,
    name: string,
    model: ModelConfig,
    startedAt: number,
    bytesIn: number,
  ): void {
    if (!isOllamaCloudModel(model) || Object.keys(body).length !== 2 || body.keep_alive !== 0) {
      this.sendLoggedError(
        res,
        route,
        name,
        400,
        'body must be exactly {model, keep_alive: 0} for an Ollama cloud model',
        startedAt,
        bytesIn,
      );
      return;
    }
    const result = { model: name, done: true };
    sendJson(res, 200, result);
    logLocalRequest(
      route,
      name,
      200,
      startedAt,
      bytesIn,
      Buffer.byteLength(JSON.stringify(result)),
    );
  }

  private allowlisted(): Array<{ configured: ModelConfig; model: ModelConfig }> {
    const config = this.getConfig();
    const allowed = config.cloud_relay?.models ?? [];
    return allowed.flatMap((name) => {
      const configured = config.models.find((entry) => entry.name === name);
      return configured ? [{ configured, model: mergeGroupsIntoModel(config, configured) }] : [];
    });
  }

  private findAllowedModel(name: string): ModelConfig | undefined {
    return this.allowlisted().find((entry) => entry.configured.name === name)?.model;
  }

  /** True when `name` is still in `cloud_relay.models` while its model entry is
   *  gone. That is the difference between "you may not ask for this" and "this
   *  no longer exists", and the laptop cannot tell them apart from here unless
   *  the relay says so — the allowlist is edited by hand and drifts whenever a
   *  model is deleted on the desktop. */
  private noLongerOnDesktop(name: string): boolean {
    const config = this.getConfig();
    return (
      (config.cloud_relay?.models ?? []).includes(name) &&
      !config.models.some((entry) => entry.name === name)
    );
  }

  private isRelayModel(model: ModelConfig): boolean {
    if (model.provider === 'ollama')
      return isOllamaCloudModel(model) && isLoopbackEndpoint(model.endpoint ?? '');
    return isCloudProvider(model.provider);
  }
}

/** Owns listener lifecycle at activation and on each accepted config reload. */
export function wireCloudRelay(
  extensionContext: vscode.ExtensionContext,
  getConfig: () => ForgeConfig,
  media?: RemoteMediaPort | (() => RemoteMediaPort | undefined),
  pool?: IBackendPool,
): CloudRelayWiring {
  const server = new CloudRelayServer(extensionContext, getConfig, media, pool);
  server.applyConfig();
  return server;
}
