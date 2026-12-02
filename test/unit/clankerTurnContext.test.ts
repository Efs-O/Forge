/**
 * The Clanker line in the turn context (AGENT_HANDOFF_SIMPLIFY_PLAN.md E, S6).
 *
 * A Clanker chat never stops for an approval, and `ask_user` waits for a person
 * who is not there to answer it. The model has to be told, or it asks and lets
 * the turn end with its own question open. The line is pinned whole, because the
 * model reads it as the instruction it is, and it arrives from the chat's own
 * Clanker record rather than a flag a caller could forget to pass.
 */
import { describe, expect, it } from 'vitest';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import { snapshotTurnPromptHead } from '../../src/sidebar/turn/turnPromptSnapshot';

const CLANKER_LINE =
  'Clanker is on in this chat: approvals are answered for you and nobody answers ask_user. ' +
  "Keep going without questions; when a choice is open, use this chat's model.";

/** What the turn-opening user message holds after one turn's snapshot. */
function frozenBlock(clanker: boolean | undefined): string | undefined {
  const conv = {
    id: 'clanker-context-chat',
    messages: [{ role: 'user', content: 'get a second opinion on the plan' }],
    ...(clanker === undefined ? {} : { clanker }),
  } as unknown as ConversationRuntime;
  snapshotTurnPromptHead({}, conv, undefined, false, false);
  return conv.messages[0].turnContext;
}

describe('the Clanker line in the turn context', () => {
  it('is in the block for a chat with Clanker armed', () => {
    expect(frozenBlock(true)).toContain(CLANKER_LINE);
  });

  it('is not in the block for a chat without it', () => {
    expect(frozenBlock(false)).not.toContain('Clanker is on');
    expect(frozenBlock(undefined)).not.toContain('Clanker is on');
  });
});
