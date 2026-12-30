/** How a word's characters were quoted: `none` (bare), `single` ('…'),
 *  `double` ("…"), or `mixed` (bare with quotes, or both kinds). */
export type QuoteKind = 'none' | 'single' | 'double' | 'mixed';

/** A word as bash reads it: its text with the quotes removed, how it was
 *  quoted, and whether a backslash escaped one of its characters. */
export interface ShellWord {
  text: string;
  quote: QuoteKind;
  escaped: boolean;
}

/**
 * The regex-pattern layer of the shell gate-status detection: building the
 * whole-line capture-group source that matches an `echo`/`printf` printing a
 * saved `$?` status. Split out of `shellProgramPosition.ts` so that file keeps
 * the segment scan; `escapeRegExp` lives here because its only consumers are
 * these builders and `statusPattern`, which imports it back.
 */

/** Escape `text` for a regex. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** Every variable expansion in a line of text: `$name`, `${name}` or `$?`.
 *  The name match is greedy, so `$tch` never stands for `$tc`. */
const SHELL_REF = /\$\{[^}]*\}|\$\?|\$[A-Za-z_][A-Za-z0-9_]*/gu;

/** How many times the saved variable is referenced — case-sensitively, and
 *  never a longer name that starts with it (`$t` is not `$tc`). */
function countSavedRefs(text: string, varName: string): number {
  let count = 0;
  for (const match of text.matchAll(SHELL_REF)) {
    if (isSavedRef(match[0], varName)) count += 1;
  }
  return count;
}

/** Whether one expansion IS the saved variable: `$tc` or `${tc}`, never `$t`,
 *  `$tch`, or `$TC`. */
function isSavedRef(ref: string, varName: string): boolean {
  return ref === `$${varName}` || ref === `\${${varName}}`;
}

/** The pattern with the saved variable as capture group 1 and every other
 *  expansion `[^\n]*?`, so one combined line still carries each gate's own
 *  exit code (`echo "type-check exit: $tc, vitest exit: $vt"`). */
function substituteSavedRefs(text: string, varName: string): string {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(SHELL_REF)) {
    out += escapeRegExp(text.slice(last, match.index));
    out += isSavedRef(match[0], varName) ? '(\\d+)' : '[^\\n]*?';
    last = match.index + match[0].length;
  }
  return out + escapeRegExp(text.slice(last));
}

/** The pattern for `printf` printing the saved status: inside the format it
 *  prints through the same substitution; as an argument it maps to the
 *  `pos`-th conversion of the format (which must be `%d`/`%i`) and every
 *  other placeholder is `[^\n]*?`. Undefined outside the allowlist below. */
export function printfSavedPattern(words: ShellWord[], varName: string): string | undefined {
  const parsed = printfWords(words);
  if (parsed === undefined || !formatIsSound(parsed.format, varName)) return undefined;
  const { format, args } = parsed;
  const body = format.text.replace(/\\n$/u, '');
  if (countSavedRefs(body, varName) === 1) {
    return onlyStatusExpands(args, -1, varName) ? substituteSavedRefs(body, varName) : undefined;
  }
  const pos = args.findIndex((arg) => isStatusWord(arg, varName));
  if (pos < 0 || !onlyStatusExpands(args, pos, varName)) return undefined;
  return positionalPrintfPattern(body, pos, args.length);
}

/** The only unquoted redirect words printf may carry: a duplicate onto stdout
 *  or stderr, and stdin from or to /dev/null. Nothing else is stripped. */
const EXACT_REDIRECTS = new Set(['>&2', '1>&2', '2>&1', '</dev/null', '2>/dev/null']);

/** The only words that expand to exactly one word of known text: a literal
 *  with no expansion, backtick, backslash, glob, brace or `@`, and a
 *  double-quoted `"$NAME"` or `"${NAME}"` with an identifier name. */
const SPECIAL_LITERAL = /[$`\\*?[{}@]/u;
const QUOTED_IDENT = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/u;

/** Whether bash reads a `<`, `>` or `&` in the word as a redirection: one
 *  outside quotes, or one escaped with a backslash. */
function holdsBareRedirect(word: ShellWord): boolean {
  if (!/[<>&]/u.test(word.text)) return false;
  return word.escaped || (word.quote !== 'single' && word.quote !== 'double');
}

/** The printf words with the exact redirections removed, split into the format
 *  and the arguments: the positions counted over them are bash's positions.
 *  Undefined when a word holds another redirection, or there is no format. */
export function printfWords(
  words: ShellWord[],
): { format: ShellWord; args: ShellWord[] } | undefined {
  const kept: ShellWord[] = [];
  for (const word of words) {
    if (word.quote === 'none' && !word.escaped && EXACT_REDIRECTS.has(word.text)) continue;
    if (holdsBareRedirect(word)) return undefined;
    kept.push(word);
  }
  const [format, ...args] = kept;
  return format === undefined ? undefined : { format, args };
}

/** The text of a status word, exactly: `$?` for a direct status, `$NAME` or
 *  `${NAME}` for the saved one, bare or in double quotes. A single-quoted or
 *  escaped word is literal, and extra text (`$tc - 1`, `$((…))`) is an
 *  expression: none of those is the status. */
export function isStatusWord(word: ShellWord, varName: string | undefined): boolean {
  if (word.escaped || (word.quote !== 'none' && word.quote !== 'double')) return false;
  if (varName === undefined) return word.text === '$?';
  return word.text === `$${varName}` || word.text === `\${${varName}}`;
}

/** Whether an argument is one of the plain forms: a literal from the list
 *  above, or `"$NAME"` / `"${NAME}"` in double quotes. `"$@"`, `"${arr[@]}"`,
 *  `"${!p@}"`, positional and special parameters, unquoted `$x` and `$((…))`
 *  are refused. */
function isPlainArgument(word: ShellWord): boolean {
  if (word.quote === 'double' && !word.escaped && QUOTED_IDENT.test(word.text)) return true;
  return !SPECIAL_LITERAL.test(word.text);
}

/** Whether every argument except the one at `statusIndex` (-1: none) is a
 *  plain argument, and none of them carries the saved variable: the positions
 *  counted over the words are bash's positions. */
export function onlyStatusExpands(
  args: ShellWord[],
  statusIndex: number,
  varName?: string,
): boolean {
  return args.every(
    (arg, index) =>
      index === statusIndex ||
      (isPlainArgument(arg) && (varName === undefined || countSavedRefs(arg.text, varName) === 0)),
  );
}

/** Whether the format prints only text the pattern models. Its status
 *  references (`$?`, and the saved `$NAME` / `${NAME}`) are taken out; any `$`
 *  or backtick left, or an unquoted glob or brace, refuses it. A single-quoted
 *  format keeps every `$` literal, so none of them is a reference. */
export function formatIsSound(format: ShellWord, varName: string | undefined): boolean {
  const refs =
    varName === undefined
      ? /\$\?/gu
      : new RegExp(`\\$\\?|\\$\\{${varName}\\}|\\$${varName}(?![A-Za-z0-9_])`, 'gu');
  const residual = format.quote === 'single' ? format.text : format.text.replace(refs, '');
  if (/[$`]/u.test(residual)) return false;
  const bare = format.quote === 'none' || format.quote === 'mixed';
  return !(bare && /[*?[{}]/u.test(residual));
}

/** One printf conversion: `%%` (a literal percent, consuming no argument) or
 *  `%[flags][width|*][.(prec|*)][hjlLtz]*conv`. Flags, width and precision are
 *  optional; the length letters `hjlLtz` are skipped (`%ld` is a `d`). */
const PRINTF_SPEC = /%%|%[-+ #0']*(?:\*|\d+)?(?:\.(?:\*|\d*))?[hjlLtz]*[a-zA-Z]/gu;

/** The status slot of a `%d`/`%i`: optional padding and sign, then the digits
 *  as capture group 1 (`exit   0`, `0    |`, `+0` all read back as `0`). */
const TARGET_DIGITS = ' *[+ ]?(\\d+) *';

/** The pattern for `printf` printing the saved status as its `pos`-th
 *  argument, out of `argCount` arguments in all. Each conversion takes one
 *  argument, and each `*` width or precision takes one more before it (it
 *  prints nothing); `%%` takes none. The conversion at `pos` is the target only
 *  when it is `%d`/`%i` — it becomes `TARGET_DIGITS` (capture group 1). Every
 *  other printed argument is `[^\n]*?`. Undefined when no target sits at `pos`
 *  (a `%s` carrying the status, a `*` that takes it, or no conversion there),
 *  and when bash reuses the format for leftover arguments (`argCount` > the
 *  arguments one pass takes): the last printed line would then carry another
 *  argument's status. */
export function positionalPrintfPattern(
  body: string,
  pos: number,
  argCount: number,
): string | undefined {
  let ordinal = 0;
  let mapped = false;
  let out = '';
  let last = 0;
  for (const match of body.matchAll(PRINTF_SPEC)) {
    out += escapeRegExp(body.slice(last, match.index));
    const spec = match[0];
    last = match.index + spec.length;
    if (spec === '%%') {
      out += '%';
      continue;
    }
    ordinal += spec.split('*').length - 1;
    const isTarget = ordinal === pos && /[di]$/u.test(spec);
    if (isTarget) mapped = true;
    ordinal += 1;
    out += isTarget ? TARGET_DIGITS : '[^\\n]*?';
  }
  out += escapeRegExp(body.slice(last));
  if (argCount > ordinal) return undefined;
  return mapped ? out : undefined;
}

export { countSavedRefs, substituteSavedRefs };

/** What quoted or escaped the word a tokenizer is reading. */
export interface WordFlags {
  single: boolean;
  double: boolean;
  bare: boolean;
  escaped: boolean;
}

export function freshWordFlags(): WordFlags {
  return { single: false, double: false, bare: false, escaped: false };
}

/** Record which quote opened a quoted run of the word being read. */
export function markQuote(flags: WordFlags, quote: string): void {
  if (quote === "'") flags.single = true;
  else flags.double = true;
}

/** The quote kind of a finished word. */
export function quoteKind(flags: WordFlags): QuoteKind {
  if (!flags.single && !flags.double) return 'none';
  if (flags.bare || (flags.single && flags.double)) return 'mixed';
  return flags.single ? 'single' : 'double';
}
