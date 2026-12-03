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
