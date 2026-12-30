/**
 * What goes out on the wire: the markup fallback Telegram forces, and the
 * preview cards the owner can turn back on. (see
 * docs/plans/telegram-audit-fixes-2026-12-30.md A3 / R-A3 and A5)
 */
import { describe, expect, it } from 'vitest';
import { TelegramOutbound } from '../../src/remote/TelegramOutbound';
import { TelegramApiError, TelegramChatQueue } from '../../src/remote/telegramSendQueue';
import { telegramVisibleLength } from '../../src/remote/telegramHtmlSplit';
import { TELEGRAM_TEXT_LIMIT } from '../../src/remote/TelegramText';

type Sent = { method: string; body: Record<string, unknown> };

/** A text send never downloads anything, so the fetch slot is never reached. */
const noFetch = (): never => {
  throw new Error('a Telegram text send must not fetch');
};

const PARSE_REFUSAL = new TelegramApiError(400, "Bad Request: can't parse entities");

/**
 * A recording Bot API call. `reply` sees each request in order and answers it;
 * the first argument is the queue the outbound lanes sends through.
 */
function outbound(
  reply: (sent: Sent[]) => unknown,
  linkPreviews = false,
  onError?: (message: string) => void,
): { sent: Sent[]; outbound: TelegramOutbound } {
  const sent: Sent[] = [];
  const call = async (method: string, body: Record<string, unknown>): Promise<unknown> => {
    const entry = { method, body };
    sent.push(entry);
    return reply(sent);
  };
  return {
    sent,
    outbound: new TelegramOutbound(
      call,
      noFetch,
      'token',
      new TelegramChatQueue(),
      linkPreviews,
      onError,
    ),
  };
}

describe('Telegram preview cards', () => {
  it('suppresses them on the two sends that accept them and nowhere else', async () => {
    const { sent, outbound: transport } = outbound(() => ({ message_id: 1 }));
    await transport.sendHtml('42', 'hello');
    await transport.editMessage('42', '1', 'hello');
    await transport.deleteMessage('42', '1');
    await transport.answerCallbackQuery('cb');
    expect(sent.map((entry) => entry.method)).toEqual([
      'sendMessage',
      'editMessageText',
      'deleteMessage',
      'answerCallbackQuery',
    ]);
    expect(sent[0]?.body.link_preview_options).toEqual({ is_disabled: true });
    expect(sent[1]?.body.link_preview_options).toEqual({ is_disabled: true });
    expect(sent[2]?.body.link_preview_options).toBeUndefined();
    expect(sent[3]?.body.link_preview_options).toBeUndefined();
  });

  it('carries them when the owner asks for previews', async () => {
    const { sent, outbound: transport } = outbound(() => ({ message_id: 1 }), true);
    await transport.sendHtml('42', 'hello');
    await transport.editMessage('42', '1', 'hello');
    expect(sent.map((entry) => entry.body.link_preview_options)).toEqual([undefined, undefined]);
  });
});

describe('Telegram markup refusal', () => {
  it('resends one refused chunk as plain text, exactly once', async () => {
    const errors: string[] = [];
    const { sent, outbound: transport } = outbound(
      (seen) =>
        seen.length === 1
          ? (() => {
              throw PARSE_REFUSAL;
            })()
          : { message_id: 7 },
      false,
      (message) => errors.push(message),
    );
    await expect(transport.sendHtml('42', '<b>bold &amp; italic</b>')).resolves.toEqual(['7']);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.body.parse_mode).toBe('HTML');
    // The resend carries no parse mode, so Telegram reads the tags as text.
    expect(sent[1]?.body.parse_mode).toBeUndefined();
    expect(String(sent[1]?.body.text)).toContain('bold & italic');
    expect(String(sent[1]?.body.text)).not.toContain('<b>');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("can't parse entities");
  });

  it('does not resend a second time when the plain text is refused too', async () => {
    const { sent, outbound: transport } = outbound(() => {
      throw PARSE_REFUSAL;
    });
    await expect(transport.sendHtml('42', '<b>x</b>')).rejects.toThrow(TelegramApiError);
    expect(sent).toHaveLength(2);
  });

  it('leaves a refusal that is not about markup alone', async () => {
    const { sent, outbound: transport } = outbound(() => {
      throw new TelegramApiError(403, 'Forbidden: bot was blocked by the user');
    });
    await expect(transport.sendHtml('42', '<b>x</b>')).rejects.toThrow(TelegramApiError);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body.parse_mode).toBe('HTML');
  });

  it('splits a long HTML keyboard message into parts that each fit', async () => {
    const { sent, outbound: transport } = outbound((seen) => ({ message_id: seen.length }));
    await transport.sendInlineKeyboard('42', `<b>${'x'.repeat(9_000)}</b>`, [], {
      parseMode: 'HTML',
    });
    expect(sent.length).toBeGreaterThan(2);
    for (const entry of sent) {
      expect(telegramVisibleLength(String(entry.body.text))).toBeLessThanOrEqual(
        TELEGRAM_TEXT_LIMIT,
      );
    }
    // Only the first part carries the buttons.
    expect(sent[0]?.body.reply_markup).toBeDefined();
    expect(sent[1]?.body.reply_markup).toBeUndefined();
  });

  it('falls back to plain text on a refused keyboard message too', async () => {
    const { sent, outbound: transport } = outbound((seen) =>
      seen.length === 1
        ? (() => {
            throw PARSE_REFUSAL;
          })()
        : { message_id: 9 },
    );
    await expect(
      transport.sendInlineKeyboard('42', '<b>pick one</b>', [], { parseMode: 'HTML' }),
    ).resolves.toBe('9');
    expect(sent).toHaveLength(2);
    expect(sent[1]?.body.parse_mode).toBeUndefined();
  });
});
