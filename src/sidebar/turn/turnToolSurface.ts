/**
 * What tools this turn offers, with what limits, and to whom.
 *
 * Split out of `runModelTurn`. One place decides the turn's tool surface: which
 * tools the model may call (vision gating, unattended refusals, work-folder
 * exclusions), how large a write and a tool result may be, how many rounds the
 * turn may spend, whether the served chat template carries native tool calls,
 * and the two builders that re-read the lazy tool groups. `runModelTurn` hands
 * the pieces to `runToolCallingLoop` unchanged.
 */

import { WORK_FOLDER_EXCLUDED_TOOLS } from '../../util/workFolderScope';
import { withUnattendedRefusals } from '../../chat/unattendedConversations';
import { toolOutputLimits } from '../../tools/toolOutputLimits';
import { writeChunkLimit } from '../../tools/writeChunking';
import {
  assertTextCallsReadable,
  buildTextCallDefinitions,
  buildToolDefinitions,
} from './turnToolDefinitions';
import { buildVisionRefusals } from './visionGate';
import type { ModelConfig } from '../../config/types';
import type { ConversationRuntime } from '../conversation/sessionTypes';
import type { ToolDefinition } from '../../llm/types';
import type { ModelTurnContext } from './ModelTurn';
import type { TurnModelFacts } from './turnModelPreflight';

/** The turn's tool surface, decided once and read by the loop's config. */
export interface TurnToolSurface {
  /** Tools refused this turn, each with the explanation the model reads. */
  unavailableTools: ReadonlyMap<string, string> | undefined;
  writeChunkLimit: ReturnType<typeof writeChunkLimit>;
  outputLimits: ReturnType<typeof toolOutputLimits>;
  /** Rebuilt on every round: `load_tool_group` activates a lazy group mid-turn
   *  and its schemas must reach the request that follows. */
  getToolDefinitions: () => ToolDefinition[];
  getTextCallDefinitions: () => ToolDefinition[];
  /** Whether the served chat template appears to carry native tool calls. */
  nativeTools: boolean;
}

/**
 * Decide the tool surface for one turn.
 *
 * The turn's settled facts come in as one record: `isVisionModel`,
 * `unattended`, `provider` and the capability probe are each read by more than
 * one phase of the turn (the refusals here, the image notice and the prompt
 * head, the per-round messages), and a second reading could disagree with the
 * one that chose the refusals.
 */
export function buildTurnToolSurface(input: {
  ctx: ModelTurnContext;
  conv: ConversationRuntime;
  model: ModelConfig;
  /** Config, permissions, budget, probe, provider, vision and unattended, settled once. */
  facts: TurnModelFacts;
  /** The instructions source this turn loads, when a work folder overrides it. */
  turnLoader: ModelTurnContext['forgeLoader'];
}): TurnToolSurface {
  const { ctx, conv, model, facts, turnLoader } = input;
  const { config, allowed, budget, runtimeCaps, provider, unattended, isVisionModel } = facts;
  const ctxWithLoader = turnLoader ? { ...ctx, forgeLoader: turnLoader } : ctx;
  // Single source of truth for the vision gate (B8): both halves derive from
  // the registry's `requiresVision` tools, so they cannot drift apart.
  // Keep vision tools advertised but refuse them at dispatch on text-only
  // models, so a call receives a clear capability explanation.
  const unattendedRefusals = withUnattendedRefusals(undefined, unattended);
  const baseUnavailableTools = withUnattendedRefusals(
    isVisionModel ? undefined : buildVisionRefusals(ctx.toolRegistry, model.name),
    unattended,
  );
  const unavailableTools = conv.workFolder
    ? new Map(baseUnavailableTools ?? [])
    : baseUnavailableTools;
  if (conv.workFolder && unavailableTools instanceof Map) {
    for (const name of WORK_FOLDER_EXCLUDED_TOOLS) {
      unavailableTools.set(
        name,
        `${name} is unavailable in a work-folder chat. Use grep_search/find_files and tsc/eslint through shell; code-intelligence tools are not available here.`,
      );
    }
  }
  // Config-derived, never per round: that would change the list mid-turn, cold prefill each time.
  const writeLimit = writeChunkLimit(model, config.llama_server, config.auto_compact, provider);
  const outputLimits = toolOutputLimits(model, config.llama_server, config.auto_compact, provider);
  const getToolDefinitions = () =>
    buildToolDefinitions(conv, model, ctxWithLoader, allowed, unattendedRefusals, budget);
  const getTextCallDefinitions = () =>
    buildTextCallDefinitions(conv, model, ctxWithLoader, allowed, unattendedRefusals, budget);
  assertTextCallsReadable(model);
  ctx.toolRegistry.lazyToolGroups?.setSchemasInResult(
    conv.id,
    model.tool_groups?.schemas_in_result === true,
  );
  ctx.toolRegistry.lazyToolGroups?.setTextCallCatalog(conv.id, getTextCallDefinitions());
  const nativeTools = runtimeCaps?.likelySupportsTools !== false;
  if (getToolDefinitions().length > 0 && !nativeTools) {
    ctx.warnOnce(
      `${model.name}:tools`,
      `Forge: model "${model.name}" does not appear to have a tool-aware chat template. Forge will use its fallback tool format.`,
    );
  }
  return {
    unavailableTools,
    writeChunkLimit: writeLimit,
    outputLimits,
    getToolDefinitions,
    getTextCallDefinitions,
    nativeTools,
  };
}
