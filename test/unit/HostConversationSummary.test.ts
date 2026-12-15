import { describe, expect, it } from 'vitest';
import { summarizeConversation } from '../../src/sidebar/hostConversationSummary';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';

/** The smallest chat the projection reads: id, title, timestamps, and what the test adds. */
function runtime(over: Record<string, unknown> = {}): ConversationRuntime {
  return {
    id: 'chat-a',
    title: 'Lane a',
    createdAt: 1,
    updatedAt: 2,
    messages: [],
    ...over,
  } as unknown as ConversationRuntime;
}

describe('the host-facing conversation summary', () => {
  it('says who started an agent chat, not only who named it', () => {
    expect(
      summarizeConversation(runtime({ origin_agent: 'claude', title_source: 'prompt' }), false, 0),
    ).toMatchObject({ originAgent: 'claude', titleSource: 'prompt' });
  });

  it('says nothing about the starter for a chat a person opened here', () => {
    const summary = summarizeConversation(runtime(), true, 1_000);
    expect((summary as unknown as Record<string, unknown>)['originAgent']).toBeUndefined();
    expect((summary as unknown as Record<string, unknown>)['openedBy']).toBeUndefined();
  });

  it('names the Forge chat that opened a lane chat, so `forge.sh who` can say it', () => {
    expect(summarizeConversation(runtime({ opened_by: 'opener-chat' }), false, 0)).toMatchObject({
      openedBy: 'opener-chat',
    });
  });
});
