import { randomUUID } from 'crypto';
import { errorMessage } from '../../util/describeError';
import { askSelectedAgent } from './selectedAgentAsk';
import type { ForgeConfig } from '../../config/types';
import type { AgentLinksConfig } from '../../config/agentBusSchema';
import type { CheckpointSession } from '../../checkpoint/CheckpointStack';
import { snapshotWorkspaceBefore } from '../../cliAgents/WorkspaceCheckpoint';
import { DEFAULT_MAX_CLI_AGENTS } from '../../cliAgents/CliSessionRegistry';
import { unattendedCliRefusal } from '../../jobs/cliAgentGate';
import { validateRequest, type AskAgentRequest } from './askAgentRequest';
import { get, type AgentLink } from './chatAgentLinks';
import type { AskAgentResult } from './askAgentResult';
export { renderAskAgentResult } from './askAgentResult';
export type { AskAgentResult } from './askAgentResult';
import type { AskAgentRuntime } from './liveSessionDelivery';
// Shared transport contract, also used by relay and inbound reply delivery.
export { deliverAgentReply } from './liveSessionDelivery';
export type { AskAgentRunResult, AskAgentRuntime } from './liveSessionDelivery';
export type { AskAgentRequest } from './askAgentRequest';
import type { ConversationRuntime } from '../../sidebar/conversation/sessionTypes';
import { askLinkedAgent, structuredAskResult } from './askAgentSessionRoutes';

export interface AskAgentContext {
  conversation: ConversationRuntime;
  checkpoint: CheckpointSession;
  signal: AbortSignal;
  workspaceRoot: string;
  persistConversation(): void;
  onSessionLinked?(link: AgentLink): void;
  onAccepted?(link: AgentLink): void;
  /** Validation passed and the ask now counts as running; nothing refused it. */
  onStarted?(): void;
}

export interface AskAgentServiceOptions {
  getConfig: () => ForgeConfig;
  runtime: AskAgentRuntime;
  getLinkConfig: () => AgentLinksConfig;
  createSessionId?: () => string;
  maxConcurrent?: number;
}

// host-wide concurrency cap on running CLI asks, so two chats cannot both spawn one.
let activeAsks = 0;
const activeConversations = new Map<string, number>();

export function isAskAgentRunning(conversationId: string): boolean {
  return (activeConversations.get(conversationId) ?? 0) > 0;
}

export function makeAskAgentHandler(options: AskAgentServiceOptions) {
  const createSessionId = options.createSessionId ?? randomUUID;
  const maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CLI_AGENTS;

  return async (raw: AskAgentRequest, context: AskAgentContext): Promise<AskAgentResult> => {
    const request = validateRequest(raw);
    if (activeAsks >= maxConcurrent)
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
    const workspaceRoot = request.targetId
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
    activeAsks += 1;
    activeConversations.set(
      context.conversation.id,
      (activeConversations.get(context.conversation.id) ?? 0) + 1,
    );
    context.onStarted?.();
    let capture: Awaited<ReturnType<typeof snapshotWorkspaceBefore>> | undefined;
    try {
      if (request.agent === 'copilot' || request.agent === 'antigravity')
        capture = await snapshotWorkspaceBefore(context.checkpoint, workspaceRoot, context.signal);
      return request.targetId
        ? await askSelectedAgent(request, context, options)
        : await askLinkedAgent(request, context, options, createSessionId);
    } catch (error) {
      return structuredAskResult(
        request.agent,
        '',
        '',
        {
          status: 'failed',
          finalText: '',
          error: errorMessage(error),
        },
        false,
      );
    } finally {
      try {
        await capture?.finish();
      } finally {
        activeAsks -= 1;
        const remaining = (activeConversations.get(context.conversation.id) ?? 1) - 1;
        if (remaining > 0) activeConversations.set(context.conversation.id, remaining);
        else activeConversations.delete(context.conversation.id);
      }
    }
  };
}
