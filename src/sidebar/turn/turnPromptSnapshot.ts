/**
 * The prompt head, snapshotted once per turn. Split out of `ModelTurn.ts`:
 * everything below is read again by `prepareMessages` on every tool round, so
 * what is captured here is deliberately frozen for the whole turn.
 */
import * as vscode from 'vscode';
import type { ConversationRuntime } from '../conversation/sessionTypes';
import { chatClankerOn } from '../chatClanker';
import type { ModelTurnContext } from './ModelTurn';
import {
  freezeTurnContextAndConsumeResumeNote,
  isNewChatFirstTurn,
  type TurnContextState,
} from './turnContext';
import { pinForgeInstructions, type PinnedTurnInstructions } from './forgeInstructionsPin';
import { formatCompactionResumeNote } from '../compaction/compactionTypes';
import { localDate } from '../../util/localClock';
import { terminalCommandTracker } from '../../tools/TerminalCommandTracker';

/** The three turn services a prompt head reads: the fields of
 *  `ModelTurnContext` this snapshot needs, so the turn passes itself. */
export type TurnPromptSnapshotSource = Pick<
  ModelTurnContext,
  'remoteReach' | 'forgeLoader' | 'listMemoryLines'
> &
  Partial<Pick<ModelTurnContext, 'getConfig'>>;

/** The active terminal's working directory, as the block names it. */
function activeTerminalCwd(): string | undefined {
  const cwd = vscode.window.activeTerminal?.shellIntegration?.cwd;
  if (!cwd) return undefined;
  return cwd.scheme === 'file' ? cwd.fsPath : cwd.toString(true);
}

function memoryIndexFields(
  ctx: TurnPromptSnapshotSource,
  conv: ConversationRuntime,
): Pick<TurnContextState, 'memoryIndex' | 'memoryIndexMaxLines'> {
  const memoryIndex = isNewChatFirstTurn(conv.messages, conv.compaction)
    ? ctx.listMemoryLines?.()
    : undefined;
  const maxLines = ctx.getConfig?.().memories?.index_max_lines;
  return {
    ...(memoryIndex && memoryIndex.length > 0 ? { memoryIndex } : {}),
    ...(maxLines !== undefined ? { memoryIndexMaxLines: maxLines } : {}),
  };
}

/**
 * Builds the once-per-turn `TurnContextState` and pins the project
 * instructions beside it. `instructions` is returned as well as folded in:
 * the request's system prompt needs `instructions.system` every round.
 *
 * Side effect, and it runs last: `freezeTurnContextAndConsumeResumeNote`
 * writes the snapshot into the transcript and consumes
 * `conv.compaction.resumeNote`, so a later round cannot read it again.
 */
export function snapshotTurnPromptHead(
  ctx: TurnPromptSnapshotSource,
  conv: ConversationRuntime,
  activeFile: string | undefined,
  unattended: boolean,
  nextSuggestion = false,
): { turnContext: TurnContextState; instructions: PinnedTurnInstructions } {
  // Snapshot Layer C once per turn; rebuilding it per round would rewrite the prompt prefix.
  // Copy plan items so mid-turn `update_plan` changes appear on the next user turn only.
  const remoteChats = ctx.remoteReach?.(conv.id) ?? 0;
  const userTerminalCommands = terminalCommandTracker.recentUserCommands();
  const terminalCwd = userTerminalCommands.length > 0 ? activeTerminalCwd() : undefined;
  const instructions = pinForgeInstructions(conv, ctx.forgeLoader?.instructionsFor(activeFile));
  const turnContext: TurnContextState = {
    ...(nextSuggestion ? { nextSuggestion: true } : {}),
    ...(instructions.note ? { forgeInstructionsNote: instructions.note } : {}),
    activeFile,
    currentDate: localDate(),
    ...(userTerminalCommands.length > 0 ? { userTerminalCommands } : {}),
    ...(terminalCwd ? { activeTerminalCwd: terminalCwd } : {}),
    ...(conv.plan ? { plan: { items: [...conv.plan.items], updatedAt: conv.plan.updatedAt } } : {}),
    // Snapshotted with the rest of Layer C: a chat binding that changes
    // mid-turn must not rewrite the prompt near the head and cost this turn's
    // own tool rounds.
    ...(remoteChats > 0 ? { remoteChats } : {}),
    ...(unattended ? { unattended } : {}),
    // Read with the rest of the snapshot, from the chat's own record: the
    // approvals this chat raises answer themselves, so a question the model
    // asks with `ask_user` has nobody behind it.
    ...(chatClankerOn(conv) ? { clanker: true } : {}),
    compactionResume: formatCompactionResumeNote(conv.compaction?.resumeNote),
    ...memoryIndexFields(ctx, conv),
  };
  freezeTurnContextAndConsumeResumeNote(conv.messages, turnContext, conv.compaction);
  return { turnContext, instructions };
}
