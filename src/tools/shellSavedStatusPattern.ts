/**
 * The regex-pattern layer of the shell gate-status detection: building the
 * whole-line capture-group source that matches an `echo`/`printf` printing a
 * saved `$?` status. Split out of `shellProgramPosition.ts` so that file keeps
 * the segment scan; `escapeRegExp` lives here because its only consumers are
 * these builders and `statusPattern`, which imports it back. The word model
 * (`ShellWord`, the quote flags) lives in `shellWords.ts`.
 */

import type { ShellWord } from './shellWords';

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

/** Variables proven to hold a status: `NAME=$?` once, and never written again.
 *  The caller decides which names qualify; they print 0-255, so they match a
 *  digit run and not free text. */
const NO_DIGIT_VARS: ReadonlySet<string> = new Set();

/** One status value: bash exit codes are 0-255, so one to three digits. */
const DIGIT_PLACEHOLDER = '[0-9]{1,3}';

/** What one expansion is in a pattern: the saved variable (the capture), a
 *  proven status variable (a digit run), or free text. */
function refKind(
  ref: string,
  varName: string,
  digitVars: ReadonlySet<string>,
): 'target' | 'digit' | 'free' {
  if (isSavedRef(ref, varName)) return 'target';
  const name = ref.startsWith('${') ? ref.slice(2, -1) : ref.slice(1);
  return digitVars.has(name) ? 'digit' : 'free';
}

/** Whether the capture and a digit placeholder touch with only digits between
 *  them, in either order (`$tc$vt`, `$vt$tc`, `$tc5$vt`). A digit run cannot
 *  say where the status ends, so the capture would read a wrong status. */
function touchingDigitPlaceholder(
  refs: RegExpMatchArray[],
  kinds: string[],
  text: string,
): boolean {
  for (let i = 0; i < refs.length; i += 1) {
    for (let j = i + 1; j < refs.length; j += 1) {
      const pair = [kinds[i], kinds[j]].sort().join(' ');
      if (pair !== 'digit target') continue;
      const from = (refs[i].index ?? 0) + refs[i][0].length;
      const to = refs[j].index ?? 0;
      if (/^[0-9]*$/u.test(text.slice(from, to))) return true;
    }
  }
  return false;
}

/** The pattern with the saved variable as capture group 1 and every other
 *  expansion `[^\n]*?`, so one combined line still carries each gate's own
 *  exit code (`echo "type-check exit: $tc, vitest exit: $vt"`). Undefined when a
 *  free expansion sits on both sides of the status: the capture could then sit
 *  on a digit run inside that other text (`echo "$A $tc $A"`). */
function substituteSavedRefs(
  text: string,
  varName: string,
  digitVars: ReadonlySet<string> = NO_DIGIT_VARS,
): string | undefined {
  let out = '';
  let last = 0;
  let seen = false;
  let freeBefore = 0;
  let freeAfter = 0;
  const refs = [...text.matchAll(SHELL_REF)];
  const kinds = refs.map((match) => refKind(match[0], varName, digitVars));
  if (touchingDigitPlaceholder(refs, kinds, text)) return undefined;
  for (const [index, match] of refs.entries()) {
    out += escapeRegExp(text.slice(last, match.index));
    const kind = kinds[index];
    if (kind === 'target') {
      seen = true;
      out += '(\\d+)';
    } else if (kind === 'digit') {
      out += DIGIT_PLACEHOLDER;
    } else {
      if (seen) freeAfter += 1;
      else freeBefore += 1;
      out += '[^\\n]*?';
    }
    last = match.index + match[0].length;
  }
  if (freeBefore > 0 && freeAfter > 0) return undefined;
  return out + escapeRegExp(text.slice(last));
}

/** The pattern for `printf` printing the saved status: inside the format it
 *  prints through the same substitution; as an argument it maps to the
 *  `pos`-th conversion of the format and every other placeholder is `[^\n]*?`.
 *  Undefined outside the allowlist. */
export function printfSavedPattern(words: ShellWord[], varName: string): string | undefined {
  const parsed = printfWords(words);
  if (parsed === undefined) return undefined;
  const body = printfFormatBody(parsed.format, varName);
  if (body === undefined) return undefined;
  const { args } = parsed;
  if (countSavedRefs(body, varName) === 1) {
    return onlyStatusExpands(args, -1, varName) ? substituteSavedRefs(body, varName) : undefined;
  }
  const pos = args.findIndex((arg) => isStatusWord(arg, varName));
  if (pos < 0 || !onlyStatusExpands(args, pos, varName)) return undefined;
  return positionalPrintfPattern(body, pos, args.length);
}

/** The only unquoted redirect words printf may carry: a duplicate onto stdout
 *  or stderr, and stdin from /dev/null. Nothing else is stripped. */
const EXACT_REDIRECTS = new Set(['>&2', '1>&2', '2>&1', '</dev/null']);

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
 *  `${NAME}` for the saved one — and only in double quotes. Bare, single-quoted
 *  or escaped, it is not counted: an unquoted `$?` is word-split and may expand
 *  to nothing or to a different word, so its position is not bash's. Extra text
 *  (`$tc - 1`, `$((…))`) is an expression, not the status. */
export function isStatusWord(word: ShellWord, varName: string | undefined): boolean {
  if (word.escaped || word.quote !== 'double') return false;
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

/** One printf conversion the pattern models: `%%` (a literal percent, no
 *  argument), or `%` with optional flags, an optional numeric width, and one of
 *  `d i s u`. Anything else (`%b`, `%q`, `*`, precision, length letters, `%x`)
 *  is not in this set, so a format carrying it leaves a `%` behind and refuses. */
const PRINTF_SPEC = /%%|%[-+ 0#]*\d*[diusu]/gu;

/** The conversions that take the status as their argument. */
const TARGET_CONVERSION = /[disu]$/u;

/** The status slot of a `%d`/`%i`/`%s`/`%u`: optional padding and sign, then the
 *  digits as capture group 1 (`exit   0`, `0    |`, `+0` all read back as `0`). */
const TARGET_DIGITS = ' *[+ ]?(\\d+) *';

/** The status reference a format or word may name: `$?`, or the saved variable
 *  bare or in braces, but no longer name (`$tch` is not `$tc`). */
function statusRefPattern(varName: string | undefined): RegExp {
  if (varName === undefined) return /\$\?/gu;
  return new RegExp(`\\$\\?|\\$\\{${varName}\\}|\\$${varName}(?![A-Za-z0-9_])`, 'gu');
}

/**
 * The format's text before its final `\n`, when the pattern can model what the
 * format prints; undefined otherwise. The format must be one double- or
 * single-quoted word (not escaped, not mixed) that ends in `\n`, with no
 * backslash (`\c`, `\x41`) and no backtick left in it.
 *
 * A status reference (`$?`, or the saved variable) is allowed only in a
 * double-quoted format with no `%` at all; any other `$` refuses. A format with
 * no reference must carry only the conversions `PRINTF_SPEC` names.
 */
export function printfFormatBody(
  format: ShellWord,
  varName: string | undefined,
): string | undefined {
  if (format.escaped || (format.quote !== 'single' && format.quote !== 'double')) return undefined;
  if (!format.text.endsWith('\\n')) return undefined;
  const body = format.text.slice(0, -2);
  if (/[\\`]/u.test(body)) return undefined;
  const residual = body.replace(statusRefPattern(varName), '');
  if (residual.length !== body.length) {
    if (format.quote !== 'double' || body.includes('%') || residual.includes('$')) return undefined;
    return body;
  }
  if (body.includes('$') || body.replace(PRINTF_SPEC, '').includes('%')) return undefined;
  return body;
}

/** The pattern for `printf` printing the saved status as its `pos`-th
 *  argument, out of `argCount` arguments in all. Each conversion takes one
 *  argument; `%%` takes none. The conversion at `pos` is the target only when
 *  it is `%d`/`%i`/`%s`/`%u` — it becomes `TARGET_DIGITS` (capture group 1).
 *  Every other printed argument is `[^\n]*?`. Undefined when no target sits at
 *  `pos`, and when bash reuses the format for leftover arguments (`argCount`
 *  more than the conversions one pass takes): the last printed line would then
 *  carry another argument's status. Also undefined when a free placeholder
 *  (any printed argument but the status) sits on both sides of it: the capture
 *  position is then not unique (`printf "%s %d %s\n" "x 0" "$?" y` reads `x 0 1 y`
 *  as status 0). */
export function positionalPrintfPattern(
  body: string,
  pos: number,
  argCount: number,
): string | undefined {
  let ordinal = 0;
  let mapped = false;
  let freeBefore = 0;
  let freeAfter = 0;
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
    const isTarget = ordinal === pos && TARGET_CONVERSION.test(spec);
    if (isTarget) mapped = true;
    else if (mapped) freeAfter += 1;
    else freeBefore += 1;
    ordinal += 1;
    out += isTarget ? TARGET_DIGITS : '[^\\n]*?';
  }
  out += escapeRegExp(body.slice(last));
  if (argCount > ordinal || (freeBefore > 0 && freeAfter > 0)) return undefined;
  return mapped ? out : undefined;
}

export { countSavedRefs, substituteSavedRefs };
