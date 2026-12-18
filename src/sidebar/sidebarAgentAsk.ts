import { randomUUID } from 'crypto';
import {
  agentTargetCatalog,
  agentTargetIdentity,
  findInStore,
  formatRediscoveryMiss,
  rediscoverTarget,
  type RecordedSessionLike,
} from '../agentMesh/links/agentTargets';
import { listSessions } from '../agentMesh/links/chatAgentSessions';
import type { CheckpointStack } from '../checkpoint/CheckpointStack';
import { AgentLinksConfigSchema } from '../config/agentBusSchema';
import type { ForgeConfig } from '../config/types';
import {
  makeAskAgentHandler,
  type AskAgentRequest,
  type AskAgentResult,
} from '../agentMesh/links/askAgentService';
import { makeAskAgentRuntime } from '../agentMesh/links/askAgentRuntime';
import { get } from '../agentMesh/links/chatAgentLinks';
import { findSession } from '../agentMesh/links/chatAgentSessions';
import {
  renderAskAgentResult,
  renderAskQueued,
  renderAskReplyMessage,
  renderAskStarted,
  renderAskStillPending,
  type AskStartedTarget,
} from '../agentMesh/links/askAgentResult';
import {
  addPendingAgentAsk,
  BACKGROUND_ASK_LIMIT_MS,
  cancelPendingAgentAsks,
  formatAskAge,
  newExchangeId,
  pendingAgentAsksForAgent,
  removePendingAgentAsk,
  type PendingAgentAsk,
  type StartAgentAsk,
} from '../agentMesh/links/pendingAgentAsks';
import type { AgentLink } from '../agentMesh/links/chatAgentLinks';
import { logger } from '../util/logger';
import type { ChatMessageDelivery } from './backgroundExitNotice';
import { findConversation, type SidebarRuntime } from './conversation/sessionTypes';
import { logDetachedRejection } from '../util/detachedPromise';

/** What the sidebar's agent-ask service is built from: config, the live chats,
 *  the checkpoint stack it wraps each ask in, and the two routes a reply can
 *  take back to a chat. */
export interface SidebarAgentAskOptions {
  getConfig: () => ForgeConfig;
  getSidebar: () => SidebarRuntime;
  checkpoints: CheckpointStack;
  workspaceRoot?: string;
  persist(): void;
  /** Re-posts the tab projection after an ask-side persist, so a link change
   *  reaches the chat header at once. */
  postSessionSync?: () => void;
  /** Pending asks pin their chat until the background reply settles. */
  onPendingChanged?: (conversationId: string) => void;
  /** The `message_chat` path: a tell when the chat is busy, else a visible turn. */
  deliver: (text: string, conversationId: string) => Promise<ChatMessageDelivery>;
}

/** The ask handler: its runtime and the link config it reads. `waitLimitMs`
 *  bounds a background ask; a remote one keeps the default limits. */
function askHandlerFor(
  options: SidebarAgentAskOptions,
  waitLimitMs?: number,
): ReturnType<typeof makeAskAgentHandler> {
  return makeAskAgentHandler({
    getConfig: options.getConfig,
    runtime: makeAskAgentRuntime({
      getConfig: options.getConfig,
      ...(waitLimitMs ? { waitLimitMs } : {}),
    }),
    getLinkConfig: () => AgentLinksConfigSchema.parse(options.getConfig().agent_links),
    findInStore,
    ...(options.postSessionSync ? { postSessionSync: options.postSessionSync } : {}),
  });
}

/** Deliver a background ask's reply to the chat that asked. */
function deliverAgentAskReply(
  options: SidebarAgentAskOptions,
  entry: PendingAgentAsk,
  result: AskAgentResult,
): void {
  const where = `ask ${entry.exchangeId} in ${entry.conversationId}`;
  // Stop and close abort the ask; a reply then must not start a new turn.
  if (entry.controller.signal.aborted || result.status === 'cancelled') {
    logger.info(`[ask-agent] ${where} was cancelled; no reply delivered`);
    return;
  }
  // Open chats only: `findConversation` also matches archived ones.
  if (!options.getSidebar().conversations.some((c) => c.id === entry.conversationId)) {
    logger.info(`[ask-agent] dropped the reply to ${where}: the chat is no longer open`);
    return;
  }
  void options.deliver(renderAskReplyMessage(entry.exchangeId, result), entry.conversationId).then(
    (delivery) => {
      if (delivery.kind === 'refused')
        logger.warn(`[ask-agent] the reply to ${where} was refused: ${delivery.error}`);
    },
    (err: unknown) => logger.warn(`[ask-agent] the reply to ${where} failed: ${String(err)}`),
  );
}

/**
 * Run one ask: its checkpoint, its handler call, and the next ask this agent
 * was waiting behind. A queued entry reports as queued or started, never as the
 * answer, because the answer reaches the chat as a delivery later.
 */
function startedTargetFor(
  conversation: NonNullable<ReturnType<typeof findConversation>>,
  request: AskAgentRequest,
): AskStartedTarget | undefined {
  if (request.sessionId) {
    const recorded = findSession(conversation, request.agent, request.sessionId);
    return {
      sessionId: request.sessionId,
      ...(recorded?.title ? { title: recorded.title } : {}),
    };
  }
  if (request.targetId) return undefined;
  const linked = get(conversation, request.agent);
  return linked ? { sessionId: linked.sessionId, title: linked.title } : { startingNew: true };
}

async function runAgentAskEntry(
  options: SidebarAgentAskOptions,
  backgroundHandler: ReturnType<typeof makeAskAgentHandler>,
  entry: PendingAgentAsk,
  conversation: NonNullable<ReturnType<typeof findConversation>>,
  queued: boolean,
): Promise<string> {
  const startedTarget = startedTargetFor(conversation, entry.request);
  if (entry.controller.signal.aborted) {
    removePendingAgentAsk(entry);
    const next = pendingAgentAsksForAgent(entry.conversationId, entry.agent)[0];
    if (next)
      logDetachedRejection(
        runAgentAskEntry(options, backgroundHandler, next, conversation, true),
        'sidebar: run the next queued agent ask',
      );
    options.onPendingChanged?.(entry.conversationId);
    return renderAskAgentResult({
      agent: entry.agent,
      status: 'cancelled',
      finalText: '',
      sessionTitle: '',
      subject: '',
      live: false,
    });
  }
  // Starting now: from here the notice reports it as running, aged from its start.
  if (queued) {
    delete entry.queuedAfterExchangeId;
    entry.startedAt = Date.now();
  }
  let started = false;
  let markStarted!: () => void;
  const startedSignal = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const checkpoint = options.checkpoints.beginTurn(
    `agent-ask-${entry.exchangeId}`,
    entry.conversationId,
  );
  const run = (async (): Promise<AskAgentResult> => {
    try {
      return await backgroundHandler(entry.request, {
        conversation,
        checkpoint,
        signal: entry.controller.signal,
        workspaceRoot: conversation.workFolder ?? options.workspaceRoot ?? '',
        persistConversation: options.persist,
        onStarted: () => {
          started = true;
          markStarted();
        },
      });
    } catch (err) {
      return {
        agent: entry.agent,
        status: 'failed',
        finalText: '',
        sessionTitle: '',
        subject: '',
        live: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      options.checkpoints.commitTurn(checkpoint);
      removePendingAgentAsk(entry);
      options.onPendingChanged?.(entry.conversationId);
      options.persist();
    }
  })();
  logDetachedRejection(
    run.then((result) => {
      if (started || queued) deliverAgentAskReply(options, entry, result);
      const next = pendingAgentAsksForAgent(entry.conversationId, entry.agent)[0];
      if (next)
        logDetachedRejection(
          runAgentAskEntry(options, backgroundHandler, next, conversation, true),
          'sidebar: run the next queued agent ask',
        );
    }),
    'sidebar: deliver an agent-ask reply',
  );
  const early = await Promise.race([
    startedSignal.then(() => undefined),
    run.then((result) => (started ? undefined : result)),
  ]);
  return queued
    ? renderAskQueued(entry.agent, entry.exchangeId, entry.queuedAfterExchangeId ?? '')
    : early
      ? renderAskAgentResult(early)
      : renderAskStarted(entry.agent, entry.exchangeId, startedTarget);
}

async function resolveStartTargetIdentity(
  options: SidebarAgentAskOptions,
  conversationId: string,
  cwd: string,
  targetId: string,
  queuedRequest: AskAgentRequest,
  request: AskAgentRequest,
  recordedSessions: readonly RecordedSessionLike[],
): Promise<{ ok: true; targetIdentity: string } | { ok: false; error: string }> {
  try {
    const selected = agentTargetCatalog.pin(queuedRequest, conversationId, cwd, targetId);
    if (selected.agent !== request.agent)
      return {
        ok: false,
        error: 'Error: CLI target belongs to a different agent; nothing was sent.',
      };
    return { ok: true, targetIdentity: agentTargetIdentity(selected) };
  } catch (error) {
    const rediscovered = await rediscoverTarget(
      options.getConfig(),
      conversationId,
      cwd,
      targetId,
      request.agent,
      undefined,
      recordedSessions,
    );
    if (rediscovered.target) {
      const selected = agentTargetCatalog.pinTarget(
        queuedRequest,
        conversationId,
        cwd,
        rediscovered.target,
      );
      if (selected.agent !== request.agent)
        return {
          ok: false,
          error: 'Error: CLI target belongs to a different agent; nothing was sent.',
        };
      return { ok: true, targetIdentity: agentTargetIdentity(selected) };
    }
    const retired = agentTargetCatalog.findRetired(conversationId, cwd, targetId);
    if (retired) {
      if (retired.agent !== request.agent)
        return {
          ok: false,
          error: 'Error: CLI target belongs to a different agent; nothing was sent.',
        };
      return { ok: true, targetIdentity: agentTargetIdentity({ ...retired, targetId }) };
    }
    return { ok: false, error: `Error: ${formatRediscoveryMiss(error, rediscovered.errors)}` };
  }
}

/** Start an ask: pin the CLI target, refuse a duplicate of what is already
 *  running, then run it or queue it behind the agent's current ask. */
async function startAgentAsk(
  options: SidebarAgentAskOptions,
  backgroundHandler: ReturnType<typeof makeAskAgentHandler>,
  conversationId: string,
  request: AskAgentRequest,
): Promise<string> {
  const conversation = findConversation(options.getSidebar(), conversationId);
  if (!conversation) return 'Error: ask_agent: this chat is not available in this window.';
  const message = request.message.trim();
  const queuedRequest = { ...request, message };
  let targetIdentity: string | undefined;
  if (request.targetId) {
    const resolved = await resolveStartTargetIdentity(
      options,
      conversationId,
      conversation.workFolder ?? options.workspaceRoot ?? '',
      request.targetId,
      queuedRequest,
      request,
      listSessions(conversation),
    );
    if (!resolved.ok) return resolved.error;
    targetIdentity = resolved.targetIdentity;
  } else if (request.sessionId) {
    targetIdentity = agentTargetIdentity({
      targetId: '',
      agent: request.agent,
      kind: 'existing_session',
      cwd: conversation.workFolder ?? options.workspaceRoot ?? '',
      title: request.sessionId,
      sessionId: request.sessionId,
    });
  }
  const queue = pendingAgentAsksForAgent(conversationId, request.agent);
  const busy = queue.find(
    (entry) => entry.message === message && entry.targetIdentity === targetIdentity,
  );
  if (busy)
    return renderAskStillPending(
      request.agent,
      busy.exchangeId,
      formatAskAge(busy.startedAt, Date.now()),
    );
  const tail = queue[queue.length - 1];
  const entry: PendingAgentAsk = {
    exchangeId: newExchangeId(),
    conversationId,
    agent: request.agent,
    message,
    request: queuedRequest,
    ...(targetIdentity ? { targetIdentity } : {}),
    startedAt: Date.now(),
    controller: new AbortController(),
    ...(tail ? { queuedAfterExchangeId: tail.exchangeId } : {}),
  };
  addPendingAgentAsk(entry);
  options.onPendingChanged?.(conversationId);
  return tail
    ? renderAskQueued(request.agent, entry.exchangeId, tail.exchangeId)
    : runAgentAskEntry(options, backgroundHandler, entry, conversation, false);
}

export function createSidebarAgentAsk(options: SidebarAgentAskOptions) {
  const controllers = new Map<string, AbortController>();
  // The remote ask blocks its caller, so it keeps the default limits.
  const handler = askHandlerFor(options);
  const backgroundHandler = askHandlerFor(options, BACKGROUND_ASK_LIMIT_MS);

  const start: StartAgentAsk = (conversationId, request) =>
    startAgentAsk(options, backgroundHandler, conversationId, request);

  return {
    start,
    cancel: (conversationId: string) => {
      controllers.get(conversationId)?.abort();
      cancelPendingAgentAsks(conversationId);
    },
    async ask(
      conversationId: string,
      request: AskAgentRequest,
      signal: AbortSignal,
      onSessionLinked?: (link: AgentLink) => void,
      onAccepted?: (link: AgentLink) => void,
    ): Promise<AskAgentResult> {
      const conversation = findConversation(options.getSidebar(), conversationId);
      if (!conversation) throw new Error('The bound chat is not available in this window.');
      const controller = new AbortController();
      const abort = (): void => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      controllers.set(conversationId, controller);
      const checkpoint = options.checkpoints.beginTurn(
        `remote-agent-${randomUUID()}`,
        conversationId,
      );
      try {
        return await handler(request, {
          conversation,
          checkpoint,
          signal: controller.signal,
          workspaceRoot: conversation.workFolder ?? options.workspaceRoot ?? '',
          persistConversation: options.persist,
          ...(onSessionLinked ? { onSessionLinked } : {}),
          ...(onAccepted ? { onAccepted } : {}),
        });
      } finally {
        options.checkpoints.commitTurn(checkpoint);
        if (controllers.get(conversationId) === controller) controllers.delete(conversationId);
        signal.removeEventListener('abort', abort);
        options.persist();
      }
    },
  };
}
