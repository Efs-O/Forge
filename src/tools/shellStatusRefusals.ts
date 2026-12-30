/**
 * The conservative refusals of the gate-status evidence path (BL-114). Each
 * rule answers "is this shape one the status pattern can read exactly?" and
 * refuses (a false) when it is not sure. A refusal costs a nudge; a false credit
 * is the bug, so whole FAMILIES of shapes are refused, not one spelling at a
 * time: reserved words and state builtins as command words, function
 * definitions, background and process substitution, IFS anywhere, a CR that is
 * not a line ending, and command substitution. The words of the printing segment
 * must be plain ASCII the pattern models.
 */

import type { ShellWord } from './shellWords';

/** What the refusals read of one command part: its tokens (quotes removed), its
 *  words with their quoting, and the operator that ended it. */
export interface RefusalPart {
  tokens: string[];
  words: ShellWord[];
  sep: string;
}

/** Reserved words, and `!` (a negated status is inverted, not the gate's own).
 *  Each one changes what runs next, so a command that starts with one is never
 *  the plain program the pattern assumes. */
export const RESERVED_WORDS = new Set([
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'for',
  'select',
  'while',
  'until',
  'do',
  'done',
  'case',
  'esac',
  'function',
  '{',
  '}',
  '[[',
  '((',
  '!',
]);

/** Builtins that change shell state, or run code the line did not spell out. */
export const STATE_BUILTINS = new Set([
  'eval',
  'source',
  '.',
  'trap',
  'shopt',
  'set',
  'alias',
  'unalias',
  'declare',
  'typeset',
  'local',
  'readonly',
  'export',
  'unset',
  'read',
  'mapfile',
  'readarray',
  'enable',
  'builtin',
  'command',
  'exec',
  'let',
  'getopts',
  'coproc',
]);

/** Bash special shell variables (BL-114 REREVIEW6). A status saved into one of
 *  these changes what the shell does next (`PIPESTATUS=$?`, `SECONDS=$?`), so the
 *  name never carries the status. The prefixes cover `BASH_*`, `COMP_*`, `READLINE_*`. */
export const SPECIAL_VARIABLES = new Set([
  'PIPESTATUS',
  'HISTCMD',
  'GROUPS',
  'FUNCNAME',
  'RANDOM',
  'SRANDOM',
  'SECONDS',
  'LINENO',
  'OPTIND',
  'OPTARG',
  'BASHPID',
  'EPOCHSECONDS',
  'EPOCHREALTIME',
  'DIRSTACK',
  'PPID',
  'UID',
  'EUID',
  'SHLVL',
]);
export const SPECIAL_PREFIXES = ['BASH', 'COMP_', 'READLINE_'];

/** Whether a variable name is one of bash's special shell variables. */
export function isSpecialVariable(name: string): boolean {
  return SPECIAL_VARIABLES.has(name) || SPECIAL_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** Words that run the command after them, so the command word comes next:
 *  `time`, its `-p` flag, and a subshell's `(`. */
const INTRODUCERS = /^(?:time|-p|\(+)$/u;

/** Whether `tokens[at]` is skipped on the way to the command word: an introducer,
 *  or the `--` that ends `time`'s options (`time -- cmd`, `time -p -- cmd`). A `--`
 *  anywhere else is not skipped, so it stays the command word (BL-114 REREVIEW8). */
function introducerAt(tokens: string[], at: number): boolean {
  const token = tokens[at];
  if (INTRODUCERS.test(token)) return true;
  return token === '--' && at > 0 && (tokens[at - 1] === 'time' || tokens[at - 1] === '-p');
}

/** A leading `NAME=value` or `NAME+=value` word: not the command word. */
const LEADING_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/u;

/** Whether the command line holds a shape that can change which status the
 *  shell reports or prints, anywhere in the line:
 *  - a backslash-newline continuation (the line joins into a word the splitter
 *    did not see);
 *  - a CR that is not directly before a newline (bash does not treat it as a
 *    blank, so the words the splitter sees are not bash's words);
 *  - `IFS`, in any spelling bash can reach it (word splitting changes);
 *  - a function definition (`name()`, `name ()`), a process substitution
 *    (`>(`, `<(`) or a command substitution (`$(`, backtick): each runs code
 *    the line does not show, and its output can land in the printed words;
 *  - a command word that is a reserved word or a state builtin (`trap`,
 *    `shopt`, `eval`, `alias`, `read`, ...), reached through the `time`/`(`
 *    introducers and `time`'s `--` too;
 *  - an unquoted `<` or `>` in any part from the status capture on (`2>&1 printf
 *    -v`, `printf 2>&1 -v`, `test -v>/dev/null`): the redirection moves the words
 *    the token rules read (see `redirectionAfterCaptureRefused`);
 *  - `command -v` / `command -V`, `printf -v`, `exec` with a redirection, and
 *    `set -e` / `set -o errexit` (kept beside the builtin list: each one can
 *    follow a prefix word the command-word check does not look past);
 *  - a comment word (unquoted `#` at a word start): it swallows the rest of the
 *    line, including any later separator that would have run the echo. */
export function chainRefused(command: string, parts: ReadonlyArray<RefusalPart>): boolean {
  if (expansionRefused(command)) return true;
  if (/\\\r?\n/u.test(command)) return true;
  if (/\r(?!\n)/u.test(command)) return true;
  if (command.includes('IFS')) return true;
  if (parts.some((part) => part.words.some((word) => word.text.includes('IFS')))) return true;
  if (redirectionAfterCaptureRefused(parts)) return true;
  if (/\(\s*\)|[<>]\(|\$\(|`/u.test(command)) return true;
  if (/\bcommand\s+-[a-zA-Z]*[vV]/u.test(command)) return true;
  if (/\bexec\b[^\n;&|]*[<>]/u.test(command)) return true;
  if (/\bset\b[^\n;&|]*(?:\s[-+][a-zA-Z]*e|errexit)/u.test(command)) return true;
  return parts.some(
    (part) =>
      part.sep === '&' ||
      commandWordRefused(part.tokens) ||
      variableTestRefused(part.tokens) ||
      printfVariableRefused(part.tokens) ||
      part.words.some((word) => isCommentWord(word) || isSubscriptWord(word)),
  );
}

/** Expansion and quoting forms the status pattern does not model (BL-114 REREVIEW6,
 *  REREVIEW7):
 *  - `$'…'` (ANSI-C) and `$"…"` (locale) quoting, which the splitter reads as
 *    plain quotes, so its words no longer match bash's. Only an unquoted `$` counts:
 *    inside `'…'` or `"…"` the pair is plain text (`grep -E '\.ts$'`);
 *  - `$[…]` (old arithmetic), and `${…}` whose body is not a plain NAME: a
 *    subscript or an offset can run arithmetic that assigns (`${a[tc=0]}`);
 *  - `=(` (compound assignment);
 *  - `<<` that is not `<<<`: a heredoc body is read as command text.
 *  A subscript is refused where it is read as a word (`isSubscriptWord`) or
 *  consumed by a test (`variableTestRefused`), not by its spelling here. */
function expansionRefused(command: string): boolean {
  if (ansiQuoteRefused(command)) return true;
  return /\$\[|\$\{(?![A-Za-z_][A-Za-z0-9_]*\})|=\(|(?<!<)<<(?!<)/u.test(command);
}

/** Whether an unquoted `$` is directly followed by `'` or `"`. A backslash outside
 *  quotes escapes the next character; inside `'…'` nothing is special; inside
 *  `"…"` only a backslash escapes. */
function ansiQuoteRefused(command: string): boolean {
  let quote = '';
  for (let at = 0; at < command.length; at += 1) {
    const ch = command[at];
    if (quote === "'") {
      if (ch === "'") quote = '';
    } else if (ch === '\\') {
      at += 1;
    } else if (quote === '"') {
      if (ch === '"') quote = '';
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '$' && (command[at + 1] === "'" || command[at + 1] === '"')) {
      return true;
    }
  }
  return false;
}

/** A word bash may read as an array subscript: unquoted or mixed (a quoted part
 *  of the name breaks the spelling, not the meaning) and starting `name[`. A
 *  subscript in an assignment runs arithmetic that can assign (`tc[0]=0`). */
function isSubscriptWord(word: ShellWord): boolean {
  if (word.quote !== 'none' && word.quote !== 'mixed') return false;
  return /^[A-Za-z_][A-Za-z0-9_]*\[/u.test(word.text);
}

/** The index of a part's command word: the first token that is neither a leading
 *  `NAME=value` nor an introducer. -1 when the part has none. */
function commandWordIndex(tokens: string[]): number {
  return tokens.findIndex(
    (token, at) => !LEADING_ASSIGNMENT.test(token) && !introducerAt(tokens, at),
  );
}

/** The redirection rule (BL-114 REREVIEW9): from the first part that reads `$?`
 *  (the status capture, or a direct print of it) to the end of the line, a part
 *  that redirects is refused when the redirection can move the words the token
 *  rules read. That is a `test`/`[` part with any redirection (`test -v>/dev/null`,
 *  `[ -v x ] >/dev/null`), or a `printf`/`read` part where a redirection is
 *  followed by another word (`printf 2>&1 -v tc 0`, `read tc 2>/dev/null <<< 0`).
 *  A trailing redirection on `printf "exit %d" "$tc" >&2` moves no word, and a gate
 *  (`npm run ci > log 2>&1`) is not a reader of the status, so both stay credited.
 *  Parts before the capture are the gate and keep their own redirections. */
function redirectionAfterCaptureRefused(parts: ReadonlyArray<RefusalPart>): boolean {
  const capture = parts.findIndex((part) => part.tokens.some((token) => token.includes('$?')));
  if (capture < 0) return false;
  return parts.slice(capture).some((part) => readerRedirectionRefused(part.words));
}

/** Whether a redirection word (unquoted `<` or `>`, whole or glued). */
function isRedirectWord(word: ShellWord): boolean {
  return (word.quote === 'none' || word.quote === 'mixed') && /[<>]/u.test(word.text);
}

/** The program a part runs and its index: the first word that is not a
 *  redirection, its operand (for a bare operator such as `>`), a leading assignment
 *  or an introducer. */
function programAt(words: ReadonlyArray<ShellWord>): { name: string; at: number } | undefined {
  for (let at = 0; at < words.length; at += 1) {
    const word = words[at];
    if (isRedirectWord(word)) {
      if (/^[0-9]*(?:<<<|<<-?|>>|>\||[<>]&?|<>)$/u.test(word.text)) at += 1;
      continue;
    }
    if (LEADING_ASSIGNMENT.test(word.text) || INTRODUCERS.test(word.text)) continue;
    return { name: unescaped(word.text), at };
  }
  return undefined;
}

function readerRedirectionRefused(words: ReadonlyArray<ShellWord>): boolean {
  const first = words.findIndex(isRedirectWord);
  if (first < 0) return false;
  const program = programAt(words);
  if (program === undefined || first < program.at) return true;
  if (program.name === 'test' || program.name === '[') return true;
  if (program.name !== 'printf' && program.name !== 'read') return false;
  const lastPlain = plainWordIndexes(words).at(-1) ?? -1;
  return first < lastPlain;
}

/** Words that are not a redirection and not the file of a bare output operator
 *  (`> file`): a file name cannot be an assignment or an option. An input operand
 *  (`<<< 0`) is still a word, because `read` assigns from it. */
function plainWordIndexes(words: ReadonlyArray<ShellWord>): number[] {
  const indexes: number[] = [];
  words.forEach((word, at) => {
    if (isRedirectWord(word)) return;
    if (
      at > 0 &&
      isRedirectWord(words[at - 1]) &&
      /^[0-9]*(?:>>|>\||>&?|&>)$/u.test(words[at - 1].text)
    )
      return;
    indexes.push(at);
  });
  return indexes;
}

/** A token with its backslashes removed: `\-v`, `p\rintf` and `t\est` read as
 *  bash reads them. */
function unescaped(token: string): string {
  return token.replaceAll('\\', '');
}

/** A `test` or `[` part with a `-v` or `-R` word. Bash evaluates the subscript of
 *  the name it is given (`[ -v "${x}[tc=0]" ]`, `test -v a\[tc=0]`), so the
 *  consumer is refused, whatever spelling built the name (BL-114 REREVIEW7). */
function variableTestRefused(tokens: string[]): boolean {
  const at = commandWordIndex(tokens);
  if (at < 0) return false;
  const program = unescaped(tokens[at]);
  if (program !== 'test' && program !== '[') return false;
  return tokens.some((token) => /^-[vR]$/u.test(unescaped(token)));
}

/** A `printf` part whose first option is `-v` (assign to a variable), read from the
 *  tokens so quoting and backslashes cannot hide it (`printf "-v" tc 0`,
 *  `p\rintf -v`). */
function printfVariableRefused(tokens: string[]): boolean {
  const at = commandWordIndex(tokens);
  if (at < 0 || unescaped(tokens[at]) !== 'printf') return false;
  const next = tokens[at + 1];
  return next !== undefined && /^-[a-zA-Z]*v/u.test(unescaped(next));
}

/** Whether the command word of a part is refused. Leading assignments and the
 *  `time`/`(` introducers are skipped; the first other word decides. */
function commandWordRefused(tokens: string[]): boolean {
  for (let at = 0; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (LEADING_ASSIGNMENT.test(token)) continue;
    if (isRefusedWord(token)) return true;
    if (!introducerAt(tokens, at)) return false;
  }
  return false;
}

/** A reserved word, a state builtin (with or without a leading subshell `(`),
 *  or an arithmetic `((` / `[[` test. */
function isRefusedWord(token: string): boolean {
  // A backslash only quotes the next character: `\trap` and `tr\ap` both run `trap`.
  const plain = token.replaceAll('\\', '');
  return [token, plain].some((text) => {
    if (/^(?:\(\(|\[\[)/u.test(text)) return true;
    const bare = text.replace(/^\(+/u, '');
    return [text, bare].some((word) => RESERVED_WORDS.has(word) || STATE_BUILTINS.has(word));
  });
}

/** An unquoted, unescaped word that starts with `#`: bash reads it as a comment. */
function isCommentWord(word: ShellWord): boolean {
  if (!word.text.startsWith('#') || word.escaped) return false;
  return word.quote !== 'single' && word.quote !== 'double';
}

/** Whether the words of a printing segment are ones the pattern reads exactly:
 *  - every word is printable ASCII (a non-ASCII character or an odd whitespace
 *    is not what the pattern models);
 *  - no word starts with `#`;
 *  - an `echo` takes no leading option (`-n` would drop the newline, `-e` would
 *    read escapes);
 *  - a word with a `$` expansion is one double-quoted word with no escaped
 *    character; an `echo` one also has no backslash (echo prints `\n` literally).
 *    A printf format keeps its trailing `\n`, so its backslashes are checked by
 *    `printfFormatBody` instead, which strips that newline first. */
export function reportingWordsSound(program: string, words: ShellWord[]): boolean {
  const [first] = words;
  if (program === 'echo' && first !== undefined && first.text.startsWith('-')) return false;
  return words.every((word) => {
    if (!/^[\x20-\x7E]*$/u.test(word.text)) return false;
    if (word.text.startsWith('#')) return false;
    if (!word.text.includes('$')) return true;
    if (word.quote !== 'double' || word.escaped) return false;
    return program === 'printf' || !word.text.includes('\\');
  });
}
