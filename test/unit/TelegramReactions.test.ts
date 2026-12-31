/**
 * The reaction receipt on the sender's own message.
 *
 * Three invariants: a reaction is the only receipt an accepted prompt gets, so
 * a refused call must not throw into the turn; one refusal switches that chat
 * off for the rest of the window, because an old client or a group without
 * reaction rights would otherwise be asked again on every prompt; and the Bot
 * API takes the reaction as an array of ReactionType, never a bare emoji.
 */
import { describe, expect, it } from 'vitest';
import { TelegramChannel } from '../../src/remote/TelegramChannel';
import { REACTION_ACCEPTED, REACTION_COMPLETED } from '../../src/remote/telegramReactions';

type Call = { method: string; body: Record<string, unknown> };

/** A channel whose Bot API answers every call with `result`, or refuses with `description`. */
function channel(
  reply: (call: Call) => { ok: boolean; description?: string },
  onError?: (message: string) => void,
): { calls: Call[]; channel: TelegramChannel } {
  const calls: Call[] = [];
  return {
    calls,
    channel: new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      onError,
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const call = { method: String(_url).split('/').at(-1) ?? '', body };
        calls.push(call);
        const answer = reply(call);
        return {
          ok: answer.ok,
          status: answer.ok ? 200 : 400,
          json: async () =>
            answer.ok
              ? { ok: true, result: true }
              : { ok: false, description: answer.description ?? 'Bad Request' },
        };
      }) as typeof fetch,
    }),
  };
}

describe('Telegram prompt reactions', () => {
  it('marks the sender message with the reaction it is given', async () => {
    const { calls, channel: telegram } = channel(() => ({ ok: true }));
    await telegram.setReaction('7', '42', REACTION_ACCEPTED);
    await telegram.setReaction('7', '42', REACTION_COMPLETED);
    // The Bot API refuses a bare emoji with 400: the reaction is one typed
    // ReactionType, in an array.
    expect(calls).toEqual([
      {
        method: 'setMessageReaction',
        body: { chat_id: '7', message_id: 42, reaction: [{ type: 'emoji', emoji: '👀' }] },
      },
      {
        method: 'setMessageReaction',
        body: { chat_id: '7', message_id: 42, reaction: [{ type: 'emoji', emoji: '👍' }] },
      },
    ]);
  });

  it('reports one refusal, then stops reacting in that chat', async () => {
    const errors: string[] = [];
    const { calls, channel: telegram } = channel(
      () => ({ ok: false }),
      (message) => errors.push(message),
    );
    await telegram.setReaction('7', '42', REACTION_ACCEPTED);
    await telegram.setReaction('7', '43', REACTION_COMPLETED);
    expect(calls).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('chat 7');
  });

  it('reports one refusal when two reactions of one chat fail at once', async () => {
    const errors: string[] = [];
    const { calls, channel: telegram } = channel(
      () => ({ ok: false }),
      (message) => errors.push(message),
    );
    // Both calls are in flight before the first refusal lands, so both pass the
    // entry check; the failure path re-checks before reporting, once.
    await Promise.all([
      telegram.setReaction('7', '42', REACTION_ACCEPTED),
      telegram.setReaction('7', '43', REACTION_COMPLETED),
    ]);
    expect(calls).toHaveLength(2);
    expect(errors).toHaveLength(1);
  });

  it('keeps reacting in another chat after one chat refused', async () => {
    const { calls, channel: telegram } = channel((call) => ({ ok: call.body.chat_id !== '7' }));
    await telegram.setReaction('7', '42', REACTION_ACCEPTED);
    await telegram.setReaction('8', '43', REACTION_COMPLETED);
    await telegram.setReaction('8', '44', REACTION_ACCEPTED);
    expect(calls.map((call) => call.body.chat_id)).toEqual(['7', '8', '8']);
  });

  it('leaves a chat reacting when the record names no message id', async () => {
    const { calls, channel: telegram } = channel(() => ({ ok: true }));
    await telegram.setReaction('7', 'not-a-message-id', REACTION_ACCEPTED);
    await telegram.setReaction('7', '', REACTION_COMPLETED);
    expect(calls).toEqual([]);
    await telegram.setReaction('7', '45', REACTION_COMPLETED);
    expect(calls).toHaveLength(1);
  });
});
