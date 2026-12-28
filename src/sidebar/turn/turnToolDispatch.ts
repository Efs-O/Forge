/**
 * One round's tool calls, as this turn dispatches them.
 *
 * Split out of `runModelTurn`. The returned function is what the tool loop
 * calls per round: before the calls run, each is announced to the webview under
 * the tool its call will actually reach — a renderer keyed on the name must not
 * miss an alias. After they run, the live session answers are mirrored to the
 * bound chats. The dispatch itself belongs to `ToolDispatch`; this file owns
 * what the turn adds around it: the progress events, the diff record, the plan
 * writer, and the per-conversation bindings a tool must not be able to cross.
 */

import { bumpTranscriptEpoch } from '../conversation/transcriptTail';
import { applyToolCalls } from '../transcriptMutations';
import { mirrorLiveSessionAnswers } from './liveSessionMirror';
import { activityToolName, extractToolDetail } from '../toolSummary';
import type { CheckpointSession } from '../../checkpoint/CheckpointStack';
import type { HostToWebview } from '../messageBridge';
import type { ChatMessage, ToolCall } from '../../llm/types';
import type { QuestionWaitRunner } from '../../tools/toolContract';
import type { TurnEvidence } from '../../agent/turnEvidence';
import type { ConversationRuntime } from '../conversation/sessionTypes';
import type { ModelConfig } from '../../config/types';
import type { CheckinStage } from '../../agent/elapsedTimeNote';
import type { ModelTurnContext } from './ModelTurn';
import type { TurnModelFacts } from './turnModelPreflight';
import type { TurnToolSurface } from './turnToolSurface';

/**
 * Bind this turn's dispatch: the per-conversation wiring is decided once here,
 * so a tool call cannot reach another chat's clock, plan or diff list.
 */
export function createTurnToolDispatcher(input: {
  ctx: ModelTurnContext;
  conv: ConversationRuntime;
  model: ModelConfig;
  ctrl: AbortController;
  postC: (msg: HostToWebview) => void;
  /** Permissions, budget and the vision answer, settled by the turn's preflight. */
  facts: TurnModelFacts;
  /** The refused tools and the output caps the surface decided for this turn. */
  surface: TurnToolSurface;
  checkpoint?: CheckpointSession | undefined;
  withQuestionWait?: QuestionWaitRunner | undefined;
  /** This turn's stop-check evidence (plan §1C), created once by `ModelTurn`. */
  turnEvidence: TurnEvidence;
}): (
  toolCalls: ToolCall[],
  messages: ChatMessage[],
) => Promise<{
  mutatingSucceeded: boolean;
}> {
  const {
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
  } = input;
  // Bound once, like the rest of `input`: an optional collaborator read off `ctx`
  // inside a callback is not narrowed by the ternary that guards it, so the binding
  // is what keeps the two calls below free of an assertion.
  const onTellArrived = ctx.onTellArrived;
  const setCheckin = ctx.setCheckin;
  const noteMutation = ctx.noteMutation;
  return async (toolCalls, messages) => {
    applyToolCalls(conv, toolCalls.length);
    // The round's mutation signal: `recordCallEffects` fires this once per call
    // that both mutated and did not fail, and the flag is what the loop's
    // thinking-guard reads. Bound per round, so one call cannot leak into the next.
    let mutatingSucceeded = false;
    for (const call of toolCalls) {
      // The activity row names the tool the call will reach, not the name the
      // model typed: a renderer keyed on toolName must not miss an alias.
      const shown = activityToolName(call.function.name, ctx.toolRegistry);
      ctx.emitAgentProgress({ conversationId: conv.id, kind: 'tool', toolName: shown });
      const detail = extractToolDetail(call.function.arguments);
      postC({
        type: 'toolActivity',
        toolName: shown,
        toolCallId: call.id,
        ...(detail ? { detail } : {}),
      });
    }
    await ctx.toolDispatch.dispatch(toolCalls, {
      allowed: facts.allowed,
      messages,
      convId: conv.id,
      signal: ctrl.signal,
      checkpoint,
      budget: facts.budget,
      recordFileDiff: (diff) => {
        const displayDiffs = conv.displayDiffs ?? (conv.displayDiffs = []);
        displayDiffs.push(diff);
        // A diff row attaches to its tool row, which may sit before later messages.
        bumpTranscriptEpoch(conv);
      },
      unavailableTools: surface.unavailableTools,
      turnEvidence,
      // The host stamps updatedAt, never the model: the staleness shown in
      // the injected block would be worthless if its writer could choose
      // it. onTranscriptChanged is what persists and syncs, so the plan is
      // durable the moment the tool returns.
      setPlan: (items) => {
        conv.plan = { items, updatedAt: Date.now() };
        ctx.onTranscriptChanged?.(conv);
      },
      tellArrived: onTellArrived ? (callback) => onTellArrived(conv.id, callback) : undefined,
      modelContext: {
        modelName: model.name,
        isVisionModel: facts.isVisionModel,
        outputLimits: surface.outputLimits,
        conversation: conv,
        ...(checkpoint ? { checkpoint } : {}),
        persistConversation: () => ctx.onTranscriptChanged?.(conv),
        ...(withQuestionWait ? { withQuestionWait } : {}),
        // Bound to this conversation here, so the tool never sees a
        // conversation id and cannot reach another chat's clock.
        ...(setCheckin
          ? {
              setCheckin: (minutes: number, byThen: CheckinStage) =>
                setCheckin(conv.id, minutes, byThen),
            }
          : {}),
        // Unconditional: the flag feeds the thinking-loop guard even where no
        // note clock is wired. The mutation memory only advances when wired.
        onMutationSucceeded: () => {
          mutatingSucceeded = true;
          noteMutation?.(conv.id);
        },
      },
    });
    mirrorLiveSessionAnswers(conv.id, toolCalls, messages, ctx.emitAgentProgress);
    // Token bar ticks in `onUsage`: a tool result moves no measured context.
    return { mutatingSucceeded };
  };
}
