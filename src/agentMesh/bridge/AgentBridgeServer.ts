import type * as http from 'http';
import { z } from 'zod';
import {
  createTailnetListener,
  type TailnetListener,
  type TailnetListenerLog,
} from '../../backend/TailnetListener';
import { bearerTokenMatches, readJson, sendJson } from '../../backend/httpJson';
import { validateBridgeControlPort, type AgentBridgeConfig } from '../../config/agentBridgeSchema';
import type { AgentBridgeDispatch } from './agentBridgeDispatch';
import type { AgentBridgeStore } from './agentBridgeStore';
import {
  BRIDGE_BODY_BYTES,
  BridgeAckSchema,
  BridgeAckedSchema,
  BridgeError,
  BridgeErrorSchema,
  BridgeId,
  BridgeVerdictSchema,
  BridgeWhoSchema,
  workspaceFor,
  type BridgePairing,
} from './agentBridgeProtocol';

const AGENT_BRIDGE_ROUTES = ['GET /who', 'POST /send'] as const;
export function bridgeDynamicRoute(method: string, path: string): boolean {
  const match = /^\/(verdict|ack)\/([^/]+)$/u.exec(path);
  return (
    !!match &&
    BridgeId.safeParse(match[2]).success &&
    ((match[1] === 'verdict' && method === 'GET') || (match[1] === 'ack' && method === 'POST'))
  );
}
export interface AgentBridgeServerOptions {
  config: AgentBridgeConfig;
  /** Actual control listener port, including any random-port fallback. */
  controlPort: number;
  pairing: BridgePairing;
  ownerWindowId: string;
  store: AgentBridgeStore;
  dispatch: AgentBridgeDispatch;
  targets(): Promise<z.infer<typeof BridgeWhoSchema>['targets']>;
  assertActive(): void;
  log: TailnetListenerLog;
  onBound?(bound: boolean): void;
}

/** Exactly four logical routes; NEVER an HTTP proxy to the local control server. */
export function createAgentBridgeServer(options: AgentBridgeServerOptions): TailnetListener {
  const { config, pairing } = options;
  if (!config.enabled || !config.machine || !config.workspace)
    throw new Error('Cannot bind disabled or unconfigured bridge.');
  validateBridgeControlPort(config, options.controlPort);
  if (workspaceFor(pairing, config.machine) !== config.workspace.id)
    throw new Error('Bridge pairing workspace differs from policy.');
  const common = {
    v: 1 as const,
    pair_id: pairing.pair_id,
    machine: config.machine,
    workspace_id: config.workspace.id,
  };
  const pending = new Set<AbortController>();
  const handle = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: string,
    body?: unknown,
  ): Promise<void> => {
    let accepted = false;
    try {
      options.assertActive();
      const url = validateBridgeRequest(req, pairing, route);
      if (route === 'GET /who') {
        const value = BridgeWhoSchema.parse({
          ...common,
          owner_window_id: options.ownerWindowId,
          targets: await options.targets(),
        });
        options.assertActive();
        return boundedJson(res, 200, value);
      }
      if (route === 'POST /send') {
        const controller = new AbortController();
        pending.add(controller);
        const close = (): void => controller.abort();
        res.once('close', close);
        try {
          const value = await options.dispatch.receive(body, controller.signal);
          accepted = true;
          options.assertActive();
          if (!res.destroyed) boundedJson(res, 202, value);
          return;
        } finally {
          res.removeListener('close', close);
          pending.delete(controller);
        }
      }
      const id = BridgeId.parse(url.pathname.split('/')[2]);
      if (route.startsWith('GET /verdict/')) {
        const raw = url.searchParams.get('offset') ?? '0';
        if (!/^\d+$/u.test(raw))
          throw new BridgeError(400, 'invalid_request', 'Invalid verdict offset.');
        const value = BridgeVerdictSchema.parse({
          ...common,
          ...options.store.page(id, Number(raw)),
        });
        options.assertActive();
        return boundedJson(res, 200, value);
      }
      const ack = BridgeAckSchema.parse(body ?? (await readJson(req, BRIDGE_BODY_BYTES)));
      options.store.acknowledge(id, ack.sha256);
      const value = BridgeAckedSchema.parse({ ...common, exchange_id: id, state: 'acked' });
      options.assertActive();
      return boundedJson(res, 200, value);
    } catch (error) {
      sendBridgeErrorResponse(res, route, body, accepted, options.store, error);
    }
  };
  const listener = createTailnetListener({
    port: config.port,
    routes: AGENT_BRIDGE_ROUTES,
    maxBodyBytes: BRIDGE_BODY_BYTES,
    label: 'AgentBridge',
    log: options.log,
    requestTimeoutMs: 10_000,
    headersTimeoutMs: 10_000,
    onRequest: handle,
    matchRaw: bridgeDynamicRoute,
    onRawRequest: (req, res, route) => handle(req, res, route),
    onListening: () => options.onBound?.(true),
    onClose: () => {
      for (const controller of pending) controller.abort();
      pending.clear();
      options.onBound?.(false);
    },
  });
  return listener;
}
function validateBridgeRequest(
  req: http.IncomingMessage,
  pairing: BridgePairing,
  route: string,
): URL {
  const rawAuth = req.rawHeaders.filter(
    (_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === 'authorization',
  );
  const rawPair = req.rawHeaders.filter(
    (_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === 'x-forge-pair-id',
  );
  if (
    rawAuth.length !== 1 ||
    rawPair.length !== 1 ||
    !/^Bearer\s+[A-Za-z0-9_-]{43}$/iu.test(req.headers.authorization ?? '') ||
    !bearerTokenMatches(req.headers.authorization, pairing.token) ||
    req.headers['x-forge-pair-id'] !== pairing.pair_id
  )
    throw new BridgeError(401, 'unauthorized', 'Bridge pairing authentication failed.');
  if (!req.url) throw new BridgeError(400, 'invalid_request', 'Missing bridge request URL.');
  const url = new URL(req.url, 'http://127.0.0.1');
  const keys = [...url.searchParams.keys()];
  if (
    keys.length &&
    !(route.startsWith('GET /verdict/') && keys.length === 1 && keys[0] === 'offset')
  )
    throw new BridgeError(400, 'invalid_request', 'Unexpected bridge query fields.');
  if (
    req.method === 'GET' &&
    (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) > 0)
  )
    throw new BridgeError(400, 'invalid_request', 'GET bridge routes do not accept a body.');
  return url;
}

function isPostSendAccepted(route: string, body: unknown, store: AgentBridgeStore): boolean {
  if (route !== 'POST /send' || !body || typeof body !== 'object') return false;
  const parsedId = z.object({ request_id: BridgeId }).safeParse(body);
  if (!parsedId.success) return false;
  try {
    return store.get(parsedId.data.request_id) !== undefined;
  } catch {
    return true;
  }
}

function sendBridgeErrorResponse(
  res: http.ServerResponse,
  route: string,
  body: unknown,
  accepted: boolean,
  store: AgentBridgeStore,
  error: unknown,
): void {
  if (res.destroyed || res.headersSent) return;
  // Acceptance survives any later generation/runtime failure. Never report a
  // preaccept refusal after the durable record exists, even when dispatch throws.
  const wasAccepted = accepted || isPostSendAccepted(route, body, store);
  const known = error instanceof BridgeError ? error : undefined;
  const status = known?.status ?? (error instanceof z.ZodError ? 400 : 500);
  const value = BridgeErrorSchema.parse({
    v: 1,
    accepted: wasAccepted || (known?.accepted ?? status === 500),
    error: {
      code: known?.code ?? (status === 400 ? 'invalid_request' : 'storage_error'),
      message:
        known?.message ??
        (status === 400
          ? 'Invalid bridge request.'
          : 'Bridge storage or runtime failed; outcome may be unknown.'),
    },
  });
  boundedJson(res, status, value);
}

function boundedJson(res: http.ServerResponse, status: number, value: unknown): void {
  if (Buffer.byteLength(JSON.stringify(value)) > BRIDGE_BODY_BYTES)
    throw new BridgeError(500, 'too_large', 'Bridge response exceeded 64 KiB.', true);
  sendJson(res, status, value);
}
