/**
 * Telegram's text limits, the one measure every Telegram length check uses, and
 * the plain-text splitter.
 *
 * Telegram counts message text and captions in UTF-16 code units after entity
 * parsing, not in the characters a reader counts: one emoji is two units. Counting
 * code points here let a caption walk past the API and be refused, and let a styled
 * notice be measured on a different ruler than the split that carries it, so both
 * limits and the measure live in this file and nothing else owns them.
 */

/** Telegram's per-message limit, in UTF-16 units of visible text. */
export const TELEGRAM_TEXT_LIMIT = 4_096;
/** Telegram's per-caption limit, in UTF-16 units. */
export const TELEGRAM_CAPTION_LIMIT = 1_024;

/** UTF-16 code units in `text`: what Telegram means by a message's length. */
export function utf16Length(text: string): number {
  return text.length;
}

/** First `limit` UTF-16 units of `text`, never cutting a surrogate pair. */
export function clipTelegramText(text: string, limit: number): string {
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  let units = 0;
  for (const character of text) {
    if (units + character.length > limit) break;
    units += character.length;
  }
  return text.slice(0, units);
}

/**
 * Splits plain text so every part fits Telegram's message limit.
 *
 * `reserve` holds back room for text the caller will still add to the first
 * part — the bubble gap — so a message that fills the limit does not grow a
 * two-character tail message once that text is prefixed.
 *
 * A surrogate pair never straddles the cut: a pair that no longer fits starts the
 * next part whole, which leaves the part before it short by the width of the pair
 * rather than ending on half a character. The result always holds at least one
 * part (empty text yields `['']`), which is why the return type says so: a caller
 * that takes the first part to mean "the head of the message" should not have to
 * assert it.
 */
export function splitTelegramText(text: string, reserve = 0): [string, ...string[]] {
  if (!text) return [''];
  const limit = Math.max(1, TELEGRAM_TEXT_LIMIT - reserve);
  const chunks: string[] = [];
  let chunk = '';
  let units = 0;
  for (const character of text) {
    // Only a part that already carries text is closed, so a code point wider than
    // the whole limit still goes out once instead of looping on an empty part.
    if (units > 0 && units + character.length > limit) {
      chunks.push(chunk);
      chunk = '';
      units = 0;
    }
    chunk += character;
    units += character.length;
  }
  if (chunk) chunks.push(chunk);
  const [first, ...rest] = chunks;
  return first === undefined ? [''] : [first, ...rest];
}

const FENCE_RE = /^\s*```/;
const HEADING_RE = /^#{1,6}\s+/;

/**
 * Drops markdown markers from a literal-text Telegram message: fence lines,
 * heading hashes, `**` bold and inline backticks. Lines inside a fence are
 * left untouched, so `**kwargs` or a C pointer survives.
 */
export function plainTelegramText(text: string): string {
  let inFence = false;
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    lines.push(
      inFence
        ? line
        : line
            .replace(HEADING_RE, '')
            .replace(/\*\*(\S(?:.*?\S)?)\*\*/g, '$1')
            .replace(/`([^`\n]+)`/g, '$1'),
    );
  }
  return lines.join('\n');
}
