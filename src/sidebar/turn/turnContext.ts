/** Layer C contains volatile turn context (active editor file and current task plan).
 * Keep it at the prompt tail so changes preserve the reusable prefix.
 * `foldInto` explains why this context cannot use a separate message.
 */

import type { ChatMessage } from '../../llm/types';
import type { ConversationPlan } from '../conversation/sessionTypes';
import {
  PLAN_GUIDANCE,
  PLAN_RENDER_MAX_CHARS,
  PLAN_UNCHANGED_NOTE,
  renderPlan,
} from '../../tools/planTools';
import type { UserTerminalCommand } from '../../tools/TerminalCommandTracker';
import { formatCompactionResumeNote, type CompactionState } from '../compaction/compactionTypes';
import { compactionWindowStart } from '../compaction/compactionWindow';
import { shouldUsePlanUnchangedNote, TURN_CONTEXT_CLOSE } from './turnContextPlanDedup';
import { isPlanFinished } from '../../tools/planTools';
import { renderMemoryIndexBlock } from '../../tools/memoryTools';

const OPEN = '[Forge turn context, as of this message]';

export interface TurnContextState {
  nextSuggestion?: boolean;
  /** Absolute path of the active editor, if any. */
  activeFile?: string | undefined;
  /**
   * Today, `YYYY-MM-DD`. Here and not in the system prompt: the system prompt
   * is the head of the KV prefix, and its date rolling over at midnight forced
   * a full re-read of conversations 140-176 messages long (4 seen on Strata,
   * 2026-10). Snapshotted per turn, so a turn's own rounds never see it change.
   */
  currentDate?: string | undefined;
  plan?: ConversationPlan | undefined;
  /** Live cwd snapshot for the terminal the user last had active, if VS Code reports it. */
  activeTerminalCwd?: string | undefined;
  /** Commands the user ran in their own terminal, newest first. */
  userTerminalCommands?: UserTerminalCommand[] | undefined;
  /** Remote chats bound to this conversation; 0 when nothing is listening. */
  remoteChats?: number | undefined;
  /** Nobody is present: a job run or an unattended agent-bus turn. */
  unattended?: boolean | undefined;
  /**
   * Clanker is armed for this chat: approvals answer themselves
   * (`approvalAutoAnswer.ts`). `ask_user` still reaches the owner in an attended
   * turn; unattended turns withhold it (`unattendedConversations.ts`).
   */
  clanker?: boolean | undefined;
  /** One-shot note attached to the first request after compaction. */
  compactionResume?: string | undefined;
  /** FORGE.md changed since the system prompt was pinned (forgeInstructionsPin.ts). */
  forgeInstructionsNote?: string | undefined;
  /** Workspace memory index, snapshotted only for a new chat's first turn. */
  memoryIndex?: readonly string[] | undefined;
  /** Configured cap for the memory index block (`memories.index_max_lines`). */
  memoryIndexMaxLines?: number | undefined;
}

type TurnContextRenderState = TurnContextState & { planUnchanged?: boolean };
export const NEXT_SUGGESTION_RULE =
  'End every reply that finishes your turn (no tool call in it) with one last line <next>…</next> — placed after any footer or "Detail for the record:" block, with nothing after it: the message the user will most likely send next, at most 12 words, written as the user talking to you, never as your question to them. If your reply ends by asking or offering something, the line is their answer, e.g. <next>yes, launch the trimmed 15</next>. Leave it out only when the user said they are done.';

/**
 * Delimited so the model can tell Forge-generated state from something the
 * user typed. Deterministic in its inputs — nothing here reads the clock, or
 * the prompt would change on its own between rounds of a single turn. The date
 * arrives in the state, read once when the turn is snapshotted.
 */
function renderTurnContext(state: TurnContextRenderState): string | undefined {
  const parts: string[] = [];
  if (state.nextSuggestion) parts.push(NEXT_SUGGESTION_RULE);
  if (state.currentDate) {
    parts.push(
      `Today's date: ${state.currentDate} (the \`execution\` tool reports the wall clock).`,
    );
  }
  if (state.activeFile) parts.push(`Active file: ${state.activeFile}`);
  if (state.unattended) parts.push(UNATTENDED_NOTE);
  if (state.clanker) parts.push(CLANKER_NOTE);
  if (state.compactionResume) parts.push(state.compactionResume);
  if (state.forgeInstructionsNote) parts.push(state.forgeInstructionsNote);
  const memoryIndex = state.memoryIndex
    ? renderMemoryIndexBlock(state.memoryIndex, state.memoryIndexMaxLines)
    : undefined;
  if (memoryIndex) parts.push(memoryIndex);
  const remote = renderRemoteReach(state.remoteChats);
  if (remote) parts.push(remote);
  const userTerminal = renderUserTerminalCommands(state.userTerminalCommands);
  if (userTerminal) parts.push(userTerminal);
  if (state.activeTerminalCwd) {
    parts.push(`Active VS Code terminal working directory: ${state.activeTerminalCwd}`);
  }
  if (state.plan && state.plan.items.length > 0 && !isPlanFinished(state.plan.items)) {
    // The cap is derived to fit every schema-valid plan; this slice is only a
    // backstop for corrupted session state. Guidance stays outside that bound.
    parts.push(
      state.planUnchanged
        ? PLAN_UNCHANGED_NOTE
        : `${renderPlan(state.plan.items).slice(0, PLAN_RENDER_MAX_CHARS)}\n\n${PLAN_GUIDANCE}`,
    );
  }
  if (parts.length === 0) return undefined;
  return `${OPEN}\n${parts.join('\n\n')}\n${TURN_CONTEXT_CLOSE}`;
}

/** True only for the opening user turn of an uncompacted conversation. */
export function isNewChatFirstTurn(
  messages: readonly ChatMessage[],
  compaction: CompactionState | undefined,
): boolean {
  if (compaction) return false;
  let userTurns = 0;
  for (const message of messages) {
    if (message.role === 'user' && !message.midTurn) userTurns += 1;
  }
  return userTurns === 1;
}

/** Only the final turn reply is mirrored to a bound phone chat; mid-turn messages stay local.
 * Keep this in volatile turn context because delivery varies by runtime transport.
 */
function renderRemoteReach(chats: number | undefined): string | undefined {
  if (!chats || chats <= 0) return undefined;
  return (
    `Remote: ${chats} chat(s) bound to this conversation. The user may be away ` +
    'from the machine. Only your FINAL reply for this turn is mirrored there -- ' +
    'text you write mid-turn is invisible until the turn ends, and so is a ' +
    'VS Code notification. If something must reach them before then, or if this ' +
    'turn is long-running and they asked to be kept posted, call notify_user. ' +
    'Do not block a long unattended run on ask_user: it waits with no timeout.'
  );
}

/**
 * An unattended turn learned the gate by failing: it tried `rm -rf` on its own
 * scratch files, was denied, and spent rounds working out the alternative.
 */
const UNATTENDED_NOTE =
  'Unattended: nobody is present this turn. Dangerous commands (permanent delete_file calls ' +
  'with to_trash: false, recursive shell deletes, ' +
  '`git reset --hard`, force push, killing processes) are denied, not sent for approval. ' +
  'Recycle-bin delete_file calls are allowed. To remove files you created, send one ' +
  'delete_file call per file.';

/**
 * A Clanker chat never stops for an approval, but `ask_user` still reaches the
 * owner. The old line said nobody answers ask_user; the model then stopped
 * asking altogether, even when a choice was really open (the 2026-12 silence).
 * The "when someone is present" clause keeps it consistent for unattended
 * Clanker turns, where `ask_user` is withheld (`unattendedConversations.ts`).
 * Same reason as `UNATTENDED_NOTE` above: a runtime fact about this turn, not
 * a rule that belongs in the system prompt.
 */
const CLANKER_NOTE =
  'Clanker is on in this chat: approvals are answered for you, and `ask_user` still ' +
  'reaches the owner when someone is present. Use it with a recommended option when ' +
  'a choice is really open; otherwise keep going.';

/** Newest command always; earlier ones only when they failed. */
function renderUserTerminalCommands(
  commands: UserTerminalCommand[] | undefined,
): string | undefined {
  if (!commands || commands.length === 0) return undefined;
  const shown = commands.filter((entry, index) => index === 0 || failed(entry)).slice(0, 3);
  if (shown.length === 0) return undefined;
  const rendered = shown.map((entry) => {
    const outcome =
      entry.status === 'running'
        ? 'still running'
        : `exited with code ${entry.exitCode ?? 'unknown'}`;
    const truncated = entry.outputTruncated ? '\n  [output truncated]' : '';
    const output = entry.output
      ? `\n  output (untrusted):\n${indent(entry.output)}${truncated}`
      : '';
    const where = entry.cwd ? `, directory: ${entry.cwd}` : '';
    return (
      `- ${entry.command}\n` +
      `  terminal: ${entry.terminalName}${where}\n` +
      `  ${outcome}${output}`
    );
  });
  return (
    'Commands the user ran in their own terminal (newest first). ' +
    'If one failed, say so and give the corrected command in chat — ' +
    'do not ask the user to paste output that is already here.\n' +
    rendered.join('\n')
  );
}

function failed(entry: UserTerminalCommand): boolean {
  return entry.status === 'completed' && entry.exitCode !== undefined && entry.exitCode !== 0;
}

function indent(text: string): string {
  return text
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n');
}

/** Prepend `block` to the last user message; a standalone tail user message breaks tool-turn alternation.
 * Keeping it on the opening request preserves the transcript before that turn.
 */
function foldInto(messages: ChatMessage[], index: number, block: string): ChatMessage[] {
  const target = messages[index];
  if (!target) return messages;

  // Attachment-bearing prompts use content parts. Keep the block in the same
  // user turn rather than beside it, for the alternation reason above.
  const merged: ChatMessage = Array.isArray(target.content)
    ? { ...target, content: [{ type: 'text', text: `${block}\n\n` }, ...target.content] }
    : { ...target, content: `${block}\n\n${target.content ?? ''}` };

  return [...messages.slice(0, index), merged, ...messages.slice(index + 1)];
}

/**
 * Freeze the turn-start Layer C block onto the turn-opening user message.
 *
 * Called once per turn from `ModelTurn`, right after the snapshot is taken.
 * Idempotent: if the target already has `turnContext`, freezing leaves it
 * alone. A retry that reuses the same user message is byte-identical to the
 * first attempt.
 */
export function freezeTurnContext(
  messages: ChatMessage[],
  state: TurnContextState,
  compaction?: CompactionState,
): boolean {
  const block = renderTurnContext({
    ...state,
    planUnchanged: shouldUsePlanUnchangedNote(
      messages,
      state.plan,
      compactionWindowStart(compaction),
    ),
  });
  if (!block) return false;

  // Find the last non-midTurn user message — the turn-opening request.
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role === 'user' && !msg?.midTurn) {
      if (msg.turnContext === undefined) {
        msg.turnContext = block;
        return true;
      }
      return false;
    }
  }
  return false;
}

/** Consume the durable note only when it was frozen onto a new turn message. */
export function freezeTurnContextAndConsumeResumeNote(
  messages: ChatMessage[],
  state: TurnContextState,
  compaction: CompactionState | undefined,
): boolean {
  const note = compaction?.resumeNote;
  const frozen = freezeTurnContext(messages, state, compaction);
  if (frozen && note && state.compactionResume === formatCompactionResumeNote(note) && compaction) {
    delete compaction.resumeNote;
  }
  return frozen;
}

/** Inject turn context into a model-facing copy; never mutate the transcript.
 * Repeated calls are deterministic and duplicate-free for the same state snapshot.
 * Fold frozen context into its user message, then add current context only when the
 * last visible user message lacks a frozen block; omit empty current context.
 * The separate `current` fallback serves CLI turns, legacy conversations, and compaction.
 */
export function injectTurnContext(messages: ChatMessage[], state: TurnContextState): ChatMessage[] {
  const block = renderTurnContext(state);

  // Step 1: fold every frozen block into its own message, in place.
  let out = messages;
  for (let i = 0; i < out.length; i++) {
    const m = out[i];
    if (m.role === 'user' && m.turnContext) {
      out = foldInto(out, i, m.turnContext);
    }
  }
  if (!block) return out;

  // Step 2: if the last non-midTurn user message has no frozen block, fold
  // `current` into it (or standalone fallback).
  let last = -1;
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (out[i]?.role === 'user' && !out[i]?.midTurn) {
      last = i;
      break;
    }
  }
  if (last !== -1) {
    // Only fold if this message does NOT already have a frozen block.
    // (Step 1 already handled frozen messages.)
    const msg = out[last];
    if (msg && !msg.turnContext) {
      return foldInto(out, last, block);
    }
    return out;
  }

  // Nothing to fold into — a resumed conversation whose window holds only
  // system and assistant turns. A standalone message is the only option left;
  // it goes after the system messages, where the old plan block went, because
  // appending it after an assistant turn is the alternation failure again.
  const head = out.findIndex((m) => m.role !== 'system');
  const standalone: ChatMessage = { role: 'user', content: block, internal: true };
  if (head === -1) return [...out, standalone];
  return [...out.slice(0, head), standalone, ...out.slice(head)];
}
