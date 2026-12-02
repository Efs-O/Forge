import { describe, expect, it } from 'vitest';
import { LARGE_BLOCK_MIN_LINES, commentStats } from '../../scripts/comment-report.mjs';

/** A file name only decides `.ts`/`.tsx` parsing here; nothing is read from disk. */
const TS = 'a.ts';

/** `count` line comments, `// line 1`, `// line 2`, … */
const lineComments = (count: number): string =>
  Array.from({ length: count }, (_, index) => `// line ${index + 1}`).join('\n');

describe('comment-report: physical lines', () => {
  it('counts every physical line, and no line for the final newline', () => {
    expect(commentStats('const a = 1;\n// one comment\nconst b = 2; // trailing\n', TS)).toEqual({
      totalLines: 3,
      commentLines: 2,
      blocks: [{ startLine: 2, lines: 1 }],
      largeBlocks: [],
      datedCommentLines: 0,
      commentLookingStringLines: 0,
    });
  });

  it('counts an empty file as no lines', () => {
    expect(commentStats('', TS)).toEqual({
      totalLines: 0,
      commentLines: 0,
      blocks: [],
      largeBlocks: [],
      datedCommentLines: 0,
      commentLookingStringLines: 0,
    });
  });

  it('reads a CRLF file as the same lines', () => {
    expect(commentStats('const a = 1;\r\n// one comment\r\nconst b = 2;\r\n', TS)).toEqual({
      totalLines: 3,
      commentLines: 1,
      blocks: [{ startLine: 2, lines: 1 }],
      largeBlocks: [],
      datedCommentLines: 0,
      commentLookingStringLines: 0,
    });
  });
});

describe('comment-report: comment lines', () => {
  it('counts every line a comment touches, including one after code', () => {
    // Lines 1 and 2 are a block comment, line 3 is code with a comment after it:
    // all three are comment lines, but only lines 1 and 2 are comment-only.
    expect(commentStats('/*\n * why\n */\nconst a = 1; // trailing\n', TS).commentLines).toBe(4);
  });

  it('finds a comment at the end of a file with no trailing newline', () => {
    expect(commentStats('const a = 1;\n/* bye */', TS)).toEqual({
      totalLines: 2,
      commentLines: 1,
      blocks: [{ startLine: 2, lines: 1 }],
      largeBlocks: [],
      datedCommentLines: 0,
      commentLookingStringLines: 0,
    });
  });

  it('counts a doc comment on an exported function', () => {
    expect(commentStats('/**\n * Does the thing.\n */\nexport const a = 1;\n', TS)).toEqual({
      totalLines: 4,
      commentLines: 3,
      blocks: [{ startLine: 1, lines: 3 }],
      largeBlocks: [],
      datedCommentLines: 0,
      commentLookingStringLines: 0,
    });
  });
});

describe('comment-report: blocks of comment-only lines', () => {
  it('calls a run of 8 comment-only lines a large block', () => {
    expect(LARGE_BLOCK_MIN_LINES).toBe(8);
    const source = `${lineComments(8)}\nconst x = 1;\n`;
    expect(commentStats(source, TS)).toEqual({
      totalLines: 9,
      commentLines: 8,
      blocks: [{ startLine: 1, lines: 8 }],
      largeBlocks: [{ startLine: 1, lines: 8 }],
      datedCommentLines: 0,
      commentLookingStringLines: 0,
    });
  });

  it('leaves a run of 7 comment-only lines out of the large blocks', () => {
    const source = `${lineComments(7)}\nconst x = 1;\n`;
    const stats = commentStats(source, TS);

    expect(stats.blocks).toEqual([{ startLine: 1, lines: 7 }]);
    expect(stats.largeBlocks).toEqual([]);
  });

  it('splits a run at a line that has code, even with a comment after it', () => {
    expect(commentStats('// one\n// two\nconst a = 1; // trailing\n// three\n', TS)).toEqual({
      totalLines: 4,
      commentLines: 4,
      blocks: [
        { startLine: 1, lines: 2 },
        { startLine: 4, lines: 1 },
      ],
      largeBlocks: [],
      datedCommentLines: 0,
      commentLookingStringLines: 0,
    });
  });

  it('counts a block comment spanning lines as one run', () => {
    expect(commentStats('/*\n * why\n */\nconst a = 1;\n', TS).blocks).toEqual([
      { startLine: 1, lines: 3 },
    ]);
  });
});

describe('comment-report: dated comment lines', () => {
  it('counts comment lines that carry a date, and not a date sitting in code', () => {
    const source = [
      '// changed 2026-11-01 here',
      'const a = 1; // fixed 2026-11-02 too',
      'const b = 2; // 2026-11',
      "const d = '2026-11-01'; // ok",
      '',
    ].join('\n');
    const stats = commentStats(source, TS);

    expect(stats.datedCommentLines).toBe(2);
    expect(stats.commentLines).toBe(4);
  });
});

describe('comment-report: comment-looking lines inside strings', () => {
  it('counts them separately, and not as comments', () => {
    const source = ['const prompt = `', '// step one', ' * step two', 'plain line', '`;', ''].join(
      '\n',
    );
    expect(commentStats(source, TS)).toEqual({
      totalLines: 5,
      commentLines: 0,
      blocks: [],
      largeBlocks: [],
      datedCommentLines: 0,
      commentLookingStringLines: 2,
    });
  });

  it('counts one in the part of a template after an expression', () => {
    expect(
      commentStats('const p = `head${x}\n// tail line`;\n', TS).commentLookingStringLines,
    ).toBe(1);
  });

  it('does not count a comment-looking line that is a real comment', () => {
    expect(commentStats('// step one\nconst a = 1;\n', TS)).toEqual({
      totalLines: 2,
      commentLines: 1,
      blocks: [{ startLine: 1, lines: 1 }],
      largeBlocks: [],
      datedCommentLines: 0,
      commentLookingStringLines: 0,
    });
  });
});
