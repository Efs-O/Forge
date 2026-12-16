/** Counts and slices Unicode code points rather than UTF-16 units, so API
 * character limits neither reject valid text nor split surrogate pairs. Use
 * this owner for external character limits.
 */

/** Number of code points in `text` — what an API means by "characters". */
export function codePointLength(text: string): number {
  // `Array.from` iterates by code point, surrogate pairs included. A `/./gu`
  // match count is not equivalent because `.` skips line terminators. (see 3c093fc5)
  return Array.from(text).length;
}

/** First `limit` code points of `text`, never cutting a surrogate pair. */
export function sliceCodePoints(text: string, limit: number): string {
  if (limit <= 0) return '';
  // Code points never exceed code units, so a string already within the limit
  // needs no walking — and no risk of splitting a pair.
  if (text.length <= limit) return text;
  let units = 0;
  let seen = 0;
  for (const character of text) {
    if (seen === limit) break;
    units += character.length;
    seen += 1;
  }
  return text.slice(0, units);
}

/** Matches a lone surrogate: a high one not followed by its low half, or a
 * low one whose preceding character is not a high half. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Replaces every lone surrogate in `text` with one U+FFFD (a high not followed
 * by a low, a low not preceded by a high). Well-formed input is returned
 * unchanged. The lib is ES2022, so `String.prototype.toWellFormed` has no
 * typing here; this is the same behaviour.
 */
export function toWellFormedText(text: string): string {
  if (!/[\uD800-\uDFFF]/u.test(text)) return text;
  return text.replace(LONE_SURROGATE, '\uFFFD');
}

/**
 * The one `JSON.stringify` replacer every LLM request body passes, so a lone
 * surrogate anywhere in the history cannot leave the process as the escape
 * `\ud83d` — Strata decodes it and then fails to encode it as UTF-8, answering
 * HTTP 400 on every retry. String values go through `toWellFormedText`;
 * everything else passes through untouched.
 */
export const wellFormedJsonReplacer = (_key: string, value: unknown): unknown =>
  typeof value === 'string' ? toWellFormedText(value) : value;
