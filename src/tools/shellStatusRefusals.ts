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
const SPECIAL_VARIABLES = new Set([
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
const SPECIAL_PREFIXES = ['BASH', 'COMP_', 'READLINE_'];

/** Whether a variable name is one of bash's special shell variables. */
export function isSpecialVariable(name: string): boolean {
  return SPECIAL_VARIABLES.has(name) || SPECIAL_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** Words that run the command after them, so the command word comes next:
 *  `time`, its `-p` flag, and a subshell's `(`. */
const INTRODUCERS = /^(?:time|-p|\(+)$/u;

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
 *    introducers too;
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
  if (/\(\s*\)|[<>]\(|\$\(|`/u.test(command)) return true;
  if (/\bcommand\s+-[a-zA-Z]*[vV]/u.test(command)) return true;
  if (/\bprintf\s+-[a-zA-Z]*v/u.test(command)) return true;
  if (/\bexec\b[^\n;&|]*[<>]/u.test(command)) return true;
  if (/\bset\b[^\n;&|]*(?:\s[-+][a-zA-Z]*e|errexit)/u.test(command)) return true;
  return parts.some(
    (part) => part.sep === '&' || commandWordRefused(part.tokens) || part.words.some(isCommentWord),
  );
}

/** Expansion and quoting forms the status pattern does not model (BL-114 REREVIEW6):
 *  - `$'…'` (ANSI-C) and `$"…"` (locale) quoting, which the splitter reads as
 *    plain quotes, so its words no longer match bash's;
 *  - `$[…]` (old arithmetic), and `${…}` whose body is not a plain NAME: a
 *    subscript or an offset can run arithmetic that assigns (`${a[tc=0]}`);
 *  - an identifier directly before `[` (`tc[0]=0`), an array subscript;
 *  - `=(` (compound assignment);
 *  - `<<` that is not `<<<`: a heredoc body is read as command text. */
function expansionRefused(command: string): boolean {
  return /\$['"[]|\$\{(?![A-Za-z_][A-Za-z0-9_]*\})|[A-Za-z0-9_]\[|=\(|(?<!<)<<(?!<)/u.test(command);
}

/** Whether the command word of a part is refused. Leading assignments and the
 *  `time`/`(` introducers are skipped; the first other word decides. */
function commandWordRefused(tokens: string[]): boolean {
  for (const token of tokens) {
    if (LEADING_ASSIGNMENT.test(token)) continue;
    if (isRefusedWord(token)) return true;
    if (!INTRODUCERS.test(token)) return false;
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
