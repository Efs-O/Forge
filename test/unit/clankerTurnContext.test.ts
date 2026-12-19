/**
 * The Clanker line in the turn context (AGENT_HANDOFF_SIMPLIFY_PLAN.md E, S6).
 *
 * A Clanker chat never stops for an approval, but `ask_user` still reaches the
 * owner when someone is present. The old line said nobody answers ask_user, and
 * the model then stopped asking altogether (the 2026-12 silence). The line is
 * pinned whole, because the model reads it as the instruction it is, and it
 * arrives from the chat's own Clanker record rather than a flag a caller could
 * forget to pass.
 */
import { describe, expect, it } from 'vitest';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import { snapshotTurnPromptHead } from '../../src/sidebar/turn/turnPromptSnapshot';

const CLANKER_LINE =
  'Clanker is on in this chat: approvals are answered for you, and `ask_user` still ' +
  'reaches the owner when someone is present. Use it with a recommended option when ' +
  'a choice is really open; otherwise keep going.';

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

  it('does not tell an attended turn that nobody answers ask_user', () => {
    expect(frozenBlock(true)).not.toContain('nobody answers');
  });

  it('is not in the block for a chat without it', () => {
    expect(frozenBlock(false)).not.toContain('Clanker is on');
    expect(frozenBlock(undefined)).not.toContain('Clanker is on');
  });
});
