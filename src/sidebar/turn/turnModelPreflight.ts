/**
 * What this turn's model can actually do, asked once before the first request.
 *
 * Split out of `runModelTurn`. One place asks, warns, and sets the trackers a
 * turn carries: the capability probe (one per turn — capabilities describe the
 * model, not the port it happens to be on), whether thinking kwargs and the
 * thinking channels are usable, whether tools are stripped at all, whether the
 * chat is vision-capable and unattended, and how many rounds it may spend. The
 * two user-facing warnings a model mismatch produces, and the Strata busy hint,
 * are this function's too, because they read the probe it just took.
 */

import * as vscode from 'vscode';
import { stripDecision } from '../../tools/StripTools';
import { resolveToolPermissions } from '../../tools/PermissionResolver';
import { ToolBudget } from '../../tools/ToolBudget';
import { deriveStaticCapabilities } from '../../config/ConfigResolver';
import { unattendedConversations } from '../../chat/unattendedConversations';
import { canUseThinkingKwargs, shouldStripThinking } from './turnModelBehavior';
import { warnAboutModel } from './modelMismatchWarnings';
import { startStrataBusyWarning } from './strataBusyWarning';
import type { ModelConfig } from '../../config/types';
import type { ConversationRuntime } from '../conversation/sessionTypes';
import type { HostToWebview } from '../messageBridge';
import type { ToolPermission } from '../../tools/ToolRegistry';
import type { RuntimeModelCapabilities } from '../../backend/ModelCapabilities';
import type { ModelTurnContext } from './ModelTurn';

/** The per-turn facts the preflight settles, read once by the loop's config. */
export interface TurnModelFacts {
  /** The config this turn runs against, read once. */
  config: ReturnType<ModelTurnContext['getConfig']>;
  /** Permissions a tool call is checked against for the whole turn. */
  allowed: Set<ToolPermission>;
  /** One budget per turn — `model` is already `resolveRequestModel`'d by the caller. */
  budget: ToolBudget;
  /** Whether this turn's tools are stripped, and the warning that explains it. */
  stripChoice: ReturnType<typeof stripDecision>;
  /** The probe itself: the tool surface reads whether the served chat template
   *  carries native tool calls, and nothing else may ask again this turn. */
  runtimeCaps: RuntimeModelCapabilities;
  canUseThinkingKwargs: ReturnType<typeof canUseThinkingKwargs>;
  stripThinkingChannels: ReturnType<typeof shouldStripThinking>;
  /** Whether the model can read images: the refusals, the image notice and the
   *  per-round messages all read this one answer. */
  isVisionModel: boolean;
  /** Whether this conversation is bound to a remote chat: unattended chats get
   *  their own refusals, and the prompt head reads the same answer. */
  unattended: boolean;
  /** `model.provider` with the default the rest of the turn uses. */
  provider: NonNullable<ModelConfig['provider']>;
}

export async function preflightModelTurn(input: {
  ctx: ModelTurnContext;
  conv: ConversationRuntime;
  model: ModelConfig;
  resolveBaseUrl: () => Promise<string>;
  postC: (msg: HostToWebview) => void;
  ctrl: AbortController;
}): Promise<TurnModelFacts> {
  const { ctx, conv, model, resolveBaseUrl, postC, ctrl } = input;
  const config = ctx.getConfig();
  // The hint needs this engine's origin to count only chats that share it;
  // the sixth slot is the turn's own `fetch`, which only tests replace.
  startStrataBusyWarning(
    model,
    conv.id,
    ctx.lifecycle.streamingIds(),
    postC,
    ctrl.signal,
    undefined,
    ctx.engineOf,
  );
  // A cancelled request never reports usage; its leftover estimate must not
  // carry into this turn's first request.
  ctx.streamMeter?.reset(conv.id);
  const allowed = resolveToolPermissions(config);
  const budget = new ToolBudget(model);
  const stripChoice = stripDecision(ctx.failureTracker, conv.id, model);
  // One probe per turn is right — capabilities describe the model, not the
  // port it happens to be on — but it must still start from a live endpoint.
  const runtimeCaps = await ctx.capabilities(model, await resolveBaseUrl());
  const thinkingKwargs = canUseThinkingKwargs(model, runtimeCaps);
  const stripThinkingChannels = shouldStripThinking(model, config);
  if (stripChoice.warning) void vscode.window.showWarningMessage(stripChoice.warning);
  warnAboutModel(ctx, model, config, runtimeCaps, thinkingKwargs);
  return {
    config,
    allowed,
    budget,
    stripChoice,
    runtimeCaps,
    canUseThinkingKwargs: thinkingKwargs,
    stripThinkingChannels,
    isVisionModel: deriveStaticCapabilities(model).includes('vision'),
    unattended: unattendedConversations.has(conv.id),
    provider: model.provider ?? 'llama.cpp',
  };
}
