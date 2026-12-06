const TELEGRAM_TEXT_LIMIT = 4096;

/**
 * Splits text on Unicode code points so Telegram's message limit is respected.
 *
 * `reserve` holds back room for text the caller will still add to the first
 * part — the bubble gap — so a message that fills the limit does not grow a
 * two-character tail message once that text is prefixed.
 *
 * The result always holds at least one part (empty text yields `['']`), which is
 * why the return type says so: a caller that takes the first part to mean "the
 * head of the message" should not have to assert it.
 */
export function splitTelegramText(text: string, reserve = 0): [string, ...string[]] {
  if (!text) return [''];
  const limit = Math.max(1, TELEGRAM_TEXT_LIMIT - reserve);
  const chunks: string[] = [];
  let chunk = '';
  let characters = 0;
  for (const character of text) {
    if (characters === limit) {
      chunks.push(chunk);
      chunk = '';
      characters = 0;
    }
    chunk += character;
    characters += 1;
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
