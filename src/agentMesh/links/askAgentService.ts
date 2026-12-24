import { randomUUID } from 'crypto';
import { errorMessage } from '../../util/describeError';
import { getLogger } from '../../util/logger';
import { askSelectedAgent } from './selectedAgentAsk';
import type { ForgeConfig } from '../../config/types';
import type { AgentLinksConfig } from '../../config/agentBusSchema';
import type { CheckpointSession } from '../../checkpoint/CheckpointStack';
import { snapshotWorkspaceBefore } from '../../cliAgents/WorkspaceCheckpoint';
import { DEFAULT_MAX_CLI_AGENTS } from '../../cliAgents/CliSessionRegistry';
import { unattendedCliRefusal } from '../../jobs/cliAgentGate';
import { validateRequest, type AskAgentRequest } from './askAgentRequest';
import { get, type AgentLink } from './chatAgentLinks';
import { structuredAskResult, type AskAgentResult } from './askAgentResult';
export { renderAskAgentResult } from './askAgentResult';
export type { AskAgentResult } from './askAgentResult';
import type { AskAgentRuntime } from './liveSessionDelivery';
// Shared transport contract, also used by relay and inbound reply delivery.
export { deliverAgentReply } from './liveSessionDelivery';
export type { AskAgentRunResult, AskAgentRuntime } from './liveSessionDelivery';
export type { AskAgentRequest } from './askAgentRequest';
import type { ConversationRuntime } from '../../sidebar/conversation/sessionTypes';
import { askLinkedAgent } from './askAgentSessionRoutes';
import { deliverExplicitSession, type FindInStore } from './explicitSessionDelivery';
import type { IdeIdleCheckDeps } from './antigravityIdeIdleCheck';

export interface AskAgentContext {
  conversation: ConversationRuntime;
  checkpoint: CheckpointSession;
  signal: AbortSignal;
  workspaceRoot: string;
  persistConversation(): void;
  onSessionLinked?(link: AgentLink): void;
  onAccepted?(link: AgentLink): void;
  /** The route accepted the ask: the message was really handed over (live
   *  send, headless spawn, panel, IDE chat). A route that refused — folder
   *  mismatch, missing session, missing transcript — never fires it, so the
   *  caller reports "Asked" only for a message that was really sent. */
  onStarted?(): void;
}

export interface AskAgentServiceOptions {
  getConfig: () => ForgeConfig;
  runtime: AskAgentRuntime;
  getLinkConfig: () => AgentLinksConfig;
  createSessionId?: () => string;
  maxConcurrent?: number;
  findInStore?: FindInStore;
  busRoot?: string;
  ideIdleDeps?: IdeIdleCheckDeps;
  /**
   * Re-posts the sidebar tab projection after every persist an ask performs,
   * so a link created, touched or dropped by an ask is visible in the chat
   * header at once. The inbound `say` path posts the same way
   * (sidebarFacadeWiring routeInboundAgent); hooking `link()`/`unlink()` in
   * chatAgentLinks instead would post twice for that path.
   */
  postSessionSync?: () => void;
}

// host-wide concurrency cap on running CLI asks, so two chats cannot both spawn one.
let activeAsks = 0;
const activeConversations = new Map<string, number>();

export function isAskAgentRunning(conversationId: string): boolean {
  return (activeConversations.get(conversationId) ?? 0) > 0;
}

/** Claim one slot against the host-wide CLI agent capacity cap. When
 *  `conversationId` is supplied, also marks that Forge chat as running. */
export function acquireAskSlot(maxConcurrent: number, conversationId?: string): boolean {
  if (activeAsks >= maxConcurrent) return false;
  activeAsks += 1;
  if (conversationId !== undefined) {
    activeConversations.set(conversationId, (activeConversations.get(conversationId) ?? 0) + 1);
  }
  return true;
}

/** Release one slot previously claimed with `acquireAskSlot`. */
export function releaseAskSlot(conversationId?: string): void {
  if (activeAsks > 0) activeAsks -= 1;
  if (conversationId === undefined) return;
  const remaining = (activeConversations.get(conversationId) ?? 1) - 1;
  if (remaining > 0) activeConversations.set(conversationId, remaining);
  else activeConversations.delete(conversationId);
}

/**
 * Finish the workspace capture of a finished ask. BL-076: this must never
 * replace the answer the agent already received. `finish()` throws when the
 * workspace changed while Forge was finalizing, and when a changed path is held
 * by an exclusive lock (antivirus, an Office or SQLite lock); either way the
 * recovery data stays on disk with no Undo entry, so the failure is logged and
 * reported in the notice instead of thrown where it would erase the answer.
 */
async function finishAskCapture(
  capture: Awaited<ReturnType<typeof snapshotWorkspaceBefore>> | undefined,
  result: AskAgentResult,
): Promise<AskAgentResult> {
  if (!capture) return result;
  try {
    await capture.finish();
    return result;
  } catch (error) {
    // Logged as well as reported: a cancelled ask reaches the chat as a fixed
    // line and a Telegram reply carries only finalText, so the notice alone
    // would leave the missing Undo record invisible.
    getLogger().warn(
      `ask_agent checkpoint finalize failed (${result.status}): ${errorMessage(error)}`,
    );
    return {
      ...result,
      notice: [
        result.notice,
        `Rollback coverage for this ask is incomplete, so there is no Undo entry for files it changed: ${errorMessage(error)}\n`,
      ]
        .filter(Boolean)
        .join('\n\n'),
    };
  }
}

function dispatchAskRequest(
  request: AskAgentRequest,
  context: AskAgentContext,
  options: AskAgentServiceOptions,
  createSessionId: () => string,
): Promise<AskAgentResult> {
  if (request.sessionId) {
    return deliverExplicitSession({
      request,
      sessionId: request.sessionId,
      context,
      options,
    });
  }
  return request.targetId
    ? askSelectedAgent(request, context, options)
    : askLinkedAgent(request, context, options, createSessionId);
}

/**
 * Wrap the incoming ask context once, at the entry: every ask-side mutation
 * (link, touch, unlink) already calls `persistConversation()` right after it,
 * so the wrapped persist posts the tab projection with no call-site edits.
 *
 * `onStarted` fires from the first `onAccepted`, not at validation: every route
 * fires acceptance when the message is really handed over (live send, headless
 * spawn, panel, IDE chat), and a route that refuses — folder mismatch, missing
 * session, missing transcript — never fires it. The caller's "Asked" reply and
 * the background delivery therefore wait for acceptance, so a refusal comes
 * back as the tool's own error result instead of a message never sent.
 */
function wrapAskContext(incoming: AskAgentContext, postSessionSync?: () => void): AskAgentContext {
  let started = false;
  return {
    ...incoming,
    persistConversation: postSessionSync
      ? () => {
          incoming.persistConversation();
          postSessionSync();
        }
      : incoming.persistConversation,
    onAccepted: (link: AgentLink): void => {
      if (!started) {
        started = true;
        incoming.onStarted?.();
      }
      incoming.onAccepted?.(link);
    },
  };
}

export function makeAskAgentHandler(options: AskAgentServiceOptions) {
  const createSessionId = options.createSessionId ?? randomUUID;
  const maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CLI_AGENTS;

  return async (raw: AskAgentRequest, incoming: AskAgentContext): Promise<AskAgentResult> => {
    const context = wrapAskContext(incoming, options.postSessionSync);
    const request = validateRequest(raw);
    if (!acquireAskSlot(maxConcurrent, context.conversation.id))
      return structuredAskResult(
        request.agent,
        '',
        '',
        {
          status: 'failed',
          finalText: '',
          error: `Forge CLI agent capacity (${maxConcurrent}) is full; no session was contacted.`,
        },
        false,
      );
    let capture: Awaited<ReturnType<typeof snapshotWorkspaceBefore>> | undefined;
    let result: AskAgentResult;
    try {
      const config = options.getConfig();
      if (config.agent_bus?.enabled !== true)
        return structuredAskResult(
          request.agent,
          '',
          '',
          {
            status: 'failed',
            finalText: '',
            error:
              '"Talk to Forge" is off on this PC, so ask_agent cannot reach a CLI agent. ' +
              "The owner turns it on (Forge setup). Use message_chat for Forge's own models.",
          },
          false,
        );
      const refusal = unattendedCliRefusal(config, context.conversation.id);
      if (refusal)
        return structuredAskResult(
          request.agent,
          '',
          '',
          { status: 'failed', finalText: '', error: refusal },
          false,
        );
      const workspaceRoot =
        request.targetId || request.sessionId
          ? context.workspaceRoot
          : (get(context.conversation, request.agent)?.cwd ?? context.workspaceRoot);
      if (!workspaceRoot)
        return structuredAskResult(
          request.agent,
          '',
          '',
          {
            status: 'failed',
            finalText: '',
            error: 'ask_agent requires an open workspace folder.',
          },
          false,
        );
      try {
        if (request.agent === 'copilot' || request.agent === 'antigravity')
          capture = await snapshotWorkspaceBefore(
            context.checkpoint,
            workspaceRoot,
            context.signal,
          );
        result = await dispatchAskRequest(request, context, options, createSessionId);
      } catch (error) {
        result = structuredAskResult(
          request.agent,
          '',
          '',
          { status: 'failed', finalText: '', error: errorMessage(error) },
          false,
        );
      }
      // Finalize while this ask still holds its slot (BL-076), so it counts
      // toward the cap and reads as busy until it is done.
      result = await finishAskCapture(capture, result);
    } finally {
      releaseAskSlot(context.conversation.id);
    }
    return result;
  };
}
