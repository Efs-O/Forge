import type { SegmentProgram } from './shellProgramPosition';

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
 *  `pos`-th `%d`/`%i` of the format and every other placeholder is
 *  `[^\n]*?`. */
export function printfSavedPattern(program: SegmentProgram, varName: string): string | undefined {
  const [format = '', ...rest] = program.args;
  const body = format.replace(/\\n$/u, '');
  if (countSavedRefs(body, varName) === 1) return substituteSavedRefs(body, varName);
  const pos = rest.findIndex((arg) => countSavedRefs(arg, varName) === 1);
  if (pos < 0) return undefined;
  return positionalPrintfPattern(body, pos);
}

/** The pattern for `printf` printing the saved status as its `pos`-th
 *  argument: that `%d`/`%i` is capture group 1 and every other placeholder
 *  `[^\n]*?`. Undefined when the format carries no `%d`/`%i` at that position. */
function positionalPrintfPattern(body: string, pos: number): string | undefined {
  let ordinal = 0;
  let mapped = false;
  let out = '';
  let last = 0;
  for (const match of body.matchAll(/%[a-z]/gu)) {
    out += escapeRegExp(body.slice(last, match.index));
    const spec = match[0];
    last = match.index + spec.length;
    if (spec === '%d' || spec === '%i') {
      const isTarget = ordinal === pos;
      if (isTarget) mapped = true;
      ordinal += 1;
      out += isTarget ? '(\\d+)' : '[^\\n]*?';
    } else {
      out += '[^\\n]*?';
    }
  }
  out += escapeRegExp(body.slice(last));
  return mapped ? out : undefined;
}

export { countSavedRefs, substituteSavedRefs };
