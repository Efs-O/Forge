import type * as http from 'http';
import { bridgeSurface } from '../agentMesh/bridge/agentBridgeRegistry';
import { BridgeError } from '../agentMesh/bridge/agentBridgeProtocol';
import { MAX_INBOUND_CHARS } from '../agentMesh/bus/busContent';
import { sendJson, sendText, bearerTokenMatches } from './controlHttp';
import { formatWhoText } from './agentWhoText';
import { handleAgentSessionsRoute } from './agentSessionsRoute';
import { handleAgentFileRoute } from './agentFileRoute';
import { handleVerdictAck, handleVerdictRead } from './agentVerdictRoute';
import { handleAgentExchange } from './agentExchangeRoute';
import { handleAgentReplyRoute } from './agentReplyRoute';
import { handleAgentChatReadRoute } from './agentChatReadRoute';
import { isKnownAgentRoute } from './agentKnownRoutes';
import {
  AgentRouteHttpError as HttpError,
  readAgentRouteFields as readFields,
  requireText,
} from './agentRouteFields';
import { parseAgentMessageOptions, parseOriginConversation } from './agentMessageOptions';
import { getLogger } from '../util/logger';
import { dispatchAgentRelay } from './agentRelayDispatch';
import { handleDirectSendRoute } from './agentDirectSendRoute';
import { isClaudeSessionId } from '../agentMesh/bus/claudeReopen';
import { handleAgentRemoteSessionRoute } from './agentRemoteSessionRoute';
import { handleAgentNotifyRoute } from './agentNotifyRoute';
import { AgentWindowEndpointRegistry } from './agentWindowEndpointRegistry';
import { cwdMatch } from './agentCwdMatch';
import { sendForgeInboundMessage } from './agentForgeSendRoute';
import { handleAgentBoardRoute } from './agentBoardRoute';
import type { AgentRoutesDeps } from './agentRoutesDeps';
import {
  parseAgentSender,
  parseOptionalAgentSender,
  validateBusSenderName,
} from './agentSenderParsing';
import { noticesForSender, sendJsonWithWaitingVerdicts } from './agentWaitingVerdicts';

const log = getLogger();

/** A route reaches its handler here only because `isKnownAgentRoute` proved its
 *  dependency is wired (`agentKnownRoutes.ts` gates each route on exactly that).
 *  Reading the dep through this turns that proof into a value the compiler sees,
 *  and names the wiring fault if the gate and the handler ever disagree. */
function wiredDep<T>(dep: T | undefined, name: string): T {
  if (dep === undefined) throw new Error(`${name} is not wired`);
  return dep;
}

export class AgentRoutes {
  readonly token: string;
  readonly windowId: string;
  private readonly endpoints: AgentWindowEndpointRegistry;

  constructor(private readonly deps: AgentRoutesDeps) {
    this.endpoints = new AgentWindowEndpointRegistry(
      deps.paths,
      () => deps.isFocused?.() ?? true,
      deps.token,
      deps.windowId,
    );
    this.token = this.endpoints.token;
    this.windowId = this.endpoints.windowId;
  }

  onListening(url: string): void {
    this.endpoints.onListening(url);
  }

  setEnabled(on: boolean): void {
    this.endpoints.setEnabled(on);
  }

  /** Reclaim the client endpoint when this VS Code window gains focus. */
  claim(): void {
    this.endpoints.claim();
  }

  dispose(): void {
    this.endpoints.dispose();
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const route = url.pathname;
    const known = isKnownAgentRoute(route, this.deps);
    if (!this.endpoints.isEnabled() || !known) {
      return sendJson(res, 404, { error: `no route for ${req.method ?? 'GET'} ${route}` });
    }
    if (!this.authorized(req.headers.authorization)) {
      return sendJson(res, 401, {
        error:
          'missing or stale token: read it from endpoint.json (it changes when Forge restarts)',
      });
    }
    if (route.startsWith('/agent/peer/')) {
      return this.handlePeerRoute(req, res, url, route);
    }
    if (route === '/agent/holds-link') {
      return this.handleHoldsLinkRoute(req, res, url);
    }
    // §11: the one GET route. Read-only: it returns the participant projection
    // and touches no other route's state.
    if (route === '/agent/who') {
      return this.handleWhoRoute(req, res, url);
    }
    if (route === '/agent/sessions') {
      return handleAgentSessionsRoute(req, res, url, this.deps);
    }
    if (route === '/agent/board/read' || route === '/agent/board/wait-poll') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'GET only' });
      const fields: Record<string, unknown> = Object.fromEntries(url.searchParams);
      fields['sender'] = { kind: fields['kind'], sessionId: fields['sessionId'] };
      return handleAgentBoardRoute(req, res, route, fields, this.deps);
    }
    if (
      route === '/agent/status' ||
      route === '/agent/view' ||
      route === '/agent/chats' ||
      route === '/agent/peer-view'
    ) {
      return handleAgentChatReadRoute(req, res, url, route, this.deps, this.windowId);
    }
    if (route === '/agent/read-verdict') {
      return handleVerdictRead(req, res, url, this.deps);
    }
    if (route === '/agent/exchange') return handleAgentExchange(req, res, url, this.deps.paths());
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    return this.handlePostRoute(req, res, url, route);
  }

  private async handlePeerRoute(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    route: string,
  ): Promise<void> {
    const expected =
      route === '/agent/peer/who' || route === '/agent/peer/verdict' ? 'GET' : 'POST';
    if (req.method !== expected) return sendJson(res, 405, { error: `${expected} only` });
    try {
      const fields =
        req.method === 'GET' ? Object.fromEntries(url.searchParams) : await readFields(req, url);
      let sender: import('../agentMesh/links/chatAgentLinks').AgentSender | undefined;
      if (route !== '/agent/peer/who') {
        sender = parseAgentSender({ kind: fields['kind'], sessionId: fields['sessionId'] });
        const valid = this.deps.validateAgentSender?.(sender);
        if (!valid?.ok) {
          throw new HttpError(
            403,
            valid && !valid.ok ? valid.error : 'Local agent identity validation is unavailable.',
          );
        }
      }
      delete fields['kind'];
      delete fields['sessionId'];
      const surface = bridgeSurface();
      if (!surface) throw new HttpError(403, 'Local agent bridge is unavailable.');
      const result = await surface.local(`${expected} ${route}`, fields, sender);
      return sendJson(res, route === '/agent/peer/send' ? 202 : 200, result);
    } catch (error) {
      const status =
        error instanceof BridgeError || error instanceof HttpError ? error.status : 400;
      return sendJson(res, status, {
        error: error instanceof Error ? error.message : 'Bridge local request failed.',
      });
    }
  }

  private handleHoldsLinkRoute(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): void {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'GET only' });
    try {
      const sender = parseAgentSender({
        kind: url.searchParams.get('kind'),
        sessionId: url.searchParams.get('sessionId'),
      });
      const rawConversationId = url.searchParams.get('conversation_id');
      const conversationId =
        rawConversationId === null
          ? undefined
          : parseAgentMessageOptions({ conversation_id: rawConversationId }).conversationId;
      if (rawConversationId !== null && conversationId === undefined) {
        throw new HttpError(400, 'conversation_id is required: name the chat by its id');
      }
      return sendJson(res, 200, {
        holdsLink: this.deps.holdsLink?.(sender) === true,
        cwdMatch: cwdMatch(this.deps.workspaceRoot, url.searchParams.get('cwd')),
        ...(conversationId === undefined
          ? {}
          : {
              holdsChat: this.deps.holdsChat?.(conversationId) === true,
              closedChat: this.deps.chatClosed?.(conversationId) === true,
            }),
      });
    } catch (error) {
      if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message });
      throw error;
    }
  }

  private async handleWhoRoute(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<void> {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'GET only' });
    const participants = await this.deps.who?.();
    if (url.searchParams.get('format') === 'text') {
      return sendText(res, 200, formatWhoText(participants));
    }
    return sendJson(res, 200, { participants });
  }

  private async handlePostRoute(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    route: string,
  ): Promise<void> {
    try {
      const fields = await readFields(req, url);
      if (route === '/agent/board/post') {
        return handleAgentBoardRoute(req, res, route, fields, this.deps);
      }
      bridgeSurface()?.assertOwnerAction(parseOptionalAgentSender(fields['sender']), route);
      return await this.dispatchPostRoute(res, url, route, fields);
    } catch (err) {
      if (err instanceof HttpError || err instanceof BridgeError) {
        return sendJson(res, err.status, { error: err.message });
      }
      throw err;
    }
  }

  private async dispatchPostRoute(
    res: http.ServerResponse,
    url: URL,
    route: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    if (route === '/agent/ack-verdict') {
      return handleVerdictAck(res, url, fields, this.deps);
    }
    if (route === '/agent/send-file') {
      return await this.handleSendFileRoute(res, url, fields);
    }
    if (route === '/agent/remote-ask' || route === '/agent/remote-notify') {
      return await this.handleRemoteSessionPost(res, route, fields);
    }
    if (route === '/agent/reply') {
      const result = handleAgentReplyRoute({ fields, paths: this.deps.paths() });
      return sendJson(res, result.status, result.body);
    }
    const { from, declaredSender } = await this.validatePostSender(fields, route);
    if (route === '/agent/notify') {
      const result = await handleAgentNotifyRoute(
        from,
        fields,
        wiredDep(this.deps.notifyOwner, 'notifyOwner'),
      );
      return sendText(res, result.status, result.text);
    }
    if (route === '/agent/cancel') return this.handleCancelRoute(res, from, fields);
    if (route === '/agent/stop') return await this.handleStopRoute(res, from, fields);
    if (route === '/agent/reload') return await this.handleReloadRoute(res, from, fields);
    const to = (typeof fields['to'] === 'string' ? fields['to'] : '').trim();
    if (fields['origin_conversation'] !== undefined && (!to || to.toLowerCase() === 'forge')) {
      throw new HttpError(
        400,
        'origin_conversation requires a relay recipient (to other than forge)',
      );
    }
    if (to && to.toLowerCase() !== 'forge') {
      return await this.handleRelayRoute(res, from, to, declaredSender, fields);
    }
    if (fields['to_session'] !== undefined) {
      const isSteer =
        (typeof fields['priority'] === 'string' ? fields['priority'] : '').trim().toLowerCase() ===
        'steer';
      return await handleDirectSendRoute(res, {
        to,
        toSession: fields['to_session'],
        declaredSender,
        isSteer,
        fields,
        deps: this.deps,
      });
    }
    // Awaited, not returned: a rejection has to reach the catch below, which
    // is what turns an `HttpError` into the status the sender reads.
    return await sendForgeInboundMessage(res, {
      fields,
      from,
      ...(declaredSender ? { sender: declaredSender } : {}),
      deps: this.deps,
    });
  }

  private async handleSendFileRoute(
    res: http.ServerResponse,
    url: URL,
    fields: Record<string, unknown>,
  ): Promise<void> {
    if (url.searchParams.size > 0) {
      throw new HttpError(400, 'send-file fields must be in the request body');
    }
    const { validateAgentSender, sendFile } = this.deps;
    if (!validateAgentSender || !sendFile) {
      return sendJson(res, 404, { error: 'no route for POST /agent/send-file' });
    }
    const result = await handleAgentFileRoute(fields, {
      validateSender: (from, sender) =>
        from === sender.kind
          ? validateAgentSender(sender)
          : { ok: false, error: 'sender kind must match from' },
      sendFile,
    });
    return sendJson(res, result.status, result.body);
  }

  private async handleRemoteSessionPost(
    res: http.ServerResponse,
    route: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    const result = await handleAgentRemoteSessionRoute(
      fields,
      route === '/agent/remote-ask' ? 'ask' : 'notify',
      { dispatch: wiredDep(this.deps.remoteSession, 'remoteSession') },
    );
    return result.kind === 'asked'
      ? sendText(res, 200, result.questionId)
      : sendJson(res, 200, { queued: true });
  }

  private async validatePostSender(
    fields: Record<string, unknown>,
    route: string,
  ): Promise<{
    from: string;
    declaredSender: ReturnType<typeof parseOptionalAgentSender>;
  }> {
    const from = (typeof fields['from'] === 'string' ? fields['from'] : '').trim();
    const name = validateBusSenderName(from);
    if (!name.ok) throw new HttpError(400, name.error);
    const declaredSender = parseOptionalAgentSender(fields['sender']);
    bridgeSurface()?.assertOwnerAction(declaredSender, route);
    if (declaredSender && declaredSender.kind !== from) {
      throw new HttpError(400, 'sender.kind must match from');
    }
    // M6/§4: an unknown or forged sender is rejected with the live list.
    const sender = declaredSender ? undefined : await this.deps.validateFrom?.(from);
    if (sender && !sender.ok) throw new HttpError(400, sender.error);
    return { from, declaredSender };
  }

  private handleCancelRoute(
    res: http.ServerResponse,
    from: string,
    fields: Record<string, unknown>,
  ): void {
    const id = (typeof fields['id'] === 'string' ? fields['id'] : '').trim();
    if (!id) throw new HttpError(400, 'id is required: a queued message id, or all');
    const cancelled = this.deps.inbox.cancel(from, id);
    if (cancelled === 0) {
      throw new HttpError(
        404,
        id === 'all'
          ? `no queued messages from "${from}"`
          : `no queued message ${id} from "${from}": unknown, already started, or not yours`,
      );
    }
    return sendJson(res, 200, { cancelled });
  }

  private async handleStopRoute(
    res: http.ServerResponse,
    from: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    const stopForge = wiredDep(this.deps.stopForge, 'stopForge');
    const options = parseAgentMessageOptions({ conversation_id: fields['conversation_id'] });
    const result = await stopForge(from, options.conversationId);
    return result.ok
      ? sendJson(res, 200, {
          stopped: true,
          conversationId: result.conversationId,
          title: result.title,
        })
      : sendJson(res, result.status, { error: result.error });
  }

  private async handleReloadRoute(
    res: http.ServerResponse,
    from: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    const rawConversationId = fields['conversation_id'];
    if (typeof rawConversationId !== 'string') {
      throw new HttpError(400, 'conversation_id is required: name the chat by its id');
    }
    const options = parseAgentMessageOptions({ conversation_id: rawConversationId });
    if (options.conversationId === undefined) {
      throw new HttpError(400, 'conversation_id is required: name the chat by its id');
    }
    const rawForce = fields['force'];
    if (rawForce !== undefined && rawForce !== 'true') {
      throw new HttpError(400, 'force must be true when supplied');
    }
    const rawClaudeSessionId = fields['reopen_claude_session'];
    if (rawClaudeSessionId !== undefined && !isClaudeSessionId(rawClaudeSessionId)) {
      throw new HttpError(400, 'reopen_claude_session must be a Claude Code session id (a UUID)');
    }
    const prepareReload = wiredDep(this.deps.prepareReload, 'prepareReload');
    const result = await prepareReload(from, options.conversationId, rawForce === 'true');
    if (!result.ok) return sendText(res, result.status, result.error);
    if (rawClaudeSessionId !== undefined) {
      const remembered = await this.persistClaudeReopen(res, rawClaudeSessionId);
      if (!remembered) return;
    }
    const message = rawClaudeSessionId
      ? `Reloading the window for "${result.workspaceFolderName}". Claude session ${rawClaudeSessionId} reopens there after the reload; it stays idle until a message wakes it. Run who or status in a few seconds to see it back.`
      : `Reloading the window for "${result.workspaceFolderName}". ` +
        'Run who or status in a few seconds to see it back.';
    // Read the dep before the response finishes: a wiring fault then answers
    // 400 inside this request instead of throwing inside a `finish` listener.
    const reloadWindow = wiredDep(this.deps.reloadWindow, 'reloadWindow');
    res.once('finish', () => {
      void reloadWindow().catch((error: unknown) => {
        log.error(`[agentRoutes] window reload failed: ${String(error)}`);
      });
    });
    return sendText(res, 200, message);
  }

  private async persistClaudeReopen(
    res: http.ServerResponse,
    rawClaudeSessionId: string,
  ): Promise<boolean> {
    try {
      if (!this.deps.rememberClaudeReopen) {
        throw new Error('rememberClaudeReopen is not wired');
      }
      await this.deps.rememberClaudeReopen(rawClaudeSessionId);
      return true;
    } catch (error) {
      log.error('[agentRoutes] Could not persist the pending Claude reopen request', error);
      sendText(
        res,
        500,
        `Could not remember Claude Code session ${rawClaudeSessionId} for reload.`,
      );
      return false;
    }
  }

  private async handleRelayRoute(
    res: http.ServerResponse,
    from: string,
    to: string,
    declaredSender: ReturnType<typeof parseOptionalAgentSender>,
    fields: Record<string, unknown>,
  ): Promise<void> {
    // M6: an inbound message addressed to another agent (to != forge) is
    // relayed by the host through the recipient's adapter, with zero Forge
    // model turns. The model never decides whether to relay. A non-Forge `to`
    // with no relay installed is rejected, not silently delivered to the
    // Forge inbox (which would treat a message meant for another agent as a
    // prompt for itself).
    if (fields['conversation_id'] !== undefined || fields['to_running'] !== undefined) {
      throw new HttpError(400, 'Forge chat targeting requires to=forge');
    }
    const text = requireText(fields, MAX_INBOUND_CHARS);
    // F-06: a `priority=steer` message interrupts the recipient's active
    // turn and runs the steer next, instead of queuing behind it.
    const isSteer =
      (typeof fields['priority'] === 'string' ? fields['priority'] : '').trim().toLowerCase() ===
      'steer';
    if (fields['to_session'] !== undefined) {
      return await handleDirectSendRoute(res, {
        to,
        toSession: fields['to_session'],
        declaredSender,
        isSteer,
        fields,
        deps: this.deps,
      });
    }
    if (isSteer && fields['origin_conversation'] !== undefined) {
      throw new HttpError(400, 'origin_conversation is only valid for relay sends');
    }
    const relayOrigin = isSteer ? undefined : parseOriginConversation(fields);
    const result = await dispatchAgentRelay({
      ...(declaredSender ? { sender: declaredSender } : {}),
      from,
      to,
      text,
      isSteer,
      ...(relayOrigin ? { originConversation: relayOrigin } : {}),
      ...(fields['collect'] === true ? { collect: true } : {}),
      deps: this.deps,
    });
    if (!result.ok) throw new HttpError(400, result.error);
    return sendJsonWithWaitingVerdicts(
      res,
      202,
      {
        relayed: true,
        ...(result.exchangeId ? { exchangeId: result.exchangeId } : {}),
        ...(!isSteer
          ? {
              message:
                `Sent as exchange ${result.exchangeId}. The verdict wakes the sending Forge chat ` +
                'when it is open (when the send came from a Forge chat). Use `wait` and then ' +
                '`read-verdict` for the full response.',
            }
          : {}),
        ...(result.deliveredTo ? { delivered_to: result.deliveredTo } : {}),
        ...(result.note ? { note: result.note } : {}),
      },
      noticesForSender(this.deps.waitingVerdicts, declaredSender?.sessionId),
    );
  }

  private authorized(header: string | undefined): boolean {
    return bearerTokenMatches(header, this.token);
  }
}
