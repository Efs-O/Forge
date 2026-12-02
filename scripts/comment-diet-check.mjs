#!/usr/bin/env node
/**
 * Prove that a "comment diet" commit changed nothing but comments.
 *
 * Phase 7 of `docs/plans/MAINTAINABILITY_PLAN.md` cuts comments across `src/`,
 * one folder per commit. A diet commit must not touch code, a string, or an
 * `eslint-disable*` / `prettier-ignore` line, and the only new thing it may
 * write is a `(see <sha>)` pointer. Checking that by reading the diff is what
 * a reviewer forgets to do, so this script does it: `--base HEAD~1` compares a
 * commit with its parent, after the commit is already made.
 *
 * The code is compared as a stream of tokens, not as text with comments
 * stripped by hand: comment-only whitespace and a changed string look the same
 * to a regex, and a diet commit is exactly the kind of commit where "I only
 * moved a comment" turns out to be wrong.
 *
 * The tokens come from walking the TypeScript AST to its leaves, NOT from
 * `ts.createScanner` (which the plan names): a scanner reads the `}` that ends
 * a `${...}` in a template string as a brace, not as the template's
 * continuation, so everything after an expression in a prompt template would be
 * compared wrong. AST leaves keep `TemplateHead` / `TemplateTail` /
 * `TemplateMiddle` as one token with its text, so template text — including the
 * prompt lines in `src/` that start with `//`, `/*` or `*` — is compared as
 * code, which is what they are.
 *
 * Comments themselves never reach the token stream: they are trivia attached to
 * a token's `pos`, and the only comment-shaped AST children (JSDoc) are skipped
 * by kind.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_BASE = 'HEAD';
const DEFAULT_SRC = 'src';

/** A comment makes this line a directive a diet commit may not move or reword. */
const DIRECTIVE_RE = /eslint-disable|prettier-ignore/u;

/** A `(see <sha>)` pointer added by a shortened comment. */
const SEE_SHA_RE = /\(see ([0-9a-f]{7,40})\)/gu;

/** Normalize path separators to POSIX `/` for deterministic output across OSes. */
function toPosix(filePath) {
  return filePath.replace(/\\/g, '/');
}

/**
 * Git hands back blob text with `\n` line endings while a working-tree file can
 * carry `\r\n` (`core.autocrlf` is `true` on this machine). Line endings are not
 * what a diet commit changes, and a multi-line template literal would otherwise
 * compare unequal for no reason, so both sides are compared with CRLF folded to
 * LF. Line and column numbers are unaffected: CR only ever sits at a line end.
 */
function normalizeEol(text) {
  return text.replace(/\r\n/gu, '\n');
}

function parseSourceFile(fileName, text) {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
}

/** Is this node (or a descendant of it) JSDoc, which is a comment, not code? */
function isJSDocKind(kind) {
  return kind >= ts.SyntaxKind.FirstJSDocNode && kind <= ts.SyntaxKind.LastJSDocNode;
}

/**
 * Every leaf token of the file in source order, with its exact text and
 * position. JSDoc subtrees are pruned; ordinary comments are never leaves.
 *
 * An empty argument or parameter list contributes a zero-width `SyntaxList`
 * leaf. Both sides of a comparison have the same ones, so it only makes a token
 * number in a problem message less obvious than it looks.
 *
 * @param {string} text - EOL-normalized source text.
 * @param {ts.SourceFile} sf - parsed file the text belongs to.
 * @returns {{kind: string, text: string, start: number, end: number}[]}
 */
function leafTokens(text, sf) {
  /** @type {{kind: string, text: string, start: number, end: number}[]} */
  const out = [];
  const visit = (node) => {
    if (isJSDocKind(node.kind)) return;
    const children = node.getChildren(sf);
    if (children.length === 0) {
      // `getStart`, not `pos`: `pos` is where the previous token ended, and so
      // holds the comments being compared away.
      const start = node.getStart(sf);
      out.push({
        kind: ts.SyntaxKind[node.kind] ?? String(node.kind),
        text: text.slice(start, node.end),
        start,
        end: node.end,
      });
      return;
    }
    for (const child of children) visit(child);
  };
  visit(sf);
  return out;
}

/**
 * Every code token of the file in order, comments excluded. Template heads,
 * middles and tails, string literals, regex literals and JSX text are tokens,
 * so their text is part of the comparison: a prompt line inside a template
 * string that starts with `//` is a string, and must count as code.
 *
 * @param {string} sourceText
 * @param {string} [fileName='module.ts'] - decides the language (`.ts`/`.tsx`)
 *   and is used only for positions and parse errors.
 * @returns {{kind: string, text: string}[]}
 */
export function codeTokens(sourceText, fileName = 'module.ts') {
  const text = normalizeEol(sourceText);
  const sf = parseSourceFile(fileName, text);
  return leafTokens(text, sf).map(({ kind, text: tokenText }) => ({ kind, text: tokenText }));
}

/**
 * Every comment range in the file, in source order, de-duplicated by position.
 *
 * Comments are trivia, so they are read back off the token positions:
 * `getLeadingCommentRanges` of each token's `pos` catches every comment that
 * starts a line, and `getTrailingCommentRanges` of each token's `end` catches
 * the ones that follow code on the same line.
 *
 * The walk must reach *tokens*, not just nodes: `node.forEachChild` skips them,
 * and a comment before a block's `}` is leading trivia of that token. Measured
 * on this repo, a `forEachChild` walk finds 35 of the ~100 comment lines in
 * `src/agent/fileChangeReminder.ts` — a missed directive would read as "no
 * directive here", which is the one thing this script must not do.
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
 * Every `eslint-disable*` or `prettier-ignore` comment, with its exact text and
 * how many code tokens precede it. Equal lists before and after mean every
 * directive is byte-identical and still sits at the same place in the code: a
 * directive that moved below the statement it disables keeps its text but
 * changes its token count, and a reworded one changes its text.
 *
 * @param {string} sourceText
 * @param {string} [fileName='module.ts']
 * @returns {{text: string, tokensBefore: number}[]}
 */
export function directives(sourceText, fileName = 'module.ts') {
  const text = normalizeEol(sourceText);
  const sf = parseSourceFile(fileName, text);
  const tokens = leafTokens(text, sf);
  return commentRanges(text, sf)
    .filter((range) => DIRECTIVE_RE.test(text.slice(range.pos, range.end)))
    .map((range) => ({
      text: text.slice(range.pos, range.end),
      tokensBefore: tokens.filter((token) => token.start < range.pos).length,
    }));
}

/**
 * Every sha written as `(see <sha>)` inside a comment.
 *
 * @param {string} sourceText
 * @param {string} [fileName='module.ts']
 * @returns {Set<string>}
 */
export function seeShas(sourceText, fileName = 'module.ts') {
  const text = normalizeEol(sourceText);
  const sf = parseSourceFile(fileName, text);
  /** @type {Set<string>} */
  const found = new Set();
  for (const range of commentRanges(text, sf)) {
    for (const match of text.slice(range.pos, range.end).matchAll(SEE_SHA_RE)) {
      found.add(match[1] ?? '');
    }
  }
  return found;
}

/** 1-based line and column of an offset in `text`, for a problem message. */
function locate(text, offset) {
  if (offset === undefined) return { line: null, column: null };
  const { line, character } = ts
    .createSourceFile('locate.ts', text, ts.ScriptTarget.Latest, true)
    .getLineAndCharacterOfPosition(offset);
  return { line: line + 1, column: character + 1 };
}

/**
 * The problems with one file's change, empty when it changed nothing but
 * comments.
 *
 * @param {{ oldText: string, newText: string, fileName?: string,
 *   shaExists?: (sha: string) => boolean }} change
 *   - `oldText` is the file at the base revision, `newText` the working-tree
 *   file. `shaExists` decides whether a `(see <sha>)` that the old text did not
 *   already have points at a real commit; it is called only for new shas.
 * @returns {{file: string, kind: string, message: string, [key: string]: unknown}[]}
 */
export function checkFile({ oldText, newText, fileName = 'module.ts', shaExists = () => true }) {
  /** @type {{file: string, kind: string, message: string, [key: string]: unknown}[]} */
  const problems = [];
  const oldNormalized = normalizeEol(oldText);
  const newNormalized = normalizeEol(newText);

  const oldTokens = leafTokens(oldNormalized, parseSourceFile(fileName, oldNormalized));
  const newTokens = leafTokens(newNormalized, parseSourceFile(fileName, newNormalized));
  const tokenCount = Math.max(oldTokens.length, newTokens.length);
  for (let index = 0; index < tokenCount; index += 1) {
    const before = oldTokens[index];
    const after = newTokens[index];
    if (before && after && before.kind === after.kind && before.text === after.text) continue;
    const oldPos = locate(oldNormalized, before?.start);
    const newPos = locate(newNormalized, after?.start);
    problems.push({
      file: fileName,
      kind: 'code-diff',
      index,
      oldToken: before?.text ?? null,
      newToken: after?.text ?? null,
      oldLine: oldPos.line,
      oldColumn: oldPos.column,
      newLine: newPos.line,
      newColumn: newPos.column,
      message:
        `${fileName}: code changed at token ${index} ` +
        `(old ${oldPos.line}:${oldPos.column} / new ${newPos.line}:${newPos.column}): ` +
        `${JSON.stringify(before?.text ?? null)} vs ${JSON.stringify(after?.text ?? null)}`,
    });
    break; // one report per file is enough to find the line to fix
  }

  const oldDirectives = directives(oldText, fileName);
  const newDirectives = directives(newText, fileName);
  const directiveCount = Math.max(oldDirectives.length, newDirectives.length);
  for (let index = 0; index < directiveCount; index += 1) {
    const before = oldDirectives[index];
    const after = newDirectives[index];
    if (before && after && before.text === after.text && before.tokensBefore === after.tokensBefore)
      continue;
    problems.push({
      file: fileName,
      kind: 'directive-diff',
      index,
      oldText: before?.text ?? null,
      newText: after?.text ?? null,
      oldTokensBefore: before?.tokensBefore ?? null,
      newTokensBefore: after?.tokensBefore ?? null,
      message:
        `${fileName}: directive ${index} moved or changed: ` +
        `old ${JSON.stringify(before?.text ?? null)} after ${before?.tokensBefore ?? 'no'} code tokens ` +
        `vs new ${JSON.stringify(after?.text ?? null)} after ${after?.tokensBefore ?? 'no'} code tokens`,
    });
  }

  const oldShas = seeShas(oldText, fileName);
  for (const sha of seeShas(newText, fileName)) {
    if (oldShas.has(sha)) continue; // already in the file: not this commit's claim
    if (shaExists(sha)) continue;
    problems.push({
      file: fileName,
      kind: 'unknown-sha',
      sha,
      message: `${fileName}: new (see ${sha}) is not a commit in this repository`,
    });
  }

  return problems;
}

/** Run git in the repo root and hand back stdout as text. */
function git(args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      // Git's own complaint about a missing sha or path would read as part of
      // the report; the problem line this script prints says it better.
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (allowFail) return null;
    throw error;
  }
}

/**
 * Does `sha` name a commit? `git cat-file -e <sha>^{commit}` exits 0 when it
 * does, and says nothing when it does not.
 *
 * @param {string} sha
 * @returns {boolean}
 */
export function shaExistsInRepo(sha) {
  return git(['cat-file', '-e', `${sha}^{commit}`], { allowFail: true }) !== null;
}

/** The `base:<path>` text of a file, or `null` when the base has no such file. */
function textAtBase(base, file) {
  return git(['show', `${base}:${file}`], { allowFail: true });
}

/** The working-tree text of a file, or `null` when it is not there. */
function textInTree(file) {
  const full = resolve(REPO_ROOT, file);
  if (!existsSync(full)) return null;
  return readFileSync(full, 'utf8');
}

/** The `.ts` / `.tsx` paths under `src/` that differ between `base` and the tree,
 * or `null` when git could not diff at all (a base that is not a revision). */
function changedSrcFiles(base) {
  const out = git(['diff', '-z', '--name-only', base, '--', DEFAULT_SRC], { allowFail: true });
  if (out === null) return null;
  return out
    .split('\0')
    .filter((file) => file !== '')
    .filter((file) => file.endsWith('.ts') || file.endsWith('.tsx'))
    .sort();
}

/** Parse `argv` into `{ base, files }`. */
export function parseArgs(argv) {
  let base = DEFAULT_BASE;
  const files = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--base') {
      base = argv[index + 1] ?? '';
      index += 1;
    } else if (arg.startsWith('--base=')) {
      base = arg.slice('--base='.length);
    } else {
      files.push(arg);
    }
  }
  return { base, files };
}

function main() {
  const { base, files } = parseArgs(process.argv.slice(2));
  if (base === '') {
    process.stderr.write('comment-diet-check: --base needs a revision\n');
    process.exitCode = 1;
    return;
  }
  const targets = files.length > 0 ? files : changedSrcFiles(base);
  if (targets === null) {
    // A silent "0 files, code unchanged" here would pass a diet commit whose
    // proof was never run.
    process.stderr.write(`comment-diet-check: cannot diff ${base} under ${DEFAULT_SRC}\n`);
    process.exitCode = 1;
    return;
  }

  const problems = [];
  let directivesInPlace = 0;
  let newShas = 0;

  for (const file of targets) {
    const shown = toPosix(file);
    const oldText = textAtBase(base, file);
    const newText = textInTree(file);

    if (oldText === null && newText !== null) {
      problems.push({
        file: shown,
        kind: 'file-added',
        message: `${shown}: added by this change; a comment-diet commit never adds a file`,
      });
      continue;
    }
    if (oldText !== null && newText === null) {
      problems.push({
        file: shown,
        kind: 'file-deleted',
        message: `${shown}: deleted by this change; a comment-diet commit never removes a file`,
      });
      continue;
    }
    if (oldText === null && newText === null) {
      problems.push({
        file: shown,
        kind: 'file-unreadable',
        message: `${shown}: not in ${base} and not in the working tree`,
      });
      continue;
    }

    directivesInPlace += directives(newText, shown).length;
    const oldShas = seeShas(oldText, shown);
    const newOnly = [...seeShas(newText, shown)].filter((sha) => !oldShas.has(sha));
    newShas += newOnly.length;

    problems.push(...checkFile({ oldText, newText, fileName: shown, shaExists: shaExistsInRepo }));
  }

  if (problems.length === 0) {
    process.stdout.write(
      `comment-diet-check: ${targets.length} files, code unchanged, ` +
        `${directivesInPlace} directives in place, ${newShas} new shas resolve\n`,
    );
    process.exitCode = 0;
    return;
  }

  process.stderr.write(`comment-diet-check: ${problems.length} problem(s):\n`);
  for (const problem of problems) process.stderr.write(`${problem.message}\n`);
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
