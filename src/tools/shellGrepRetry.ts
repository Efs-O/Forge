/**
 * Recovery for the Git Bash `grep` abort (exit 134 / SIGABRT): when a
 * read-only bash command dies that way, `runShellForeground` re-runs the line
 * once with every retryable `grep` invocation's patterns merged into one
 * `grep -E -e 'p1|p2|…'`. The shell itself is what aborts — a plain spawn with
 * no Forge code in it aborts the same way — so Forge cannot fix the shell and
 * recovers the lost result instead.
 *
 * Measured 2026-12-18 with GNU grep 3.0: the abort needs `-i` and fires for
 * every shape carrying more than one pattern source (`-e`, `-f`, or several) or
 * a fixed-string matcher (`-F`), piped or not; `-E` does not rescue `-f`, and
 * keeping `-F` beside an injected `-E` is an exit-2 conflict. A retryable
 * invocation is one carrying `-i` plus a fixed-string matcher, a `-f` file, or
 * at least two pattern sources.
 *
 * Parsing splits attached short-flag groups (`-iF` → `-i`, `-F`) and attached
 * value options (`-ealpha`, `-fX`, `-A3`), and long `=` forms (`--regexp=X`,
 * `--file=X`). Options that take a value (`GREP_VALUE_OPTIONS` plus the pattern
 * options `-e`/`--regexp` and `-f`/`--file`) never contribute their value as a
 * pattern (`-A 3` contributes no `3`). A bare positional is a pattern only when
 * no `-e`/`--regexp`/`-f`/`--file` was given; otherwise every positional is a
 * file. Tokens after a bare `--` are never options. The rewrite splices the RAW
 * command at each invocation's token positions, because `parseCommand` strips
 * quotes and parsed words cannot rebuild the command.
 *
 * Limitations, recorded not fixed:
 * - `egrep`/`fgrep` abort the same way but are not in `READ_ONLY_UNIX`, so they
 *   classify `normal` and the retry never reaches them.
 * - A downstream stage hides the abort: `grep -i -e a -e b | head -3` exits
 *   with `head`'s 0 and shows partial output, so no 134 is ever seen.
 * - Side-effect gate: read_only cannot see a script file or an external
 *   program, and a denylist of script spellings is open-ended (measured misses:
 *   `awk -f`/`--file`/`-fX`/`-i`/`--include`/`-l`/`--load`/`-E`/`--exec`,
 *   `sed -f 1p`, `file -C -m m.magic`). Every non-grep stage must therefore be
 *   a program on the reader allowlist, and a `sort` stage may carry no writer
 *   option. So a pipeline whose non-grep stage is awk/gawk/mawk, sed, file,
 *   find, rg, xargs, git or python returns null even when it classifies
 *   read_only: a safe miss that keeps the behaviour for those commands.
 */
import { readFileSync, statSync } from 'fs';
import * as path from 'path';
import { baseProgram } from './shellCommandTokens';
import { GREP_VALUE_OPTIONS } from './shellSecretReads';

/** Non-grep programs a retried pipeline may contain: each only reads its input. */
const READER_ALLOWLIST = new Set([
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
  'cut',
  'tr',
  'uniq',
  'rev',
  'tac',
  'nl',
  'echo',
  'printf',
  'sort',
]);

type MatcherKind = 'F' | 'E' | 'G' | 'P' | 'default';
const MATCHER_SHORT: Record<string, MatcherKind> = { F: 'F', E: 'E', G: 'G', P: 'P' };
const MATCHER_LONG: Record<string, MatcherKind> = {
  '--fixed-strings': 'F',
  '--extended-regexp': 'E',
  '--basic-regexp': 'G',
  '--perl-regexp': 'P',
};
/** Short grep value options: never a pattern (`-A 3`). -e/-f are pattern
 *  sources and handled apart from these. */
const SHORT_VALUE_OPTIONS = new Set(['m', 'A', 'B', 'C', 'd', 'D']);
/** Long grep switches (no value) that may be kept as written. An option
 *  outside this set and `GREP_VALUE_OPTIONS` is refused rather than guessed. */
const LONG_SWITCHES = new Set([
  '--ignore-case',
  '--no-ignore-case',
  '--invert-match',
  '--word-regexp',
  '--line-regexp',
  '--count',
  '--files-with-matches',
  '--files-without-match',
  '--line-number',
  '--byte-offset',
  '--with-filename',
  '--no-filename',
  '--only-matching',
  '--quiet',
  '--silent',
  '--binary',
  '--text',
  '--null',
  '--null-data',
  '--line-buffered',
  '--recursive',
  '--dereference-recursive',
  '--no-messages',
  '--unix-byte-offsets',
  '--initial-tab',
  '--color',
  '--colour',
]);
const SORT_WRITER_LONG = ['--output', '--compress-program', '--temporary-directory'];
const SORT_WRITER_SHORT = new Set(['o', 'T']);
/** sort's short options that take a value: a letter after one is its value. */
const SORT_VALUE_SHORT = new Set(['k', 't', 'S']);
const GREP_FILE_MAX_BYTES = 64 * 1024;
/** Non-empty, no regex metacharacter, no shell metacharacter, no whitespace:
 *  dropping `-F`/`-G`/`-P` and switching to `-E` cannot change what matches. */
const UNSAFE_PATTERN_CHAR = /[.*?+[\](){}^$\\|&;<>"'`!#~=\s]/u;

interface Token {
  raw: string;
  value: string;
  start: number;
  end: number;
}

interface Replacement {
  start: number;
  end: number;
  text: string;
}

type PatternSource = { kind: 'literal'; value: string } | { kind: 'file'; path: string };

interface GrepParse {
  hasIgnoreCase: boolean;
  matcher: MatcherKind;
  patternOptionCount: number;
  hasFileSource: boolean;
  sources: PatternSource[];
  positionals: Token[];
  /** Flags kept in order (groups split apart), and file operands kept after. */
  flags: string[];
  operands: string[];
  /** A bare `--` ended the options: it stays after the injected flags. */
  doubleDash: boolean;
}

function isWordBreak(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r';
}

/** Length of a bash control operator at `index`, or 0 when none starts there.
 *  `&>` opens a redirection and stays inside its word. */
function separatorLength(command: string, index: number): number {
  const ch = command[index];
  if (ch === '|') return command[index + 1] === '|' ? 2 : 1;
  if (ch === '&') {
    if (command[index + 1] === '&') return 2;
    return command[index + 1] === '>' ? 0 : 1;
  }
  return ch === ';' || ch === '\n' ? 1 : 0;
}

function scanSingleQuoted(command: string, start: number): { end: number; value: string } {
  const closing = command.indexOf("'", start);
  if (closing < 0) return { end: command.length, value: command.slice(start) };
  return { end: closing + 1, value: command.slice(start, closing) };
}

function scanDoubleQuoted(
  command: string,
  start: number,
): { end: number; value: string; complex: boolean } {
  let value = '';
  let complex = false;
  let index = start;
  while (index < command.length) {
    const ch = command[index] ?? '';
    const next = command[index + 1] ?? '';
    if (ch === '"') return { end: index + 1, value, complex };
    if (ch === '\\' && ['"', '\\', '$', '`'].includes(next)) {
      value += next;
      index += 2;
      continue;
    }
    if (ch === '\\' && next === '\n') {
      index += 2;
      continue;
    }
    if (ch === '`' || (ch === '$' && next === '(')) complex = true;
    value += ch;
    index += 1;
  }
  return { end: index, value, complex: true };
}

interface StageScan {
  stages: Token[][];
  complex: boolean;
  redirected: boolean;
}

/** One quoted run starting at `start` (after the opening quote): the text it
 *  adds, the index past its end, and whether it carried substitution syntax or
 *  was never closed. */
function scanQuoted(
  command: string,
  quote: string,
  start: number,
): { end: number; value: string; complex: boolean } {
  if (quote === "'") {
    const { end, value } = scanSingleQuoted(command, start);
    return { end, value, complex: end >= command.length && command[end - 1] !== "'" };
  }
  return scanDoubleQuoted(command, start);
}

/** One non-quote, non-separator character: the text to append and the step. */
function plainChar(ch: string, next: string): { text: string; step: number; complex: boolean } {
  if (ch === '\\' && next !== '' && next !== '\n') return { text: next, step: 2, complex: false };
  if (ch === '\\' && next === '\n') return { text: '', step: 2, complex: false };
  if (ch === '`' || (ch === '$' && (next === '(' || next === "'"))) {
    return { text: ch, step: 1, complex: true };
  }
  return { text: ch, step: 1, complex: false };
}

/** Split the raw command into pipeline stages of tokens, keeping each token's
 *  raw span. Quotes are stripped into `value`; substitution syntax (a backtick,
 *  `$(`, an unterminated quote) or any `<`/`>` marks the line refused, because
 *  a rewrite could not rebuild it soundly or a redirect may write. */
function scanStages(command: string): StageScan {
  const stages: Token[][] = [];
  let current: Token[] = [];
  let tokenStart = -1;
  let value = '';
  let complex = false;
  let redirected = false;
  const endToken = (end: number): void => {
    if (tokenStart < 0) return;
    current.push({ raw: command.slice(tokenStart, end), value, start: tokenStart, end });
    tokenStart = -1;
    value = '';
  };
  const endStage = (at: number): void => {
    endToken(at);
    if (current.length > 0) stages.push(current);
    current = [];
  };
  let index = 0;
  while (index < command.length) {
    const ch = command[index] ?? '';
    const next = command[index + 1] ?? '';
    const sep = separatorLength(command, index);
    if (sep > 0) {
      endStage(index);
      index += sep;
      continue;
    }
    if (isWordBreak(ch)) {
      endToken(index);
      index += 1;
      continue;
    }
    if (tokenStart < 0) tokenStart = index;
    if (ch === "'" || ch === '"') {
      const quoted = scanQuoted(command, ch, index + 1);
      value += quoted.value;
      if (quoted.complex) complex = true;
      index = quoted.end;
      continue;
    }
    if (ch === '<' || ch === '>') redirected = true;
    const plain = plainChar(ch, next);
    value += plain.text;
    if (plain.complex) complex = true;
    index += plain.step;
  }
  endStage(command.length);
  return { stages, complex, redirected };
}

function addLiteral(state: GrepParse, value: string): void {
  state.patternOptionCount += 1;
  state.sources.push({ kind: 'literal', value });
}

function addFileSource(state: GrepParse, filePath: string): void {
  state.patternOptionCount += 1;
  state.hasFileSource = true;
  state.sources.push({ kind: 'file', path: filePath });
}

/** One short option group (`-iF`, `-ealpha`, `-A3`, `-A 3`). Returns the last
 *  token index consumed, or null when the shape is refused. */
function stepShortOption(tokens: Token[], index: number, state: GrepParse): number | null {
  const value = tokens[index]?.value ?? '';
  for (let at = 1; at < value.length; at += 1) {
    const ch = value[at] ?? '';
    const matcher = MATCHER_SHORT[ch];
    if (matcher !== undefined) {
      state.matcher = matcher;
      continue;
    }
    if (ch === 'e' || ch === 'f' || SHORT_VALUE_OPTIONS.has(ch)) {
      const attached = value.slice(at + 1);
      const word = attached.length > 0 ? undefined : tokens[index + 1];
      const operand = attached.length > 0 ? attached : word?.value;
      if (operand === undefined) return null;
      if (ch === 'e') addLiteral(state, operand);
      else if (ch === 'f') addFileSource(state, operand);
      else state.flags.push(`-${ch}${attached.length > 0 ? operand : ` ${word?.raw ?? ''}`}`);
      return attached.length > 0 ? index : index + 1;
    }
    if (ch === 'i') state.hasIgnoreCase = true;
    state.flags.push(`-${ch}`);
  }
  return index;
}

/** One long option (`--regexp a`, `--regexp=a`, `--fixed-strings`). Returns
 *  the last token index consumed, or null when unrecognised. */
function stepLongOption(tokens: Token[], index: number, state: GrepParse): number | null {
  const token = tokens[index];
  if (token === undefined) return null;
  const { raw, value } = token;
  const equals = value.indexOf('=');
  const name = equals >= 0 ? value.slice(0, equals) : value;
  const inline = equals >= 0 ? value.slice(equals + 1) : undefined;
  const matcher = MATCHER_LONG[name];
  if (matcher !== undefined) {
    if (inline !== undefined) return null;
    state.matcher = matcher;
    return index;
  }
  if (name === '--regexp' || name === '--file') {
    const operand = inline ?? tokens[index + 1]?.value;
    if (operand === undefined) return null;
    if (name === '--regexp') addLiteral(state, operand);
    else addFileSource(state, operand);
    return inline !== undefined ? index : index + 1;
  }
  return stepKeptLongOption(tokens, index, state, name, raw, inline);
}

/** A recognised non-pattern long option: a value option keeps its operand
 *  (`--after-context 3`, `--after-context=3`), a switch stays as written, and
 *  `--color always` keeps its separate optional operand. Null when the value
 *  is missing or the name is unknown. */
function stepKeptLongOption(
  tokens: Token[],
  index: number,
  state: GrepParse,
  name: string,
  raw: string,
  inline: string | undefined,
): number | null {
  if (name === '--ignore-case') state.hasIgnoreCase = true;
  if (GREP_VALUE_OPTIONS.has(name)) {
    if (inline !== undefined) {
      state.flags.push(raw);
      return index;
    }
    const operand = tokens[index + 1];
    if (operand === undefined) return null;
    state.flags.push(raw, operand.raw);
    return index + 1;
  }
  if (!LONG_SWITCHES.has(name)) return null;
  state.flags.push(raw);
  if (name === '--color' || name === '--colour') {
    return inline === undefined && tokens[index + 1]?.value === 'always' ? index + 1 : index;
  }
  return index;
}

function parseGrepArgs(tokens: Token[]): GrepParse | null {
  const state: GrepParse = {
    hasIgnoreCase: false,
    matcher: 'default',
    patternOptionCount: 0,
    hasFileSource: false,
    sources: [],
    positionals: [],
    flags: [],
    operands: [],
    doubleDash: false,
  };
  let optionsEnded = false;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (!optionsEnded && token.value === '--') {
      optionsEnded = true;
      state.doubleDash = true;
      continue;
    }
    if (!optionsEnded && token.value.startsWith('-') && token.value.length > 1) {
      const next = token.value.startsWith('--')
        ? stepLongOption(tokens, index, state)
        : stepShortOption(tokens, index, state);
      if (next === null) return null;
      index = next;
      continue;
    }
    state.positionals.push(token);
  }
  return state;
}

function literalSafe(pattern: string): boolean {
  return pattern.length > 0 && !UNSAFE_PATTERN_CHAR.test(pattern);
}

/** Read a `-f` file into its pattern lines; null when unreadable, not a regular
 *  file, oversized, empty, or holding an empty line (a blank matches every row
 *  and the merged rewrite would drop it: measured, `grep -f` with a blank line
 *  exits 0 and the blank-less merge exits 1). */
function readPatternFile(filePath: string, cwd: string): string[] | null {
  const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
  try {
    const stats = statSync(resolved);
    if (!stats.isFile() || stats.size > GREP_FILE_MAX_BYTES) return null;
    const text = readFileSync(resolved, 'utf8');
    const body = text.endsWith('\n') ? text.slice(0, -1) : text;
    if (body.length === 0) return null;
    const lines = body.split(/\r?\n/u);
    if (lines.some((line) => line.length === 0)) return null;
    return lines;
  } catch {
    return null;
  }
}

function patternsFor(state: GrepParse, cwd: string): string[] | null {
  const patterns: string[] = [];
  for (const source of state.sources) {
    if (source.kind === 'literal') {
      patterns.push(source.value);
      continue;
    }
    const lines = readPatternFile(source.path, cwd);
    if (lines === null) return null;
    patterns.push(...lines);
  }
  return patterns;
}

/** First positional is a pattern only when no -e/--regexp/-f/--file was given;
 *  every remaining positional is a file operand to keep. */
function finalisePositionals(state: GrepParse): void {
  if (state.patternOptionCount === 0 && state.positionals.length > 0) {
    const first = state.positionals[0];
    if (first !== undefined) addLiteral(state, first.value);
    state.positionals = state.positionals.slice(1);
  }
  for (const positional of state.positionals) state.operands.push(positional.raw);
}

function isRetryable(state: GrepParse): boolean {
  if (!state.hasIgnoreCase) return false;
  return state.matcher === 'F' || state.hasFileSource || state.patternOptionCount >= 2;
}

function rebuild(programRaw: string, state: GrepParse, patterns: readonly string[]): string {
  const merged = [programRaw, ...state.flags, '-E', '-e', `'${patterns.join('|')}'`];
  if (state.doubleDash) merged.push('--');
  return [...merged, ...state.operands].join(' ');
}

/** Whether a `sort` stage runs no writer: `-o`/`-T` (bare, attached or grouped)
 *  and `--output`/`--compress-program`/`--temporary-directory`, abbreviations
 *  and `=` forms included, are refused. */
function sortArgsReadOnly(tokens: Token[]): boolean {
  for (let index = 1; index < tokens.length; index += 1) {
    const value = tokens[index]?.value ?? '';
    if (value === '--') return true;
    if (value.startsWith('--')) {
      const name = value.split('=')[0] ?? '';
      if (SORT_WRITER_LONG.some((w) => w.startsWith(name) || name.startsWith(w))) return false;
      continue;
    }
    if (!value.startsWith('-')) continue;
    for (let at = 1; at < value.length; at += 1) {
      const ch = value[at] ?? '';
      if (SORT_WRITER_SHORT.has(ch)) return false;
      if (SORT_VALUE_SHORT.has(ch)) {
        if (at + 1 >= value.length) index += 1;
        break;
      }
    }
  }
  return true;
}

type StageOutcome = { kind: 'keep' } | { kind: 'replace'; replacement: Replacement };

/** One stage's verdict: 'keep' (non-grep reader, or a grep with nothing to
 *  merge), a replacement, or null when the line must not be retried. */
function stageOutcome(stage: Token[], cwd: string): StageOutcome | null {
  const first = stage[0];
  if (first === undefined) return null;
  const program = baseProgram(first.value);
  if (program !== 'grep') {
    if (!READER_ALLOWLIST.has(program)) return null;
    if (program === 'sort' && !sortArgsReadOnly(stage)) return null;
    return { kind: 'keep' };
  }
  const state = parseGrepArgs(stage);
  if (state === null) return null;
  finalisePositionals(state);
  if (!isRetryable(state)) return { kind: 'keep' };
  const patterns = patternsFor(state, cwd);
  if (patterns === null || patterns.length === 0) return null;
  if (!patterns.every(literalSafe)) return null;
  const last = stage[stage.length - 1];
  if (last === undefined) return null;
  return {
    kind: 'replace',
    replacement: { start: first.start, end: last.end, text: rebuild(first.raw, state, patterns) },
  };
}

/**
 * Rewrite one bash command line for a retry, or null when it must not be
 * retried. Each retryable `grep` invocation's patterns become ONE
 * `grep -E -e 'p1|p2|…'` (matcher flags dropped, other flags and every file
 * kept); every non-grep stage must be on the reader allowlist (and a `sort`
 * stage free of writer options). Null for a redirect or substitution, an unsafe
 * pattern, an unreadable `-f` file, or an unchanged rewrite.
 */
export function retryGrepCommand(command: string, cwd = process.cwd()): string | null {
  const { stages, complex, redirected } = scanStages(command);
  if (complex || redirected || stages.length === 0) return null;
  const replacements: Replacement[] = [];
  for (const stage of stages) {
    const outcome = stageOutcome(stage, cwd);
    if (outcome === null) return null;
    if (outcome.kind === 'replace') replacements.push(outcome.replacement);
  }
  if (replacements.length === 0) return null;
  let rewritten = command;
  for (const { start, end, text } of [...replacements].sort((a, b) => b.start - a.start)) {
    rewritten = rewritten.slice(0, start) + text + rewritten.slice(end);
  }
  return rewritten === command ? null : rewritten;
}
