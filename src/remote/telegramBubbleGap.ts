/** Adds a display-only gap before Telegram bubbles. Use U+2800 because Telegram
 * trims ordinary leading whitespace; outbox, audit, and speech retain plain text.
 */
import { WIDE_BLANK } from './TelegramStopButton';

/** One untrimmable empty line; the body starts just below it. */
const GAP = `${WIDE_BLANK}\n`;

/** Code points to reserve when splitting, so the gap cannot push a bubble over. */
export const BUBBLE_GAP_CHARS = [...GAP].length;

/**
 * Prefix `text` with the gap. Idempotent: a leading blank line — including one
 * this function added — is replaced, never stacked, so editing a live bubble a
 * hundred times leaves exactly one gap.
 */
export function withTelegramBubbleGap(text: string): string {
  return `${GAP}${text.replace(/^(?:[ \t\u00A0\u2800]*\r?\n)+/u, '')}`;
}
