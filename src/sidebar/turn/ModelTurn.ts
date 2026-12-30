/**
 * One turn against a model endpoint: capability preflight, request assembly,
 * and the tool-calling loop.
 *
 * Split out of `AgentLoop`, which keeps the turn *routing* (which provider,
 * which backend, which lifecycle transitions). This file owns what is actually
 * sent and what comes back.
 */
import type { ForgeConfig, ModelConfig } from '../../config/types';
import type { HostToWebview } from '../messageBridge';
import type { ConversationRuntime } from '../conversation/sessionTypes';
import type { CheckpointSession } from '../../checkpoint/CheckpointStack';
import type { RuntimeModelCapabilities } from '../../backend/ModelCapabilities';
import type { TemplateEngine } from '../../llm/TemplateEngine';
import { strataLaneLabel } from '../../llm/strataLane';
import {
  loadForgeInstructionsForRoot,
  type ForgeInstructionsSource,
} from '../../llm/ForgeInstructionsLoader';
import type { ToolRegistry } from '../../tools/ToolRegistry';
import type { MidTurnDrainResult } from '../../agent/MidTurnInbox';
import type { CheckinDue, CheckinStage } from '../../agent/elapsedTimeNote';
import type { ToolDispatch } from '../toolDispatch/ToolDispatch';
import type { ToolFailureTracker } from '../../tools/StripTools';
import type { TurnLifecycle } from './TurnLifecycle';
import { createOutputBudgetTracker } from '../../util/contextBudget';
import { announceMissingImages } from './imageNotices';
import { buildTurnStreamHandlers } from './turnStreamHandlers';
import { runToolCallingLoop, type ToolCallingLoopResult } from '../../agent/ToolCallingLoop';
import { publishTurnOutcome, trackTurnCompletion } from './turnOutcomeReporting';
import type { AgentProgressEvent } from './AgentProgress';
import type { LiveStreamMeter } from '../LiveStreamMeter';
import type { RequestOfferedListener } from '../../sessions/requestFingerprint';
import type { RequestCapture } from '../../sessions/requestStats';
import { isMutatingTool, type QuestionWaitRunner } from '../../tools/toolContract';
import { TurnEvidence } from '../../agent/turnEvidence';
import { readTurnStartHead } from '../../agent/stopChecks';
import { preflightModelTurn } from './turnModelPreflight';
import { buildTurnToolSurface } from './turnToolSurface';
import { createTurnToolDispatcher } from './turnToolDispatch';
import { createTurnMessagePreparer } from './turnMessagePreparation';
import { createDesktopInputGuard } from '../../tools/desktop/desktopInputTools';

/** Tool rounds per sidebar turn when the model does not set `max_tool_rounds`. */
export const MAX_TOOL_ROUNDS = 1000;

/** Ceiling on a configured `max_tool_rounds`. The cap's job is to stop a
 *  runaway loop eventually; an unbounded value would remove that guarantee. */
export const MAX_CONFIGURABLE_TOOL_ROUNDS = 1000;

/**
 * Rounds this model may spend on one turn.
 *
 * Resolution happens here rather than in the loop because `model` has already
 * been through `resolveRequestModel`, so a group- or profile-level value is
 * merged in by the time it arrives.
 */
export function resolveMaxToolRounds(model: ModelConfig): number {
  const configured = model.max_tool_rounds;
  if (configured === undefined) return MAX_TOOL_ROUNDS;
  return Math.max(1, Math.min(Math.floor(configured), MAX_CONFIGURABLE_TOOL_ROUNDS));
}

export interface ModelTurnContext {
  getConfig: () => ForgeConfig;
  toolRegistry: ToolRegistry;
  toolDispatch: ToolDispatch;
  failureTracker: ToolFailureTracker;
  lifecycle: TurnLifecycle;
  templateEngine?: TemplateEngine;
  forgeLoader?: ForgeInstructionsSource;
  /** Cached runtime probe of the served model. */
  capabilities: (model: ModelConfig, baseUrl: string) => Promise<RuntimeModelCapabilities>;
  /** Shows a warning at most once per key, for the life of the session. */
  warnOnce: (key: string, message: string) => void;
  /** Which engine another conversation's model would use, as an endpoint origin;
   *  undefined when that chat's model cannot be resolved. The Strata busy hint
   *  counts only chats that share this turn's engine. Absent: no other chat
   *  counts as load, which is the honest answer when nothing can resolve one. */
  engineOf?: (conversationId: string) => string | undefined;
  onContextChanged?: (convId: string) => void;
  onUsage?: (conv: ConversationRuntime, inputTokens: number, outputTokens: number) => void;
  onToolsOffered?: RequestOfferedListener;
  /** Tool names a round's text gave as calls, and which of them were unlisted. */
  onTextToolCalls?: (convId: string, names: readonly string[], unlisted: readonly string[]) => void;
  onRequestStats?: (conversationId: string, capture: RequestCapture) => void;
  onTranscriptChanged?: (conv: ConversationRuntime) => void;
  emitAgentProgress: (event: AgentProgressEvent) => void;
  streamMeter?: LiveStreamMeter;
  /** Remote chats bound to a conversation. Absent when no transport is live. */
  remoteReach?: (conversationId: string) => number;
  /** Reads the current workspace memory index for a new chat's first turn. */
  listMemoryLines?: () => readonly string[];
  compactMidTurn?: (
    conv: ConversationRuntime,
    request: { exhausted: boolean },
    signal?: AbortSignal,
  ) => Promise<boolean>;
  drainTells?: (conversationId: string) => Promise<MidTurnDrainResult>;
  onTellArrived?: (conversationId: string, callback: () => void) => () => void;
  /** Routes `set_checkin` to this conversation's clock. Absent when unwired. */
  setCheckin?: (
    conversationId: string,
    minutes: number,
    byThen: CheckinStage,
  ) => CheckinDue | undefined;
  /** Records that a mutating tool succeeded for this conversation's clock, so a
   *  pending check-in stops sliding. Absent when unwired. */
  noteMutation?: (conversationId: string) => void;
}

/** One turn's per-call facts, as the single argument `runModelTurn` takes. The
 *  same shape is the `TurnServices.runModelTurn` and `ProviderTurnContext.runModelTurn`
 *  callback type, so a caller builds one object and both halves read it alike. */
export interface ModelTurnRequest {
  nextSuggestion?: boolean | undefined;
  /** Resolved per round, never captured: see ToolCallingLoopOptions. */
  resolveBaseUrl: () => Promise<string>;
  conv: ConversationRuntime;
  model: ModelConfig;
  activeFile: string | undefined;
  ctrl: AbortController;
  postC: (msg: HostToWebview) => void;
  apiKey?: string | undefined;
  getApiKey?: (() => string | undefined) | undefined;
  checkpoint?: CheckpointSession | undefined;
  withQuestionWait?: QuestionWaitRunner | undefined;
}

export async function runModelTurn(
  ctx: ModelTurnContext,
  {
    resolveBaseUrl,
    conv,
    model,
    activeFile,
    ctrl,
    postC,
    apiKey,
    getApiKey,
    checkpoint,
    withQuestionWait,
    nextSuggestion = false,
  }: ModelTurnRequest,
): Promise<ToolCallingLoopResult> {
  // What this turn's model can do, and what it is allowed to do: one place
  // probes, warns, and opens the trackers a turn then carries.
  const facts = await preflightModelTurn({ ctx, conv, model, resolveBaseUrl, postC, ctrl });
  const turnRoot = conv.workFolder ?? ctx.forgeLoader?.root;
  const turnLoader =
    conv.workFolder && turnRoot ? loadForgeInstructionsForRoot(turnRoot) : ctx.forgeLoader;
  const maxRounds = resolveMaxToolRounds(model);

  // Which tools this turn may offer, with what limits, and to whom.
  const surface = buildTurnToolSurface({ ctx, conv, model, facts, turnLoader });

  announceMissingImages(conv, model, facts.isVisionModel, { postC, warnOnce: ctx.warnOnce });

  // The prompt head, snapshotted once per turn, plus the builder the loop calls
  // per round to turn the transcript into this round's messages.
  const prepareMessages = createTurnMessagePreparer({
    ctx,
    conv,
    model,
    activeFile,
    turnLoader,
    turnRoot,
    facts,
    nextSuggestion,
    getToolDefinitions: surface.getToolDefinitions,
  });
  // This turn's stop-check evidence (plan §1C): one per turn, written by the
  // mutating tools and the shell tool, read by the loop at the stop-check seam.
  // In memory only: a window reload loses it and the plan names that limitation.
  const turnEvidence = new TurnEvidence();
  // This turn's dispatch, bound once so a tool call cannot reach another chat's
  // clock, plan or diff list.
  const dispatchToolCalls = createTurnToolDispatcher({
    ctx,
    conv,
    model,
    ctrl,
    postC,
    facts,
    surface,
    checkpoint,
    withQuestionWait,
    turnEvidence,
  });
  // R4: a turn that ran a desktop input tool can leave a key or the mouse button
  // held, so this turn releases them when it ends. The name is noted at dispatch,
  // because only the call says what ran; the release is gated on win32 and on the
  // turn having earned it, so a turn that only read the screen never starts the
  // driver. A failed release is reported once, not thrown over the turn's result.
  const desktopInput = createDesktopInputGuard(dispatchToolCalls, ctx.warnOnce);
  const compactor = ctx.compactMidTurn;
  const drainTells = ctx.drainTells;
  const outputBudget = createOutputBudgetTracker(
    conv,
    model,
    facts.config.llama_server,
    facts.provider,
  );
  // BL-109: the HEAD before this turn's commits, so a path it committed still
  // reads as changed in the stop checks. Only when the checks can act on it.
  const turnStartHead =
    turnRoot && facts.config.gate_commands ? await readTurnStartHead(turnRoot) : undefined;
  const result = await trackTurnCompletion(ctx.lifecycle, conv.id, () =>
    runToolCallingLoop({
      nextSuggestion,
      resolveBaseUrl,
      model,
      messages: conv.messages,
      getToolDefinitions: surface.getToolDefinitions,
      getTextCallDefinitions: surface.getTextCallDefinitions,
      onToolsOffered: (names, fingerprint) => ctx.onToolsOffered?.(conv.id, names, fingerprint),
      onTextToolCalls: (names, unlisted) => ctx.onTextToolCalls?.(conv.id, names, unlisted),
      onRequestStats: (capture) => ctx.onRequestStats?.(conv.id, capture),
      signal: ctrl.signal,
      maxRounds,
      writeChunkLimit: surface.writeChunkLimit,
      holdUntilTruncation: [{ tool: 'write_file', property: 'mode' }],
      nativeTools: surface.nativeTools,
      stripAllTools: facts.stripChoice.strip || model.strip_tools === true,
      includeUsage: true,
      canUseThinkingKwargs: facts.canUseThinkingKwargs,
      stripThinkingChannels: facts.stripThinkingChannels,
      ...(apiKey ? { apiKey } : {}),
      ...(getApiKey ? { getApiKey } : {}),
      // Which chat this round came from, so one Strata engine serving two chats can
      // label its request rows and report one figure per chat.
      laneLabel: strataLaneLabel(conv),
      prepareMessages,
      dispatchToolCalls: desktopInput.dispatch,
      // The stop checks (plan §1C): inert unless the workspace declares its
      // gate commands (`gate_commands`), which this repo does.
      stopChecks: {
        evidence: turnEvidence,
        ...(facts.config.gate_commands ? { declaration: facts.config.gate_commands } : {}),
        // So a declared root like `src` means this workspace's `src`, not any
        // folder on the disk that happens to be called `src`.
        ...(turnRoot ? { workspaceRoot: turnRoot } : {}),
        ...(turnStartHead ? { turnStartHead } : {}),
      },
      isMutatingTool: (name) => isMutatingTool(ctx.toolRegistry.get(name)),
      onMessagesChanged: () => ctx.onTranscriptChanged?.(conv),
      ...(drainTells ? { drainTells: () => drainTells(conv.id) } : {}),
      ...buildTurnStreamHandlers({ ctx, conv, model, postC, ctrl, outputBudget }),
      getOutputRoom: outputBudget.getOutputRoom,
      ...(compactor ? { compactMidTurn: (req, signal) => compactor(conv, req, signal) } : {}),
      // The release runs whether the turn ended cleanly, was cancelled, or threw:
      // those are exactly the endings that can leave a key or the button held. It
      // never rejects — a failed release is reported once, not thrown over the
      // turn's own result.
    }).finally(() => desktopInput.releaseAtTurnEnd()),
  );
  publishTurnOutcome({ ctx, conv, model, maxRounds, postC, result });
  return result;
}
