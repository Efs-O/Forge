/**
 * The HTML splitter's contract: a chunk may not end inside a tag or an entity, a
 * tag left open at the cut is closed and then reopened with its attributes, and
 * what Telegram counts is visible text, not the markup around it.
 * (see docs/plans/telegram-audit-fixes-2026-12-30.md A3 / R-A3)
 */
import { describe, expect, it } from 'vitest';
import {
  splitTelegramHtml,
  telegramHtmlToPlain,
  telegramVisibleLength,
} from '../../src/remote/telegramHtmlSplit';
import { TELEGRAM_TEXT_LIMIT } from '../../src/remote/TelegramText';
import { toWellFormedText } from '../../src/util/codePoints';

const TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)[^>]*>/gu;

/** True when every tag a chunk opens is closed inside it, in order. */
function isBalanced(chunk: string): boolean {
  const stack: string[] = [];
  for (const match of chunk.matchAll(TAG_RE)) {
    const name = match[2] ?? '';
    if (match[1] === '/') {
      if (stack.pop() !== name) return false;
    } else if (!match[0].endsWith('/>')) {
      stack.push(name);
    }
  }
  return stack.length === 0;
}

/** True when no character in `chunk` was cut in half. */
function isWhole(chunk: string): boolean {
  return toWellFormedText(chunk) === chunk;
}

/**
 * Nothing may be lost by splitting: the tags a chunk reopens are markup, so the
 * readable text of the parts must equal the readable text of the whole.
 */
function expectNoTextLost(chunks: readonly string[], html: string): void {
  expect(telegramHtmlToPlain(chunks.join(''))).toBe(telegramHtmlToPlain(html));
}

describe('Telegram HTML splitting', () => {
  it('counts visible text, not markup, against the limit', () => {
    const html = `<b><i>${'x'.repeat(TELEGRAM_TEXT_LIMIT)}</i></b>`;
    expect(telegramVisibleLength(html)).toBe(TELEGRAM_TEXT_LIMIT);
    // The tags themselves cost nothing, so this whole message stays in one part.
    expect(splitTelegramHtml(html)).toEqual([html]);
  });

  it('splits one unit over the limit into parts that each fit', () => {
    const html = `<b><i>${'x'.repeat(TELEGRAM_TEXT_LIMIT + 1)}</i></b>`;
    const chunks = splitTelegramHtml(html);
    expect(chunks).toHaveLength(2);
    for (const chunk of chunks) {
      expect(telegramVisibleLength(chunk)).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
      expect(isBalanced(chunk)).toBe(true);
      expect(isWhole(chunk)).toBe(true);
    }
    expectNoTextLost(chunks, html);
  });

  it('closes and reopens an open tag with its attributes at the cut', () => {
    const html = `<blockquote expandable>${'x'.repeat(5_000)}</blockquote>`;
    const chunks = splitTelegramHtml(html);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.startsWith('<blockquote expandable>')).toBe(true);
    expect(chunks[0]?.endsWith('</blockquote>')).toBe(true);
    // The reopened tag keeps `expandable`, which is what makes it a quote bar.
    expect(chunks[1]?.startsWith('<blockquote expandable>')).toBe(true);
    expectNoTextLost(chunks, html);
  });

  it('keeps a link tag whole, including a `>` inside its href', () => {
    const href = 'https://example.com/x?a>b';
    const html = `<a href="${href}">${'y'.repeat(5_000)}</a>`;
    const chunks = splitTelegramHtml(html);
    expect(chunks[0]?.includes(`<a href="${href}">`)).toBe(true);
    expect(chunks[1]?.startsWith(`<a href="${href}">`)).toBe(true);
    expect(chunks[1]?.endsWith('</a>')).toBe(true);
    expectNoTextLost(chunks, html);
  });

  it('balances nested tags across a cut', () => {
    const html = `<b><code>${'z'.repeat(9_000)}</code></b>`;
    const chunks = splitTelegramHtml(html);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(isBalanced(chunk)).toBe(true);
    }
    expect(chunks[0]?.endsWith('</code></b>')).toBe(true);
    expect(chunks[1]?.startsWith('<b><code>')).toBe(true);
    expectNoTextLost(chunks, html);
  });

  it('never ends a part inside an entity, and honours the reserve', () => {
    const html = `<b>${'x'.repeat(4_090)}&amp;tail</b>`;
    const chunks = splitTelegramHtml(html, 2);
    expect(chunks).toHaveLength(2);
    // The cut lands between characters: the entity stays whole in the first part.
    expect(chunks[0]?.includes('&amp;')).toBe(true);
    expect(chunks[0]?.endsWith('</b>')).toBe(true);
    expect(chunks[1]?.startsWith('<b>')).toBe(true);
    for (const chunk of chunks) {
      expect(telegramVisibleLength(chunk)).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT - 2);
      expect(isWhole(chunk)).toBe(true);
    }
    expectNoTextLost(chunks, html);
  });

  it('keeps a surrogate pair whole at the cut', () => {
    // 4,095 units of text plus a pair: the pair cannot fit, so it moves whole.
    const html = `<b>${'x'.repeat(4_095)}\u{1F600}tail</b>`;
    const chunks = splitTelegramHtml(html);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.endsWith(`${'x'.repeat(4_095)}</b>`)).toBe(true);
    expect(chunks[1]?.startsWith('<b>\u{1F600}')).toBe(true);
    for (const chunk of chunks) {
      expect(isWhole(chunk)).toBe(true);
      expect(telegramVisibleLength(chunk)).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
    }
    expectNoTextLost(chunks, html);
  });

  it('returns one empty part for a message with no visible text', () => {
    expect(splitTelegramHtml('')).toEqual(['']);
    expect(splitTelegramHtml('<b></b>')).toEqual(['']);
  });

  it('keeps a stray angle bracket as visible text, not an empty tag', () => {
    // `< 5 >` is not a tag. Reading it as one pushed an empty name onto the open
    // stack, so the part closed with `</>` and those characters never counted as
    // visible text and never reached the plain-text fallback.
    expect(telegramVisibleLength('a < 5 > b')).toBe(9);
    expect(telegramHtmlToPlain('a < 5 > b')).toBe('a < 5 > b');
    expect(splitTelegramHtml('a < 5 > b')).toEqual(['a < 5 > b']);

    const html = `<b>${'x'.repeat(4_090)} < 5 >tail</b>`;
    const chunks = splitTelegramHtml(html);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(isBalanced(chunk)).toBe(true);
      expect(telegramVisibleLength(chunk)).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
    }
    expectNoTextLost(chunks, html);
  });

  it('reduces a chunk to plain text for the parse fallback', () => {
    expect(telegramHtmlToPlain('<b>bold &amp; <i>italic</i></b>')).toBe('bold & italic');
    expect(telegramHtmlToPlain('&lt;tag&gt; &quot;q&quot; &#39;s&#39;')).toBe('<tag> "q" \'s\'');
    // An entity Forge did not write is left as written: it was escaped content.
    expect(telegramHtmlToPlain('<b>&nbsp;</b>')).toBe('&nbsp;');
  });
});
