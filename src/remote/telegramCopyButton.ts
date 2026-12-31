/**
 * The copy button a text message earns when its last fenced block is one short
 * line: the command or snippet the owner is most likely to want on the clipboard.
 *
 * One owner for both placements (`/view` and a delivered answer) because the rule
 * is the same at both: find the last complete fenced block, and offer it only when
 * it is a single line the Bot API can carry (1-256 characters).
 */
import { TELEGRAM_COPY_TEXT_LIMIT_CHARS, type TelegramCopyButton } from './telegramInlineKeyboard';

/** The label on a message whose code block is already the whole point. */
export const COPY_BUTTON_LABEL = 'Copy';

/** The label on a card whose command is the thing being copied. */
export const COPY_COMMAND_BUTTON_LABEL = 'Copy command';

/**
 * A card's copy button, when its command fits what the Bot API copies: one to
 * 256 characters. An empty command has nothing to copy and a longer one is not
 * worth a button the phone would have to truncate.
 */
export function telegramCopyCommandButton(command: string): TelegramCopyButton | undefined {
  if (command.length < 1 || command.length > TELEGRAM_COPY_TEXT_LIMIT_CHARS) return undefined;
  return { text: COPY_COMMAND_BUTTON_LABEL, copyText: command };
}

const FENCE = /^(`{3,}|~{3,})(.*)$/u;

/**
 * The copy button for `text`, or `undefined` when there is nothing worth copying:
 * no fenced block, a block of more than one line, an empty block, or one longer
 * than the Bot API's 256 characters.
 */
export function telegramCopyButton(
  text: string,
  decode?: (payload: string) => string,
): TelegramCopyButton | undefined {
  const block = lastFencedBlock(text);
  if (block === undefined) return undefined;
  const lines = block.split('\n');
  if (lines.length !== 1) return undefined;
  // Decoded before measuring: the Bot API counts the characters it copies, and
  // an HTML-escaped command can be far longer than what the chat renders.
  const raw = lines[0].trim();
  const command = decode ? decode(raw) : raw;
  if (command === '' || command.length > TELEGRAM_COPY_TEXT_LIMIT_CHARS) return undefined;
  return { text: COPY_BUTTON_LABEL, copyText: command };
}

/**
 * The contents of the last complete fenced block, fences removed.
 *
 * An unterminated fence is not a block: a message that ends mid-code has no
 * closed snippet to copy, and guessing at its end would copy half a line.
 */
function lastFencedBlock(text: string): string | undefined {
  const lines = text.split('\n');
  let open: { marker: string; start: number } | undefined;
  let last: string | undefined;
  for (const [index, line] of lines.entries()) {
    const fence = FENCE.exec(line.trim());
    if (!fence) continue;
    // The opening fence may carry a language tag, and it has to be remembered:
    // forgetting it would let its own closer open a new, wrong block.
    if (open === undefined) {
      open = { marker: fence[1][0], start: index };
      continue;
    }
    // A closing fence carries no language tag, and a different marker inside the
    // block is content, not a close.
    if (fence[1][0] !== open.marker || fence[2].trim() !== '') continue;
    last = lines.slice(open.start + 1, index).join('\n');
    open = undefined;
  }
  return last;
}
