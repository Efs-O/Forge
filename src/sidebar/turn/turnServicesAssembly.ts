/** Assemble turn services from AgentLoop-owned collaborators.
 * Import `AgentLoop` as a type only to avoid a value-import cycle.
 */

import type * as vscode from 'vscode';
import type { ForgeConfig } from '../../config/types';
import type { HostToWebview } from '../messageBridge';
import type { ConversationRuntime } from '../conversation/sessionTypes';
import type { IBackendPool } from '../../backend/BackendPool';
import type { CheckpointStack } from '../../checkpoint/CheckpointStack';
import type { ToolRegistry } from '../../tools/ToolRegistry';
import type { ToolFailureTracker } from '../../tools/StripTools';
import type { TemplateEngine } from '../../llm/TemplateEngine';
import type { ForgeInstructionsLoader } from '../../llm/ForgeInstructionsLoader';
import type { CliAgentDriver } from '../../cliAgents/CliAgentDriver';
import type { CliSessionRegistry } from '../../cliAgents/CliSessionRegistry';
import type { ToolApprovalService } from '../approval/ToolApprovalService';
import type { ToolDispatch } from '../toolDispatch/ToolDispatch';
import type { TurnLifecycle } from './TurnLifecycle';
import type { SidebarProviderEvents } from '../providerEvents';
import type { CapabilityCache } from '../CapabilityCache';
import type { AgentProgressEvent } from './AgentProgress';
import type { LiveStreamMeter } from '../LiveStreamMeter';
import type { AttachmentData } from '../messageBridge';
import type { UserPromptOptions } from '../transcriptMutations';
import { applyUsage } from '../transcriptMutations';
import { makeRunModelTurn } from './turnServices';
import type { AgentLoopTurnDependencies, TurnServices, MidTurnTellServices } from './turnServices';
import { listMemoryLines } from '../../tools/memoryTools';
import { runModelTurn } from './ModelTurn';
import { resolveConversationModel, modelEngineOrigin } from '../../chat/conversationModel';
import type { ConversationLookup } from '../../chat/conversationModel';

/** The slice of `AgentLoop` the services assembly needs. */
export interface TurnServicesAssembly {
  pool: IBackendPool;
  getConfig: () => ForgeConfig;
  toolRegistry: ToolRegistry;
  toolDispatch: ToolDispatch;
  failureTracker: ToolFailureTracker;
  approvals: ToolApprovalService;
  checkpoints: CheckpointStack;
  lifecycle: TurnLifecycle;
  events: SidebarProviderEvents;
  post: (msg: HostToWebview) => void;
  workspaceRoot: string;
  cliSessions: CliSessionRegistry;
  capabilities: CapabilityCache;
  streamMeter: LiveStreamMeter;
  promptRunControllers: Map<AbortController, string | undefined>;
  secrets?: vscode.SecretStorage;
  templateEngine?: TemplateEngine;
  forgeLoader?: ForgeInstructionsLoader;
  cliDriver?: CliAgentDriver;
  getConfigPath?: () => string;
  onContextChanged?: ((convId: string) => void) | undefined;
  onToolsOffered?: TurnServices['onToolsOffered'] | undefined;
  onTextToolCalls?: TurnServices['onTextToolCalls'] | undefined;
  onRequestStats?: TurnServices['onRequestStats'] | undefined;
  remoteReach?: ((conversationId: string) => number) | undefined;
  /** Getter for the conversation lookup, so a lookup wired after construction
   *  is not frozen at `null` (see `contactPrompt.ts`). */
  conversationLookup?: () => ConversationLookup | null;
  listMemoryLines?: () => readonly string[];
  compactMidTurn?: TurnServices['compactMidTurn'] | undefined;
  midTurnTells?: MidTurnTellServices | undefined;
  warnOnce: (key: string, message: string) => void;
  recordTranscriptMutation: (conv: ConversationRuntime) => void;
  emitAgentProgress: (event: AgentProgressEvent) => void;
  commitUserPrompt: (
    conv: ConversationRuntime,
    text: string,
    attachments?: AttachmentData[],
    options?: UserPromptOptions,
  ) => void;
  waitForCancelledTurns: () => Promise<void>;
}

/** Build the first-turn memory reader beside the other turn-service wiring. */
export function makeAgentLoopTurnDependencies(
  workspaceState: vscode.Memento,
  cliSessions: CliSessionRegistry | undefined,
): AgentLoopTurnDependencies {
  return {
    ...(cliSessions ? { cliSessions } : {}),
    listMemoryLines: () => listMemoryLines(workspaceState),
  };
}

/**
 * Builds the `TurnServices` object. `runModelTurn` is wired last: it holds the
 * services object itself, so it cannot be captured while the object is still
 * being built (the late `getServices` thunk reads it on call).
 */
export function buildTurnServices(d: TurnServicesAssembly): TurnServices {
  const services: Omit<TurnServices, 'runModelTurn'> = {
    pool: d.pool,
    getConfig: d.getConfig,
    toolRegistry: d.toolRegistry,
    toolDispatch: d.toolDispatch,
    failureTracker: d.failureTracker,
    approvals: d.approvals,
    checkpoints: d.checkpoints,
    lifecycle: d.lifecycle,
    events: d.events,
    post: d.post,
    workspaceRoot: d.workspaceRoot,
    cliSessions: d.cliSessions,
    ...(d.secrets ? { secrets: d.secrets } : {}),
    ...(d.templateEngine ? { templateEngine: d.templateEngine } : {}),
    ...(d.forgeLoader ? { forgeLoader: d.forgeLoader } : {}),
    ...(d.cliDriver ? { cliDriver: d.cliDriver } : {}),
    ...(d.getConfigPath ? { getConfigPath: d.getConfigPath } : {}),
    capabilities: (model, baseUrl) => d.capabilities.get(model, baseUrl),
    streamMeter: d.streamMeter,
    warnOnce: (key, message) => d.warnOnce(key, message),
    onContextChanged: (convId) => d.onContextChanged?.(convId),
    onUsage: (conv, inputTokens, outputTokens) => {
      applyUsage(conv, inputTokens, outputTokens);
      d.recordTranscriptMutation(conv);
    },
    onTranscriptChanged: (conv) => d.recordTranscriptMutation(conv),
    onToolsOffered: (convId, names, fingerprint) => d.onToolsOffered?.(convId, names, fingerprint),
    onTextToolCalls: (convId, names, unlisted) => d.onTextToolCalls?.(convId, names, unlisted),
    onRequestStats: (convId, capture) => d.onRequestStats?.(convId, capture),
    emitAgentProgress: (event) => d.emitAgentProgress(event),
    remoteReach: (conversationId) => d.remoteReach?.(conversationId) ?? 0,
    // Which engine another chat's model would use, so the Strata busy hint
    // counts only chats on this turn's engine. `null` when no lookup is wired,
    // and an unresolvable chat is not evidence of load on this engine.
    engineOf: (conversationId) =>
      modelEngineOrigin(
        resolveConversationModel(d.getConfig(), conversationId, d.conversationLookup?.() ?? null),
      ),
    ...(d.listMemoryLines ? { listMemoryLines: d.listMemoryLines } : {}),
    compactMidTurn: (conv, request, signal) =>
      d.compactMidTurn?.(conv, request, signal) ?? Promise.resolve(false),
    drainTells: (id) => d.midTurnTells?.drainTells(id) ?? Promise.resolve({ messages: [] }),
    // Returning undefined is the honest answer when no tell clock is wired, and
    // `set_checkin` turns that into its refusal rather than inventing a clock.
    setCheckin: (conversationId, minutes, byThen) =>
      d.midTurnTells?.setCheckin?.(conversationId, minutes, byThen),
    noteMutation: (conversationId) => d.midTurnTells?.noteMutation?.(conversationId),
    onTellArrived: (id, callback) => d.midTurnTells?.onTellArrived(id, callback) ?? (() => {}),
    // `options` is load-bearing and was missing here: a narrower function is
    // assignable, so dropping the 4th parameter type-checked while silently
    // discarding `internal: true`. Every Forge-authored prompt — the
    // compaction resume above all — was then indistinguishable from something
    // the user typed, and `collectCompactionUserMessages` carried the resume
    // prompt forward as a verbatim user request.
    commitUserPrompt: (conv, text, attachments, options) =>
      d.commitUserPrompt(conv, text, attachments, options),
    waitForCancelledTurns: () => d.waitForCancelledTurns(),
    setController: (ctrl, conversationId) => {
      d.promptRunControllers.set(ctrl, conversationId);
    },
    releaseController: (ctrl) => {
      d.promptRunControllers.delete(ctrl);
    },
  };
  const full: TurnServices = {
    ...services,
    runModelTurn: makeRunModelTurn(() => full, runModelTurn),
  };
  return full;
}
