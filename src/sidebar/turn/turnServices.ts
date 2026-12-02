/**
 * The collaborators every kind of turn needs, assembled once by `AgentLoop`.
 *
 * Each turn module (`ModelTurn`, `CliTurn`, `ProviderTurn`,
 * `PromptRun`) declares the narrower slice it actually uses; this is the
 * superset that satisfies all of them, so AgentLoop hands the same object to
 * each instead of rebuilding a bespoke context per call.
 */

import type * as vscode from 'vscode';
import type { ForgeConfig, ModelConfig } from '../../config/types';
import type { AttachmentData, HostToWebview } from '../messageBridge';
import type { ConversationRuntime } from '../conversation/sessionTypes';
import type { MidTurnDrainResult } from '../../agent/MidTurnInbox';
import type { ModelTurnRequest } from './ModelTurn';
import type { ToolCallingLoopResult } from '../../agent/ToolCallingLoop';
import type { IBackendPool } from '../../backend/BackendPool';
import type { CheckpointStack, CheckpointSession } from '../../checkpoint/CheckpointStack';
import type { RuntimeModelCapabilities } from '../../backend/ModelCapabilities';
import type { ToolRegistry } from '../../tools/ToolRegistry';
import type { ToolFailureTracker } from '../../tools/StripTools';
import type { TemplateEngine } from '../../llm/TemplateEngine';
import type { ForgeInstructionsLoader } from '../../llm/ForgeInstructionsLoader';
import type { CliAgentDriver } from '../../cliAgents/CliAgentDriver';
import type { CliSessionRegistry } from '../../cliAgents/CliSessionRegistry';
import type { ToolApprovalService } from '../approval/ToolApprovalService';
import type { ToolDispatch } from '../toolDispatch/ToolDispatch';
import type { TurnLifecycle } from './TurnLifecycle';
import type { SidebarProviderEvents } from '../AgentLoop';
import type { UserPromptOptions } from '../transcriptMutations';
import type { AgentProgressEvent } from './AgentProgress';
import type { LiveStreamMeter } from '../LiveStreamMeter';
import type { CheckinStage } from '../../agent/elapsedTimeNote';
import type { RequestOfferedListener } from '../../sessions/requestFingerprint';
import type { RequestCapture } from '../../sessions/requestStats';
import type { QuestionWaitRunner } from '../../tools/toolContract';

export interface AgentLoopTurnDependencies {
  cliSessions?: CliSessionRegistry;
  listMemoryLines?: () => readonly string[];
}

export interface TurnServices {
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
  secrets?: vscode.SecretStorage;
  templateEngine?: TemplateEngine;
  forgeLoader?: ForgeInstructionsLoader;
  cliDriver?: CliAgentDriver;
  getConfigPath?: () => string;
  capabilities: (model: ModelConfig, baseUrl: string) => Promise<RuntimeModelCapabilities>;
  warnOnce: (key: string, message: string) => void;
  onContextChanged: (convId: string) => void;
  onUsage: (conv: ConversationRuntime, inputTokens: number, outputTokens: number) => void;
  onToolsOffered?: RequestOfferedListener;
  /** Tool names a round's text gave as calls, and which of them were unlisted. */
  onTextToolCalls?: (convId: string, names: readonly string[], unlisted: readonly string[]) => void;
  onRequestStats?: (conversationId: string, capture: RequestCapture) => void;
  /** Persists a transcript mutation immediately, including an in-flight turn. */
  onTranscriptChanged: (conv: ConversationRuntime) => void;
  /** Streamed-so-far estimate per conversation, for the status bar. */
  streamMeter: LiveStreamMeter;
  /** Emits visible progress only; reasoning has no route into this seam. */
  emitAgentProgress: (event: AgentProgressEvent) => void;
  remoteReach?: (conversationId: string) => number;
  /** Reads the current workspace memory index for a new chat's first turn. */
  listMemoryLines?: () => readonly string[];
  /** Compacts between two rounds of a running turn; true when it did. */
  compactMidTurn?: (conv: ConversationRuntime, request: { exhausted: boolean }) => Promise<boolean>;
  /** Claims text tells (and queued remote requests) at the next safe tool-round gap. */
  drainTells?: (conversationId: string) => Promise<MidTurnDrainResult>;
  /** Sets a conversation's check-in from the `set_checkin` tool; undefined when
   *  the elapsed-time note is not wired for this path. */
  setCheckin?: (
    conversationId: string,
    minutes: number,
    byThen: CheckinStage,
  ) => { dueAt: number } | undefined;
  /** Calls back when a tell reaches this conversation's inbox; returns an unsubscribe. */
  onTellArrived?: (conversationId: string, callback: () => void) => () => void;
  commitUserPrompt: (
    conv: ConversationRuntime,
    text: string,
    attachments?: AttachmentData[],
    options?: UserPromptOptions,
  ) => void;
  runModelTurn: (
    resolveBaseUrl: () => Promise<string>,
    conv: ConversationRuntime,
    model: ModelConfig,
    activeFile: string | undefined,
    ctrl: AbortController,
    postC: (msg: HostToWebview) => void,
    apiKey: string | undefined,
    checkpoint: CheckpointSession,
    withQuestionWait?: QuestionWaitRunner,
    getApiKey?: () => string | undefined,
    nextSuggestion?: boolean,
  ) => Promise<ToolCallingLoopResult>;
  waitForCancelledTurns: () => Promise<void>;
  /** Associates an out-of-band model request with its owning conversation when
   * one exists, so that tab's Stop action can abort it. */
  setController: (ctrl: AbortController, conversationId?: string) => void;
  releaseController: (ctrl: AbortController) => void;
}

/**
 * Adapt `runModelTurn`'s positional signature to the options object the turn
 * module takes. `getServices` is called late: the services object holds this
 * very function, so it cannot be captured while it is still being built.
 */
export function makeRunModelTurn(
  getServices: () => TurnServices,
  run: (services: TurnServices, options: ModelTurnRequest) => Promise<ToolCallingLoopResult>,
): TurnServices['runModelTurn'] {
  return (
    resolveBaseUrl,
    conv,
    model,
    activeFile,
    ctrl,
    postC,
    apiKey,
    checkpoint,
    withQuestionWait,
    getApiKey,
    nextSuggestion,
  ) =>
    run(getServices(), {
      resolveBaseUrl,
      conv,
      model,
      activeFile,
      ctrl,
      postC,
      ...(apiKey ? { apiKey } : {}),
      checkpoint,
      ...(withQuestionWait ? { withQuestionWait } : {}),
      ...(getApiKey ? { getApiKey } : {}),
      ...(nextSuggestion ? { nextSuggestion: true } : {}),
    });
}

/** The mid-turn tell hooks, registered after construction. */
export type MidTurnTellServices = Required<Pick<TurnServices, 'drainTells' | 'onTellArrived'>> & {
  /** Fired when a user-typed prompt starts a task, so a tell source that
   *  measures wall time per task knows where the task began. */
  onTaskStart?: (conversationId: string) => void;
  /** The `set_checkin` tool's route to the same clock. */
  setCheckin?: (conversationId: string, minutes: number, byThen: CheckinStage) => { dueAt: number };
};
