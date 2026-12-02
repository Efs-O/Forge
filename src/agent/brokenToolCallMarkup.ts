import type { ChatMessage } from '../llm/types';

/** Detects unparsed tool-call markup and nudges the model to retry instead of ending the turn with it as an answer. */

/** Broken rounds in one run before the answer is accepted as the turn's end. */
export const MAX_BROKEN_TOOL_CALL_RETRIES = 1;

/** The internal user message that asks the model to try the call again. */
export const BROKEN_TOOL_CALL_NUDGE =
  'Your last message was tool-call markup that did not parse into a call, so nothing ran. ' +
  "Make the tool call again through the tool-calling interface, with the tool's name and its " +
  'JSON arguments, or answer in plain text if you are done.';

/**
 * True when the answer *is* tool-call markup rather than an answer.
 *
 * Whole positions only: a line that mentions `<tool_call>` mid-sentence is the
 * explanation the user asked for, and a closing tag in the middle of prose is
 * prose. Only an answer that opens or ends with the markup is a call that died.
 */
export function isBrokenToolCallAnswer(content: string): boolean {
  const trimmed = content.trim();
  return (
    trimmed.startsWith('<tool_call>') ||
    trimmed.startsWith('<function=') ||
    trimmed.endsWith('</tool_call>') ||
    trimmed.endsWith('</function>')
  );
}

/**
 * Push Forge's nudge when this round's answer is unparsed markup and this run
 * of rounds has not used its retry; report whether the loop should ask again.
 *
 * The budget is read off the transcript, not a loop counter: walking back over
 * the rounds since the last tool result or real user message, an earlier nudge
 * is there. So it resets exactly where the reasoning-stop counter resets — when
 * real work lands — and a mid-turn compaction cannot reset it and let a second
 * nudge through. A second broken answer ends the turn, so the retry cannot loop.
 */
export function nudgeBrokenToolCall(messages: ChatMessage[], content: string): boolean {
  if (
    !isBrokenToolCallAnswer(content) ||
    countNudgesInRun(messages) >= MAX_BROKEN_TOOL_CALL_RETRIES
  )
    return false;
  // Internal: the model and the session log need it; the sidebar must not
  // render Forge's nudge as something the user typed. Mid-turn as well, for the
  // prompt cache: the Layer C finders (`turnContext.ts`, `forgeInstructionsPin.ts`)
  // look for the last NON-midTurn user message, and the nudge is not one — the
  // turn opened before it. Found anyway, the live turn-context block folded into
  // the nudge, and left it again on the next turn: the wire bytes of a message in
  // the middle of the conversation changed, and every cached token behind it with
  // them (session 22f64367, `first_changed: 137`). Same pair of flags as the
  // elapsed-time note and the file-change reminder.
  messages.push({
    role: 'user',
    content: BROKEN_TOOL_CALL_NUDGE,
    internal: true,
    midTurn: true,
  });
  return true;
}

/**
 * Nudges already sent for this run. An assistant row is a round that said
 * nothing; a tool result means real work landed and the run is over; a
 * non-internal user row means the user spoke, which starts a fresh run.
 */
function countNudgesInRun(messages: readonly ChatMessage[]): number {
  let nudges = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!message) continue;
    if (message.role === 'assistant') continue;
    if (message.role !== 'user') return nudges;
    if (message.content === BROKEN_TOOL_CALL_NUDGE) nudges++;
    else if (message.internal !== true) return nudges;
  }
  return nudges;
}
