import { describe, expect, it } from 'vitest';
import { headPrefixEnd, shapeBackgroundOutput } from '../../src/tools/backgroundExecutionTools';
import { readOutput } from '../../src/tools/backgroundOutput';
import type { ExecOutputOptions } from '../../src/tools/execHelpers';

/**
 * F2 regression (plan CONFIRMED_AUDIT_FIXES_PLAN, Phase 1): the `head_lines`
 * cursor is built from raw buffer offsets with the last shown line's
 * terminator INCLUDED, so LF, CRLF and lone-CR output all resume exactly at
 * the next line. The old rebuild-then-count path collapsed CRLF to LF and
 * dropped the terminator, drifting the cursor one character back per shown
 * line.
 */
describe('head_lines resume cursor (terminator-inclusive convention)', () => {
  const head2: ExecOutputOptions = { headLines: 2 };

  it('CRLF: cursor lands one past the second line terminator and resume is exact', () => {
    const text = 'line1\r\nline2\r\nline3\r\nline4';
    const end = text.length;
    const shaped = shapeBackgroundOutput(text, head2, 0, end);
    // "line1\r\n" (7) + "line2\r\n" (7) = 14, terminator included.
    expect(shaped.nextCursor).toBe(14);
    expect(shaped.text).toBe('line1\r\nline2\r\n');
    expect(shaped.truncated).toBe(true);
    // Resuming from the cursor via readOutput returns exactly the next lines,
    // with no duplicated characters and no lost `\r`.
    const resumed = readOutput(text, 0, shaped.nextCursor);
    expect(resumed.text).toBe('line3\r\nline4');
    expect(resumed.start).toBe(14);
    // A second head_lines poll on the resumed text converges to the end.
    const second = shapeBackgroundOutput(resumed.text, head2, resumed.start, end);
    expect(second.nextCursor).toBe(end);
    expect(second.text).toBe('line3\r\nline4');
    expect(second.truncated).toBe(false);
  });

  it('LF: same convention — consumed keeps the trailing newline, resume has no leading delimiter', () => {
    const text = 'line1\nline2\nline3\nline4';
    const end = text.length;
    const shaped = shapeBackgroundOutput(text, head2, 0, end);
    // Deliberate change from the old LF behaviour, which drifted one character
    // per shown line (cursor start + 11, resume re-read the `\n`).
    expect(shaped.text).toBe('line1\nline2\n');
    expect(shaped.nextCursor).toBe(12);
    const resumed = readOutput(text, 0, shaped.nextCursor);
    expect(resumed.text).toBe('line3\nline4');
  });

  it('truncated flips to honest when head_lines reaches the buffer end', () => {
    // Today `consumed.length < text.length` held spuriously (splitLines strips
    // the trailing newline): 11 shown of 12 bytes reported truncated: true
    // although nothing but the terminator remained. The pinned convention
    // includes the terminator, so the flag reports truthfully.
    const text = 'line1\nline2\n';
    const shaped = shapeBackgroundOutput(text, head2, 0, text.length);
    expect(shaped.text).toBe('line1\nline2\n');
    expect(shaped.nextCursor).toBe(12);
    expect(shaped.truncated).toBe(false);
    expect(readOutput(text, 0, shaped.nextCursor).text).toBe('');
  });

  it('a buffer with fewer lines than asked shows everything and stops at the end', () => {
    const text = 'only\r\none line\r\n';
    const shaped = shapeBackgroundOutput(text, { headLines: 5 }, 0, text.length);
    expect(shaped.text).toBe(text);
    expect(shaped.nextCursor).toBe(text.length);
    expect(shaped.truncated).toBe(false);
  });

  it('lone CR is not a boundary, so CR-only output is unchanged', () => {
    const text = 'a\rb\rc';
    // headPrefixEnd finds no `\n`, so the whole text is the prefix — exactly
    // what splitLines produced, since it never splits on a lone `\r`.
    expect(headPrefixEnd(text, 2)).toBe(text.length);
    const shaped = shapeBackgroundOutput(text, { headLines: 2 }, 0, text.length);
    expect(shaped.text).toBe(text);
    expect(shaped.nextCursor).toBe(text.length);
  });

  it('the max_output_chars clamp still applies to the head prefix', () => {
    const text = 'line1\nline2\nline3\n';
    // A mid-line cap (8 lands inside "line2"), so the clamp is exercised
    // away from a line boundary; resume continues mid-line, not at a seam.
    const options: ExecOutputOptions = { headLines: 3, maxChars: 8 };
    const shaped = shapeBackgroundOutput(text, options, 0, text.length);
    expect(shaped.text).toBe('line1\nli');
    expect(shaped.nextCursor).toBe(8);
    expect(shaped.truncated).toBe(true);
  });

  it('empty output shapes to an empty prefix at the same cursor', () => {
    const shaped = shapeBackgroundOutput('', head2, 7, 7);
    expect(shaped.text).toBe('');
    expect(shaped.nextCursor).toBe(7);
    expect(shaped.truncated).toBe(false);
  });
});
