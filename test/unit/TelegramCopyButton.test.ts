/**
 * The copy buttons of phase E: one on a shell approval card, one under the last
 * fenced block of a delivered message.
 *
 * Both placements read the same rule — a single line of 1 to 256 characters, the
 * Bot API's own `copy_text` limit — and both are checked at the boundary, because
 * a button Telegram would reject is a send that fails, not a button that shrinks.
 * The message rule is an opt-in: `/view` and answer delivery ask for it, and a
 * notice or an error never does.
 */
import { describe, expect, it } from 'vitest';
import { TelegramOutbound } from '../../src/remote/TelegramOutbound';
import { TelegramChatQueue } from '../../src/remote/telegramSendQueue';
import {
  COPY_BUTTON_LABEL,
  COPY_COMMAND_BUTTON_LABEL,
  telegramCopyButton,
  telegramCopyCommandButton,
} from '../../src/remote/telegramCopyButton';
import { telegramApprovalKeyboard } from '../../src/remote/telegramApprovalKeyboard';
import { TELEGRAM_COPY_TEXT_LIMIT_CHARS } from '../../src/remote/telegramInlineKeyboard';
import { unescapeTelegramHtml } from '../../src/remote/telegramHtml';

type Sent = { method: string; body: Record<string, unknown> };

/** A text send never downloads anything, so the fetch slot is never reached. */
const noFetch = (): never => {
  throw new Error('a Telegram text send must not fetch');
};

function outbound(reply: (sent: Sent[]) => unknown): { sent: Sent[]; outbound: TelegramOutbound } {
  const sent: Sent[] = [];
  const call = async (method: string, body: Record<string, unknown>): Promise<unknown> => {
    sent.push({ method, body });
    return reply(sent);
  };
  return {
    sent,
    outbound: new TelegramOutbound(
      call,
      noFetch,
      'token',
      new TelegramChatQueue(),
      false,
      undefined,
    ),
  };
}

const fenced = (body: string): string => `Run this:\n\n\`\`\`\n${body}\n\`\`\`\n`;

describe('copy button rule', () => {
  it('copies the single line of the last fenced block', () => {
    expect(telegramCopyButton(fenced('git status'))).toEqual({
      text: COPY_BUTTON_LABEL,
      copyText: 'git status',
    });
  });

  it('copies the last block when a message carries two', () => {
    const text = `${fenced('first')}\n\nthen:\n\n${fenced('second')}`;
    expect(telegramCopyButton(text)?.copyText).toBe('second');
  });

  it('offers nothing for a block that is not one line', () => {
    expect(telegramCopyButton(fenced('one\ntwo'))).toBeUndefined();
    expect(telegramCopyButton(fenced(''))).toBeUndefined();
    expect(telegramCopyButton(fenced('   '))).toBeUndefined();
  });

  it('offers nothing for an unterminated fence', () => {
    expect(telegramCopyButton('Run this:\n\n```\ngit status\n')).toBeUndefined();
  });

  it('reads a tagged opening fence and a tilde block', () => {
    expect(telegramCopyButton('```bash\ngit status\n```')?.copyText).toBe('git status');
    expect(telegramCopyButton('~~~\ngit status\n~~~')?.copyText).toBe('git status');
  });

  it('stops at the Bot API limit of 256 characters', () => {
    expect(TELEGRAM_COPY_TEXT_LIMIT_CHARS).toBe(256);
    expect(telegramCopyButton(fenced('a'.repeat(256)))?.copyText).toHaveLength(256);
    expect(telegramCopyButton(fenced('a'.repeat(257)))).toBeUndefined();
  });

  it('measures the decoded command, not the escaped source', () => {
    // 250 characters plus three `&amp;` entities: 265 raw characters, but the
    // chat copies 253. Measuring before decoding dropped this button.
    const escaped = `${'a'.repeat(250)}&amp;&amp;&amp;`;
    expect(escaped).toHaveLength(265);
    expect(telegramCopyButton(fenced(escaped), unescapeTelegramHtml)?.copyText).toHaveLength(253);
    // `&#39;` decodes to one character, so three of them still fit under 256.
    const quotes = `${'b'.repeat(250)}${'&#39;'.repeat(3)}`;
    expect(quotes).toHaveLength(265);
    expect(telegramCopyButton(fenced(quotes), unescapeTelegramHtml)?.copyText).toHaveLength(253);
    // Decoded past the limit, the button is still refused.
    const over = `${'a'.repeat(254)}&amp;&amp;&amp;`;
    expect(telegramCopyButton(fenced(over), unescapeTelegramHtml)).toBeUndefined();
  });
});

describe('approval card copy button', () => {
  it('carries the command as its copy payload', () => {
    const rows = telegramApprovalKeyboard('gate-1', { command: 'git status' });
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual([{ text: COPY_COMMAND_BUTTON_LABEL, copyText: 'git status' }]);
  });

  it('carries the shortest command that fits', () => {
    expect(telegramCopyCommandButton('x')).toEqual({
      text: COPY_COMMAND_BUTTON_LABEL,
      copyText: 'x',
    });
  });

  it('offers nothing when the command does not fit', () => {
    expect(telegramCopyCommandButton('')).toBeUndefined();
    expect(telegramCopyCommandButton('a'.repeat(256))).toEqual({
      text: COPY_COMMAND_BUTTON_LABEL,
      copyText: 'a'.repeat(256),
    });
    expect(telegramCopyCommandButton('a'.repeat(257))).toBeUndefined();
    expect(telegramApprovalKeyboard('gate-1', { command: '' })).toHaveLength(1);
    expect(telegramApprovalKeyboard('gate-1', { command: 'a'.repeat(257) })).toHaveLength(1);
  });

  it('puts the copy row below a rule offer', () => {
    const rows = telegramApprovalKeyboard('gate-1', {
      allowChat: true,
      command: 'git status',
    });
    expect(rows).toHaveLength(3);
    expect(rows[1]?.map((button) => button.text)).toEqual(['Allow for this chat']);
    expect(rows[2]).toEqual([{ text: COPY_COMMAND_BUTTON_LABEL, copyText: 'git status' }]);
  });
});

describe('copy buttons on the wire', () => {
  it('hangs the copy button when the caller opts in', async () => {
    const { sent, outbound: transport } = outbound(() => ({ message_id: 1 }));
    await transport.send('42', fenced('git status'), { copyButton: true });
    expect(sent).toHaveLength(1);
    // The fence markers are gone from the sent text: `plainTelegramText` strips
    // them. The button still copies the command, because it was read first.
    expect(String(sent[0]?.body.text)).not.toContain('```');
    expect(sent[0]?.body.reply_markup).toEqual({
      inline_keyboard: [[{ text: COPY_BUTTON_LABEL, copy_text: { text: 'git status' } }]],
    });
  });

  it('leaves a send unmarked without the opt-in, fenced block or not', async () => {
    const { sent, outbound: transport } = outbound(() => ({ message_id: 1 }));
    await transport.send('42', fenced('git status'));
    await transport.send('42', 'Forge: request completed.');
    expect(sent[0]?.body.reply_markup).toBeUndefined();
    expect(sent[1]?.body.reply_markup).toBeUndefined();
  });

  it('earns nothing when asked, without a fenced block', async () => {
    const { sent, outbound: transport } = outbound(() => ({ message_id: 1 }));
    await transport.send('42', 'Forge: request completed.', { copyButton: true });
    expect(sent[0]?.body.reply_markup).toBeUndefined();
  });

  it('decodes the entities an HTML send escapes, when asked', async () => {
    const { sent, outbound: transport } = outbound(() => ({ message_id: 1 }));
    await transport.sendHtml('42', fenced(`git commit -m &#39;done&#39;`), { copyButton: true });
    expect(sent[0]?.body.reply_markup).toEqual({
      inline_keyboard: [[{ text: COPY_BUTTON_LABEL, copy_text: { text: "git commit -m 'done'" } }]],
    });
  });

  it('leaves an HTML send unmarked without the opt-in', async () => {
    const { sent, outbound: transport } = outbound(() => ({ message_id: 1 }));
    await transport.sendHtml('42', fenced('git status'));
    expect(sent[0]?.body.reply_markup).toBeUndefined();
  });

  it('hangs the card command on the approval keyboard, not on the text', async () => {
    const { sent, outbound: transport } = outbound(() => ({ message_id: 1 }));
    // A card keeps its approval keyboard even when the caller asks for a copy
    // button: the fenced block in the text earns nothing beside it.
    await transport.send('42', fenced('git status'), {
      correlationId: 'gate-1',
      approvalCommand: 'git status',
      copyButton: true,
    });
    const markup = sent[0]?.body.reply_markup as {
      inline_keyboard: Array<Array<Record<string, unknown>>>;
    };
    expect(markup.inline_keyboard).toHaveLength(2);
    const labels = markup.inline_keyboard.flat().map((button) => button.text);
    expect(labels).not.toContain(COPY_BUTTON_LABEL);
    expect(markup.inline_keyboard[1]).toEqual([
      { text: COPY_COMMAND_BUTTON_LABEL, copy_text: { text: 'git status' } },
    ]);
  });

  it('drops the card copy row when the command is too long', async () => {
    const { sent, outbound: transport } = outbound(() => ({ message_id: 1 }));
    await transport.send('42', 'Forge: approval: shell', {
      correlationId: 'gate-1',
      approvalCommand: 'a'.repeat(257),
    });
    const markup = sent[0]?.body.reply_markup as { inline_keyboard: unknown[][] };
    expect(markup.inline_keyboard).toHaveLength(1);
  });
});
