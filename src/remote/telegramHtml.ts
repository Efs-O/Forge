/**
 * Telegram's HTML parse mode, escaped at one choke point.
 *
 * Owner of every Forge → Telegram rich-text send. The rule that makes rich text
 * safe is the same everywhere it is used: escape the whole message first, then
 * re-insert markup only for the spans Forge itself decided on. A model name, a
 * conversation title or a workspace path is content, never markup — the moment
 * one is trusted as HTML, an angle bracket in it silently eats the rest of the
 * message, and Telegram rejects the send with no clue which text did it.
 */
export function escapeTelegramHtml(text: string): string {
  return text.replace(/[&<>"']/gu, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

/**
 * Escapes the message whole, then hands each line back for markup.
 *
 * Every rich list Forge sends is built as plain text first and decorated
 * afterwards, line by line, against its own structure — a numbered entry, a
 * section label, a group heading. Escaping first is what makes that safe: by
 * the time `decorate` sees a line, every angle bracket in it is already an
 * entity, so nothing a conversation title or a model name contains can look
 * like the structure being matched.
 */
export function markupTelegramLines(
  text: string,
  decorate: (line: string, index: number) => string,
): string {
  return escapeTelegramHtml(text).split('\n').map(decorate).join('\n');
}

/**
 * The inverse of `escapeTelegramHtml`, for text a copy button hands back: what
 * the chat renders is the entity decoded, so what lands on the clipboard has to
 * be the same characters. `&amp;` is decoded last, or `&amp;lt;` would become
 * `<lt;` instead of `&lt;`.
 */
export function unescapeTelegramHtml(text: string): string {
  return text
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&#39;/gu, "'")
    .replace(/&amp;/gu, '&');
}

/** Bolds `Label:` at the head of a line, leaving the value it introduces plain. */
export function boldLineLabel(line: string, labels: ReadonlySet<string>): string {
  const match = /^([^:]+):(.*)$/u.exec(line);
  if (!match || !labels.has(match[1])) return line;
  return `<b>${match[1]}:</b>${match[2]}`;
}

/**
 * Sends `text` rich where the transport parses HTML, and unchanged where it
 * does not — the plain build is the source of truth, so a transport without
 * rich text never shows markup or escaping as literal characters.
 */
export async function sendRichText(
  channel: {
    send(
      chatId: string,
      text: string,
      options?: { signal?: AbortSignal; copyButton?: boolean },
    ): Promise<unknown>;
    sendHtml?(
      chatId: string,
      html: string,
      options?: { signal?: AbortSignal; copyButton?: boolean },
    ): Promise<unknown>;
  },
  chatId: string,
  text: string,
  decorate: (line: string, index: number) => string,
  options?: { signal?: AbortSignal; copyButton?: boolean },
): Promise<void> {
  if (channel.sendHtml) {
    await channel.sendHtml(chatId, markupTelegramLines(text, decorate), options);
    return;
  }
  await channel.send(chatId, text, options);
}
