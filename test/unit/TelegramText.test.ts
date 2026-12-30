/**
 * Telegram counts message text and captions in UTF-16 code units, so these tests
 * pin the boundary at exactly that count and prove a cut never lands inside a
 * surrogate pair. (see docs/plans/telegram-audit-fixes-2026-12-30.md A2)
 */
import { describe, expect, it } from 'vitest';
import {
  clipTelegramText,
  splitTelegramText,
  TELEGRAM_CAPTION_LIMIT,
  TELEGRAM_TEXT_LIMIT,
  utf16Length,
} from '../../src/remote/TelegramText';
import { toWellFormedText } from '../../src/util/codePoints';

const PAIR = '\u{1F600}';

/** True when every character in `text` is whole: no lone surrogate survives. */
function isWellFormed(text: string): boolean {
  return toWellFormedText(text) === text;
}

describe('Telegram UTF-16 limits', () => {
  it('measures a message the way Telegram counts it', () => {
    expect(utf16Length('abc')).toBe(3);
    // One emoji is one character to a reader and two units to Telegram.
    expect(utf16Length(PAIR)).toBe(2);
    expect(TELEGRAM_TEXT_LIMIT).toBe(4_096);
    expect(TELEGRAM_CAPTION_LIMIT).toBe(1_024);
  });

  it('holds a message at exactly 4096 units and splits one unit over', () => {
    expect(splitTelegramText('x'.repeat(TELEGRAM_TEXT_LIMIT))).toHaveLength(1);
    const chunks = splitTelegramText('x'.repeat(TELEGRAM_TEXT_LIMIT + 1));
    expect(chunks.map((chunk) => chunk.length)).toEqual([4_096, 1]);
  });

  it('moves a pair that no longer fits to the next part whole', () => {
    const text = `${'x'.repeat(4_095)}${PAIR}tail`;
    const chunks = splitTelegramText(text);
    expect(chunks).toEqual([`${'x'.repeat(4_095)}`, `${PAIR}tail`]);
    expect(chunks.join('')).toBe(text);
    for (const chunk of chunks) {
      expect(isWellFormed(chunk)).toBe(true);
      expect(utf16Length(chunk)).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
    }
  });

  it('reserves room so the bubble gap cannot push a part over the limit', () => {
    const chunks = splitTelegramText('x'.repeat(9_000), 2);
    expect(chunks.every((chunk) => utf16Length(chunk) <= TELEGRAM_TEXT_LIMIT - 2)).toBe(true);
    expect(chunks.join('')).toBe('x'.repeat(9_000));
  });

  it('clips a caption at exactly 1024 units', () => {
    expect(
      clipTelegramText('x'.repeat(TELEGRAM_CAPTION_LIMIT), TELEGRAM_CAPTION_LIMIT),
    ).toHaveLength(TELEGRAM_CAPTION_LIMIT);
    expect(
      clipTelegramText('x'.repeat(TELEGRAM_CAPTION_LIMIT + 1), TELEGRAM_CAPTION_LIMIT),
    ).toHaveLength(TELEGRAM_CAPTION_LIMIT);
  });

  it('clips a caption without splitting the pair that straddles the cut', () => {
    // 512 pairs are 1,024 units; one unit less and the last pair cannot fit.
    const clipped = clipTelegramText(PAIR.repeat(512), TELEGRAM_CAPTION_LIMIT - 1);
    expect(clipped).toBe(PAIR.repeat(511));
    expect(isWellFormed(clipped)).toBe(true);
  });

  it('returns an empty clip for a non-positive limit', () => {
    expect(clipTelegramText('text', 0)).toBe('');
    expect(clipTelegramText('', TELEGRAM_CAPTION_LIMIT)).toBe('');
  });
});
