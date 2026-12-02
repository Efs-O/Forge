/**
 * Model-facing message preparation for one turn: compaction window, image
 * age-out, system prompt, turn context, and tool-result excerpting. Extracted
 * from `runModelTurn` (see docs/plans/SOURCE_SPLIT_PLAN.md, Phase 1).
 *
 * The ORDER of the transformations is behaviour — see
 * `test/unit/promptPrefixStability.test.ts`. Do not reorder.
 */
import type { ForgeConfig, ModelConfig } from '../../config/types';
import type { ConversationRuntime } from '../conversation/sessionTypes';
import type { TemplateEngine } from '../../llm/TemplateEngine';
import type { ForgeInstructionsSource } from '../../llm/ForgeInstructionsLoader';
import type { ToolDefinition, ChatMessage } from '../../llm/types';
import { estimateContextParts, estimateToolTokens } from '../../util/contextBudget';
import { stampToolResultClocks } from '../../agent/toolResultClock';
import { prepareToolResultContext, type ContextTrimState } from '../../agent/toolResultContext';
import { annotateRereads } from '../../agent/staleReadSupersede';
import { nudgeTruncatedResults } from '../../agent/truncatedResultNudge';
import { applyCompactionWindow, compactionWindowStart } from '../compaction/compactionWindow';
import { ageOutImageParts, stripImageParts } from '../imageParts';
import { injectSystemPrompt } from '../../llm/SystemPromptInjector';
import { injectTurnContext, type TurnContextState } from './turnContext';
import { expandOrphanPlanMarkers } from './turnContextPlanDedup';
import { buildTemplateContext, hasDelegationTools, hasWebTools } from './turnModelBehavior';
import { attachReasoning, preservesThinking } from '../../agent/preserveThinking';
import { restoreNextSuggestions } from '../../llm/NextSuggestionStripper';

export interface PrepareModelTurnMessagesInput {
  compaction: ConversationRuntime['compaction'];
  contextTrimState: ContextTrimState;
  isVisionModel: boolean;
  model: ModelConfig;
  templateEngine: TemplateEngine | undefined;
  config: ForgeConfig;
  forgeLoader: ForgeInstructionsSource | undefined;
  activeFile: string | undefined;
  /** The chat's pinned FORGE.md text (forgeInstructionsPin.ts), not the live file. */
  forgeInstructions: string | undefined;
  /** Turn-start snapshot, so the system prompt stays byte-identical across rounds. */
  workspaceIsProjectRoot: boolean;
  /**
   * The conversation's frozen skills catalog, snapshotted for the turn by
   * `ModelTurn` from `src/skills/skillsService.ts`. No catalog means skills are
   * disabled or none were discovered, and the prompt gains no block.
   */
  skillsCatalog?: string;
  /**
   * The chat's frozen tips block (`codingTipsPin.ts`), not a live read: the tips
   * table is the instruction file an agent edits during a turn, and a live read
   * would rewrite the prompt head on the next tool round.
   */
  codingTips?: string | undefined;
  workFolder?: string;
  windowRoot?: string;
  turnContext: TurnContextState;
  getToolDefinitions: () => ToolDefinition[];
}

export function prepareModelTurnMessages(
  messages: ChatMessage[],
  input: PrepareModelTurnMessagesInput,
): ReturnType<typeof prepareToolResultContext> {
  // Compaction shrinks what the MODEL sees, never the stored transcript.
  // The loop hands us a copy and re-runs this every round, so the window
  // holds for the whole turn without touching conv.messages.
  const expanded = expandOrphanPlanMarkers(messages, compactionWindowStart(input.compaction));
  const windowed = applyCompactionWindow(expanded, input.compaction);
  // The one place images ever leave the model-facing copy. Aging and the
  // no-vision strip are mutually exclusive: on a projector-less model the
  // `no-vision` note wins, because it explains why the image is missing
  // now rather than implying it can be recovered by re-calling view_image.
  //
  // Runs AFTER the window (no point rewriting messages it drops) and
  // BEFORE injection/excerpting, so the freed tokens reach the budget math.
  const visible = input.isVisionModel
    ? ageOutImageParts(windowed, input.model.image_retention_turns)
    : stripImageParts(windowed, {
        reason: 'no-vision',
        modelName: input.model.name,
      });
  // Let SystemPromptRenderError escape: the provider turn reports it in chat
  // and records the failed turn, and ToolCallingLoop sends no request.
  const templateContext = buildTemplateContext(
    input.config,
    input.forgeLoader,
    input.activeFile,
    input.workspaceIsProjectRoot,
    input.skillsCatalog,
    input.codingTips,
    input.workFolder,
    input.windowRoot,
  );
  // The live file would rewrite the prompt head on every FORGE.md edit.
  delete templateContext['forgeInstructions'];
  if (input.forgeInstructions) templateContext['forgeInstructions'] = input.forgeInstructions;
  const injected = injectSystemPrompt(
    visible,
    input.templateEngine,
    {
      ...templateContext,
      ...(hasWebTools(input.getToolDefinitions()) ? { webTools: 'true' } : {}),
      ...(hasDelegationTools(input.getToolDefinitions()) ? { agentTools: 'true' } : {}),
    },
    input.model.system_prompt,
    input.model.system_prompt_mode,
  );
  // Only the model-facing copy is reduced. `conv.messages` remains the
  // full raw transcript for sidebar, persistence, and exact recovery via
  // read_tool_result when an excerpt calls for more detail.
  // Runs BEFORE the excerpting below so the budget sees the freed room:
  // on a turn that would not otherwise fit, the surviving results get
  // excerpted less aggressively.
  // Layer C last, so the volatile block lands as close to the tail as a
  // strict chat template allows. Everything above it -- system prompt and
  // the whole conversation -- stays byte-identical while the active file
  // or the plan changes, which is what keeps the KV cache warm. The state
  // is the turn-start snapshot above, so it is byte-identical across the
  // rounds WITHIN this turn too.
  // Past replies carry their kept <next> line again, so the history shows the
  // model the shape the rule asks for (NextSuggestionStripper.ts).
  const withTurnContext = restoreNextSuggestions(injectTurnContext(injected, input.turnContext));
  // After the window and injection, so it decorates what the model actually
  // sees; before excerpting, so the budget counts the thinking and drops it
  // oldest-first ahead of cutting any tool result.
  const withThinking = preservesThinking(input.model)
    ? attachReasoning(withTurnContext)
    : withTurnContext;
  const toolTokens = estimateToolTokens(input.getToolDefinitions());
  const prepared = prepareToolResultContext({
    messages: stampToolResultClocks(nudgeTruncatedResults(annotateRereads(withThinking))),
    toolTokens,
    model: input.model,
    server: input.config.llama_server,
    provider: input.model.provider ?? 'llama.cpp',
    state: input.contextTrimState,
  });
  // The system prompt and tool schemas exist only in this request copy, never
  // in conv.messages, so /context reads its breakdown from here.
  input.contextTrimState.lastRequestParts = estimateContextParts(prepared.messages, toolTokens);
  return prepared;
}
