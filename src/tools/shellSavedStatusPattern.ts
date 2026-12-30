/** A word as bash reads it: its text with the quotes removed, and whether every
 *  character came from quotes. A fully quoted word is never expanded, split or
 *  globbed, so `"$tc"` is one argument; `"$tc"$vt` is not fully quoted. */
export interface ShellWord {
  text: string;
  quoted: boolean;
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
 *  other placeholder is `[^\n]*?`. */
export function printfSavedPattern(words: ShellWord[], varName: string): string | undefined {
  const { format, args } = printfWords(words);
  const body = format.replace(/\\n$/u, '');
  if (countSavedRefs(body, varName) === 1) return substituteSavedRefs(body, varName);
  const pos = args.findIndex((arg) => countSavedRefs(arg.text, varName) === 1);
  if (pos < 0 || !onlyStatusExpands(args, pos)) return undefined;
  return positionalPrintfPattern(body, pos, args.length);
}

/** A word bash reads as a redirection, not a printf argument: `>&2`, `2>&1`,
 *  `1>&2`, `<&0`, and `<file` (`</dev/null`). Only an UNQUOTED word is one:
 *  `">&2"` is a literal. A duplicate needs its target, so a bare `>&` is not
 *  stripped here and the caller refuses it as a file redirect. */
const REDIRECT_WORD = /^(?:[0-9]*[<>]&(?:[0-9]+-?|-)|[0-9]*<.*)$/u;

/** The words printf is given, minus its unquoted redirections, split into the
 *  format and the arguments: the positions counted over them are bash's. */
export function printfWords(words: ShellWord[]): { format: string; args: ShellWord[] } {
  const kept = words.filter((word) => word.quoted || !REDIRECT_WORD.test(word.text));
  const [first, ...args] = kept;
  return { format: first?.text ?? '', args };
}

/** A word bash may expand, split or glob: `$`, a backtick, `*` `?` `[`, a
 *  brace. A fully quoted word is exempt: quotes stop the split and the glob,
 *  and `"$name"` is one word whatever it expands to. */
const EXPANDING_WORD = /[$`*?[{}]/u;

/** Whether every argument except the status one at `statusIndex` is one word
 *  bash keeps whole, so the positions counted over the words are its positions. */
export function onlyStatusExpands(args: ShellWord[], statusIndex: number): boolean {
  return args.every(
    (arg, index) => index === statusIndex || arg.quoted || !EXPANDING_WORD.test(arg.text),
  );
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
