#!/usr/bin/env node
/**
 * Report the comment numbers of a folder — a measure, never a gate.
 *
 * Phase 7 of `docs/plans/MAINTAINABILITY_PLAN.md` cuts comments across `src/`.
 * Before and after it, the same numbers say how much was cut:
 * `npm run comment:report` prints them, and it exits 0 whatever they show, so a
 * folder can get bigger while it is being understood without failing CI (owner
 * rule: no new caps).
 *
 * Comment ranges come from TypeScript, not from line matching: for every token,
 * `ts.getLeadingCommentRanges(text, token.pos)` and
 * `ts.getTrailingCommentRanges(text, token.end)`, de-duplicated by position.
 * That catches a doc comment, a line comment, a block comment spanning lines,
 * and a comment after code on the same line.
 *
 * The definitions below are the ones the report's numbers mean; `src/` has
 * prompt text inside template strings whose lines start with `//`, `/*` or `*`.
 * Those are strings, not comments, so they are counted separately and a comment
 * diet must not touch them.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DIR = join(REPO_ROOT, 'src');

/** A run of this many comment-only lines or more is a block worth cutting. */
export const LARGE_BLOCK_MIN_LINES = 8;

/** A comment line carrying a date, which the diet rubric questions. */
const DATED_RE = /\b20\d\d-\d\d-\d\d\b/u;

/** A line of prompt text that only looks like a comment. */
const COMMENT_LOOKING_LINE_RE = /^(\/\/|\/\*|\*)/u;

/** The token kinds whose text is a template literal's own text. */
const TEMPLATE_KINDS = new Set([
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
]);

/** Normalize path separators to POSIX `/` for deterministic output across OSes. */
function toPosix(filePath) {
  return filePath.replace(/\\/g, '/');
}

/** Fold CRLF to LF, so a file checked out with CRLF counts the same lines. */
function normalizeEol(text) {
  return text.replace(/\r\n/gu, '\n');
}

/**
 * Every comment range in the file, in source order, de-duplicated by position.
 *
 * The same recipe `scripts/comment-diet-check.mjs` uses to find directives:
 * comments are trivia, so they are read back off token positions, leading from
 * each token's `pos` and trailing from each token's `end`. The walk must reach
 * *tokens*, not just nodes: `node.forEachChild` skips them, and a comment
 * before a block's `}` is leading trivia of that token, so a `forEachChild`
 * walk reads 35 of the ~100 comment lines in `src/agent/fileChangeReminder.ts`.
 *
 * @param {string} text - EOL-normalized source text.
 * @param {ts.SourceFile} sf
 * @returns {{pos: number, end: number}[]}
 */
function commentRanges(text, sf) {
  /** @type {Map<number, ts.CommentRange>} */
  const found = new Map();
  const add = (ranges) => {
    for (const range of ranges ?? []) if (!found.has(range.pos)) found.set(range.pos, range);
  };
  const visit = (node) => {
    add(ts.getLeadingCommentRanges(text, node.pos));
    add(ts.getTrailingCommentRanges(text, node.end));
    for (const child of node.getChildren(sf)) visit(child);
  };
  visit(sf);
  return [...found.values()].sort((a, b) => a.pos - b.pos);
}

/**
 * Every leaf token of the file in source order. Walked from the AST rather than
 * scanned, so a template literal keeps its text as one token instead of being
 * cut at the `}` of a `${...}` expression.
 *
 * @param {string} text
 * @param {ts.SourceFile} sf
 * @returns {{kind: number, text: string, start: number, end: number}[]}
 */
function leafTokens(text, sf) {
  /** @type {{kind: number, text: string, start: number, end: number}[]} */
  const out = [];
  const visit = (node) => {
    const children = node.getChildren(sf);
    if (children.length === 0) {
      const start = node.getStart(sf);
      out.push({ kind: node.kind, text: text.slice(start, node.end), start, end: node.end });
      return;
    }
    for (const child of children) visit(child);
  };
  visit(sf);
  return out;
}

/** 0-based line index of an offset, given the offset each line starts at. */
function lineIndexOf(offset, lineStarts) {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (lineStarts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return low;
}

/**
 * The comment numbers for one file.
 *
 * - `totalLines`: physical lines. A final newline does not add a line.
 * - `commentLines`: lines touched by at least one comment range.
 * - `blocks`: every maximal run of consecutive lines whose only non-whitespace
 *   content is comment, as `{ startLine, lines }` with `startLine` 1-based. A
 *   line with code and a comment after it is not a block line.
 * - `largeBlocks`: the same shape, only runs of `LARGE_BLOCK_MIN_LINES` or more.
 * - `datedCommentLines`: comment lines containing `2026-12-02`-shaped dates.
 * - `commentLookingStringLines`: lines inside a template literal whose text,
 *   trimmed, starts with `//`, `/*` or `*` — prompt text, not a comment.
 *
 * @param {string} sourceText
 * @param {string} [fileName='module.ts'] - decides `.ts`/`.tsx` and is used only
 *   for positions and parse errors.
 * @returns {{totalLines: number, commentLines: number,
 *   blocks: {startLine: number, lines: number}[],
 *   largeBlocks: {startLine: number, lines: number}[],
 *   datedCommentLines: number, commentLookingStringLines: number}}
 */
export function commentStats(sourceText, fileName = 'module.ts') {
  const text = normalizeEol(sourceText);
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);

  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const totalLines = lines.length;

  /** @type {number[]} */
  const lineStarts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') lineStarts.push(index + 1);
  }

  const ranges = commentRanges(text, sf);

  // Which lines a comment touches, and the comment spans on each of them.
  /** @type {Map<number, {start: number, end: number}[]>} */
  const spansByLine = new Map();
  for (const range of ranges) {
    const startLine = lineIndexOf(range.pos, lineStarts);
    const endLine = lineIndexOf(Math.max(range.pos, range.end - 1), lineStarts);
    for (let index = startLine; index <= endLine; index += 1) {
      const lineEnd = index + 1 < lineStarts.length ? lineStarts[index + 1] - 1 : text.length;
      const clipped = {
        start: Math.max(range.pos, lineStarts[index]),
        end: Math.min(range.end, lineEnd),
      };
      const spans = spansByLine.get(index);
      if (spans) spans.push(clipped);
      else spansByLine.set(index, [clipped]);
    }
  }

  // A comment line is comment-only when nothing but whitespace is left of it
  // once its comment spans are cut out.
  /** @type {Set<number>} */
  const commentOnly = new Set();
  for (const index of spansByLine.keys()) {
    const line = lines[index] ?? '';
    const lineStart = lineStarts[index] ?? 0;
    let remainder = '';
    let cursor = 0;
    for (const span of [...spansByLine.get(index)].sort((a, b) => a.start - b.start)) {
      const from = span.start - lineStart;
      const to = span.end - lineStart;
      remainder += line.slice(cursor, Math.max(cursor, from));
      cursor = Math.max(cursor, to);
    }
    remainder += line.slice(cursor);
    if (remainder.trim() === '') commentOnly.add(index);
  }

  /** @type {{startLine: number, lines: number}[]} */
  const blocks = [];
  let runStart = -1;
  let runLength = 0;
  const closeRun = () => {
    if (runLength > 0) blocks.push({ startLine: runStart + 1, lines: runLength });
    runStart = -1;
    runLength = 0;
  };
  for (let index = 0; index < totalLines; index += 1) {
    if (commentOnly.has(index)) {
      if (runLength === 0) runStart = index;
      runLength += 1;
    } else closeRun();
  }
  closeRun();

  const largeBlocks = blocks.filter((block) => block.lines >= LARGE_BLOCK_MIN_LINES);

  // Dated comment lines: comment lines (any comment line, block-only or not)
  // that carry a date. The date must sit in the comment, not in code that
  // happens to share the line.
  let datedCommentLines = 0;
  for (const [index, spans] of spansByLine) {
    const line = lines[index] ?? '';
    const lineStart = lineStarts[index] ?? 0;
    const commentText = [...spans]
      .sort((a, b) => a.start - b.start)
      .map((span) => line.slice(span.start - lineStart, span.end - lineStart))
      .join('\n');
    if (DATED_RE.test(commentText)) datedCommentLines += 1;
  }

  // Prompt text that only looks like a comment: lines a template literal
  // occupies, whose trimmed content opens with `//`, `/*` or `*`.
  /** @type {Set<number>} */
  const templateLines = new Set();
  for (const token of leafTokens(text, sf)) {
    if (!TEMPLATE_KINDS.has(token.kind)) continue;
    const startLine = lineIndexOf(token.start, lineStarts);
    const endLine = lineIndexOf(Math.max(token.start, token.end - 1), lineStarts);
    for (let index = startLine; index <= endLine; index += 1) templateLines.add(index);
  }
  let commentLookingStringLines = 0;
  for (const index of templateLines) {
    if (COMMENT_LOOKING_LINE_RE.test((lines[index] ?? '').trim())) commentLookingStringLines += 1;
  }

  return {
    totalLines,
    commentLines: spansByLine.size,
    blocks,
    largeBlocks,
    datedCommentLines,
    commentLookingStringLines,
  };
}

/** Recursively collect `.ts` and `.tsx` files under `dir`. */
function collectSourceFiles(dir) {
  const results = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectSourceFiles(full));
    else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')))
      results.push(full);
  }
  return results;
}

function main() {
  const targetDir = process.argv[2] ? resolve(process.argv[2]) : DEFAULT_DIR;
  const shownDir = toPosix(relative(REPO_ROOT, targetDir) || '.');

  let files = 0;
  let totalLines = 0;
  let commentLines = 0;
  let largeBlockLines = 0;
  let filesWithLargeBlocks = 0;
  let datedCommentLines = 0;
  let commentLookingStringLines = 0;
  /** @type {{lines: number, file: string, startLine: number}[]} */
  const large = [];

  for (const file of collectSourceFiles(targetDir).sort()) {
    const stats = commentStats(readFileSync(file, 'utf8'), file);
    files += 1;
    totalLines += stats.totalLines;
    commentLines += stats.commentLines;
    datedCommentLines += stats.datedCommentLines;
    commentLookingStringLines += stats.commentLookingStringLines;
    if (stats.largeBlocks.length > 0) filesWithLargeBlocks += 1;
    const shown = toPosix(relative(REPO_ROOT, file));
    for (const block of stats.largeBlocks) {
      largeBlockLines += block.lines;
      large.push({ lines: block.lines, file: shown, startLine: block.startLine });
    }
  }

  large.sort(
    (a, b) => b.lines - a.lines || a.file.localeCompare(b.file) || a.startLine - b.startLine,
  );
  const percent = totalLines === 0 ? '0.0' : ((commentLines / totalLines) * 100).toFixed(1);

  const out = [
    `comment-report: ${shownDir}`,
    `files ${files}`,
    `lines ${totalLines}`,
    `comment lines ${commentLines} (${percent}%)`,
    `large blocks ${large.length} (${largeBlockLines} lines) in ${filesWithLargeBlocks} files`,
    `dated comment lines ${datedCommentLines}`,
    `comment-looking string lines ${commentLookingStringLines}`,
    'largest blocks:',
  ];
  for (const block of large.slice(0, 10)) {
    out.push(`  ${block.lines}  ${block.file}:${block.startLine}`);
  }
  process.stdout.write(`${out.join('\n')}\n`);
  process.exitCode = 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
