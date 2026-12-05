/**
 * The messages one round is sent: the prompt head, the compaction window, the
 * trimmed tail.
 *
 * Split out of `runModelTurn`. The tool loop calls the returned builder before
 * every round, so the parts that must not move mid-turn are read once here and
 * closed over (`turnContext`, the instructions snapshot, `workspaceIsProjectRoot`,
 * `skillsCatalog`), and the parts that legitimately re-read state stay in the
 * builder: the context trim tracker, the pinned coding tips, and the work-folder
 * roots.
 */

import { createContextTrimState } from '../../agent/toolResultContext';
import { prepareModelTurnMessages } from './prepareModelTurnMessages';
import { pinCodingTips } from './codingTipsPin';
import { snapshotTurnPromptHead } from './turnPromptSnapshot';
import { isProjectRoot } from './turnModelBehavior';
import { windowWorkspaceRoot } from '../../util/WorkspacePaths';
import type { ModelConfig } from '../../config/types';
import type { ChatMessage, ToolDefinition } from '../../llm/types';
import type { ConversationRuntime } from '../conversation/sessionTypes';
import type { ForgeInstructionsSource } from '../../llm/ForgeInstructionsLoader';
import type { ModelTurnContext } from './ModelTurn';
import type { TurnModelFacts } from './turnModelPreflight';

/**
 * Build this turn's message preparer: snapshots the prompt head once, then
 * returns the function the tool loop calls per round.
 */
export function createTurnMessagePreparer(input: {
  ctx: ModelTurnContext;
  conv: ConversationRuntime;
  model: ModelConfig;
  activeFile: string | undefined;
  /** The instructions source this turn loads, when a work folder overrides it. */
  turnLoader: ForgeInstructionsSource | undefined;
  /** The folder the turn's coding tips are pinned against. */
  turnRoot: string | undefined;
  /** The turn's settled facts: config, vision and unattended are read here. */
  facts: TurnModelFacts;
  nextSuggestion: boolean;
  /** Rebuilt on every round by the surface, so a lazily loaded group reaches the next request. */
  getToolDefinitions: () => ToolDefinition[];
}): (messages: ChatMessage[]) => ReturnType<typeof prepareModelTurnMessages> {
  const { ctx, conv, model, activeFile, turnLoader, turnRoot, facts, nextSuggestion } = input;
  // The prompt head, snapshotted once per turn: turnPromptSnapshot.ts.
  const { turnContext, instructions } = snapshotTurnPromptHead(
    turnLoader ? { ...ctx, forgeLoader: turnLoader } : ctx,
    conv,
    activeFile,
    facts.unattended,
    nextSuggestion,
  );
  const workspaceIsProjectRoot = turnRoot ? isProjectRoot(turnRoot) : false;
  // Read once per turn, beside the other prompt-head snapshots. The service
  // freezes the catalog for the conversation, so a skill installed between this
  // turn's rounds cannot rewrite the system prompt and cost the rest of the turn
  // a cold re-prefill. `?.()` because a turn-context engine may be a bare render
  // stub in the prompt-shape tests; a missing catalog means no block.
  const skillsCatalog = ctx.templateEngine?.skillsCatalogFor?.(conv);
  return (messages) => {
    const contextTrimState =
      conv.contextTrimState ?? (conv.contextTrimState = createContextTrimState());
    // Only read for a chat that works in a folder, exactly as the field below is
    // read: whether this window has a workspace root is not a question a folder-less
    // chat asks, and some turn-context engines mock the editor without that part.
    const windowRoot = conv.workFolder ? windowWorkspaceRoot() : undefined;
    return prepareModelTurnMessages(messages, {
      compaction: conv.compaction,
      contextTrimState,
      isVisionModel: facts.isVisionModel,
      model,
      templateEngine: ctx.templateEngine,
      config: facts.config,
      forgeLoader: turnLoader,
      activeFile,
      forgeInstructions: instructions.system,
      workspaceIsProjectRoot,
      ...(skillsCatalog !== undefined ? { skillsCatalog } : {}),
      // Re-evaluated every round: compaction can move the window mid-turn (codingTipsPin.ts).
      codingTips: pinCodingTips(conv, turnRoot),
      ...(conv.workFolder ? { workFolder: conv.workFolder } : {}),
      ...(conv.workFolder && windowRoot ? { windowRoot } : {}),
      turnContext,
      getToolDefinitions: input.getToolDefinitions,
    });
  };
}
