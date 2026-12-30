/**
 * The printed-status reader of the gate-status evidence path (BL-114): whether an
 * `echo`/`printf` after the gate, or a `var=$?` saved for a later one, PRINTED
 * the gate's exit status into the output, and what that status was. The command
 * structure and the gate match stay in `shellProgramPosition.ts`.
 */

import type { CommandPart } from './shellCommandParts';
import { CAP_OMITTED_MARKER } from './shellOutput';
import {
  countSavedRefs,
  escapeRegExp,
  isStatusWord,
  onlyStatusExpands,
  positionalPrintfPattern,
  printfFormatBody,
  printfSavedPattern,
  printfWords,
  substituteSavedRefs,
} from './shellSavedStatusPattern';
import { partProgram, programWords, type SegmentProgram } from './shellSegmentProgram';
import { isSpecialVariable, reportingWordsSound } from './shellStatusRefusals';
import type { ShellWord } from './shellWords';

/** A token that redirects a stream to a FILE: `>`, `>>`, `1>`, `1>>`, `&>` and
 *  the digit-prefixed forms. `2>&1` duplicates stderr into stdout, so it is not
 *  one — the output still reaches the tool result. */
export function isFileRedirect(token: string): boolean {
  if (!/^(?:[0-9]*>>?|&>|[0-9]*<>)/u.test(token)) return false;
  // Only a duplicate of stdout or stderr stays on the output (`2>&1`, `>&2-`).
  // A bare `>&`, `>&3` or `1<>` names a file or another fd, so it is refused.
  return !/^[0-9]*>&[12]-?$/u.test(token);
}

/** The words a segment passes to its program, without leading flags (`-n`,
 *  `-e`), joined with one space — the text an `echo` would print. */
function echoedText(program: SegmentProgram): string {
  const args = [...program.args];
  while (args.length > 0 && args[0].startsWith('-')) args.shift();
  return args.join(' ');
}

/** The segment after the gate that could print its status: ended by `;` (or a
 *  newline), an `echo`/`printf` whose words contain `$?`, no file redirect.
 *  Undefined when the shape does not hold — the gate may never have run when a
 *  `||` succeeded before it, so that is not this shape either. */
export function statusEchoPart(parts: CommandPart[], index: number): CommandPart | undefined {
  if (index > 0 && parts[index - 1].sep === '||') return undefined;
  const sep = parts[index].sep;
  if (sep !== ';' && sep !== '\n') return undefined;
  const echoPart = parts[index + 1];
  if (echoPart === undefined) return undefined;
  const program = partProgram(echoPart);
  if (program === undefined || (program.program !== 'echo' && program.program !== 'printf'))
    return undefined;
  if (!echoPart.tokens.some((token) => token.includes('$?'))) return undefined;
  return echoPart;
}

/** `NAME=$?` alone in a segment: the gate's status saved into a variable for a
 *  later `echo`/`printf` to print (`tc=$?; ...; echo "exit: $tc"`). The name
 *  comes back as written, so the references that follow match it
 *  case-sensitively. */
const SAVED_STATUS_ASSIGNMENT = /^([a-z_][a-z0-9_]*)=\$\?$/iu;
/** The separators a saved-status assignment may end with. `|` and `&` run it
 *  in a subshell, where the variable never lands in the shell that continues. */
const SAVED_SEPS = new Set([';', '\n', '&&']);

/** The variable a gate's saved-status segment saves into, or undefined when
 *  the shape does not hold: the gate ends with `;` or a newline and was not
 *  reached only through a failed `||`, and the very next segment is the lone
 *  `var=$?` assignment with a separator that does not pipe or background it. */
export function savedStatusVariable(parts: CommandPart[], index: number): string | undefined {
  if (index > 0 && parts[index - 1].sep === '||') return undefined;
  const sep = parts[index].sep;
  if (sep !== ';' && sep !== '\n') return undefined;
  const part = parts[index + 1];
  if (part === undefined || part.tokens.length !== 1) return undefined;
  if (!SAVED_SEPS.has(part.sep)) return undefined;
  const [word = ''] = part.tokens;
  const name = SAVED_STATUS_ASSIGNMENT.exec(word)?.[1];
  if (name === undefined || isSpecialVariable(name)) return undefined;
  return name;
}

/** What the saved-variable scan found after the gate's `var=$?` segment. */
type SavedStatusScan =
  | { kind: 'tainted' }
  | { kind: 'unprinted' }
  | { kind: 'echo'; echoPart: CommandPart; echoIndex: number; pattern: string | undefined };

/** Walk the segments after the saved assignment. A reassignment or `unset` of
 *  the variable taints it — position-limited, so a quoted argument (`rg -n
 *  "tc=0" src`) never does — and the first `echo`/`printf` that references the
 *  variable exactly once is the segment that prints its status. */
export function scanSavedStatus(
  parts: CommandPart[],
  index: number,
  varName: string,
): SavedStatusScan {
  for (let at = index + 2; at < parts.length; at += 1) {
    const part = parts[at];
    if (reassignsSavedVar(part, varName) || unsetsSavedVar(part, varName)) {
      return { kind: 'tainted' };
    }
    if (parts[at - 1].sep === '||') continue;
    const pattern = savedEchoPattern(part, varName, provenStatusVars(parts, at, varName));
    if (pattern !== undefined) {
      return { kind: 'echo', echoPart: part, echoIndex: at, pattern };
    }
  }
  return { kind: 'unprinted' };
}

/** Whether a segment writes the saved variable: any word that is `NAME=` or
 *  `NAME+=`, anywhere in the segment. The class is refused whole, so a quoted
 *  argument (`rg -n "tc=0" src`) taints too: a conservative false costs a nudge. */
function reassignsSavedVar(part: CommandPart, varName: string): boolean {
  return part.tokens.some(
    (token) => token.startsWith(`${varName}=`) || token.startsWith(`${varName}+=`),
  );
}

/** Whether a segment runs `unset` naming the saved variable. */
function unsetsSavedVar(part: CommandPart, varName: string): boolean {
  const program = partProgram(part);
  if (program === undefined || program.program !== 'unset') return false;
  return program.args.includes(varName);
}

/** The whole-line regex source for an `echo`/`printf` segment printing the
 *  saved status: the target variable is capture group 1 and every other
 *  expansion or `%`-placeholder `[^\n]*?`. Undefined when the segment is not
 *  an echo/printf, never references the target exactly once (a doubled
 *  reference cannot say which run it came from), or prints it through a
 *  placeholder that carries no number. */
function savedEchoPattern(
  part: CommandPart,
  varName: string,
  digitVars: ReadonlySet<string>,
): string | undefined {
  const program = partProgram(part);
  if (program === undefined || (program.program !== 'echo' && program.program !== 'printf')) {
    return undefined;
  }
  const argWords = programWords(part, program);
  if (!reportingWordsSound(program.program, argWords)) return undefined;
  if (program.program === 'printf') return printfSavedPattern(argWords, varName);
  const words = echoedText(program);
  if (countSavedRefs(words, varName) !== 1) return undefined;
  return substituteSavedRefs(words, varName, digitVars);
}

/** Other variables that provably hold a status before the echo at `before`:
 *  a bare `NAME=$?` segment (run in the shell, not a pipe or background), and
 *  no other write or `unset` of that name anywhere on the line. A second
 *  assignment (`vt=$?; vt="$x"`) makes the name unproven. Only these get a
 *  digit placeholder; any other reference stays free text. */
function provenStatusVars(
  parts: CommandPart[],
  before: number,
  varName: string,
): ReadonlySet<string> {
  const proven = new Set<string>();
  for (const part of parts.slice(0, before)) {
    const [word = ''] = part.tokens;
    const name =
      part.tokens.length === 1 && SAVED_SEPS.has(part.sep)
        ? SAVED_STATUS_ASSIGNMENT.exec(word)?.[1]
        : undefined;
    if (name === undefined || name === varName || isSpecialVariable(name)) continue;
    const writes = parts.filter((other) => reassignsSavedVar(other, name)).length;
    const unset = parts.some((other) => unsetsSavedVar(other, name));
    if (writes === 1 && !unset) proven.add(name);
  }
  return proven;
}

/** A part with no words: only a line break after it, or nothing at all. */
function isEmptyPart(part: CommandPart): boolean {
  return part.tokens.length === 0;
}

/** Whether the status echo's stdout reaches the tool result. The echo must be
 *  the LAST command of the line: nothing may follow it but empty parts, so a
 *  `;`, `&&`, `||`, `&` or a second command after it refuses. The one allowed
 *  tail is a final `| tee <file>` (stdout still reaches the result, and the
 *  file gets a copy); any other pipe masks the echo. */
export function echoTailReachesOutput(
  parts: CommandPart[],
  echoIndex: number,
  echoPart: CommandPart,
): boolean {
  const rest = parts.slice(echoIndex + 1);
  if (echoPart.sep === '' || echoPart.sep === '\n') return rest.every(isEmptyPart);
  if (echoPart.sep !== '|') return false;
  const [tee, ...after] = rest;
  if (tee === undefined || partProgram(tee)?.program !== 'tee') return false;
  if (tee.tokens.slice(1).every((token) => token.startsWith('-'))) return false;
  if (tee.tokens.some(isFileRedirect)) return false;
  return (tee.sep === '' || tee.sep === '\n') && after.every(isEmptyPart);
}

/** The status a printed LAST line carries, as the pattern's capture group 1.
 *  Only the last non-empty line of the output is read: an earlier line that
 *  happens to match is not the status the shell printed last. Undefined when
 *  that line does not match. */
export function lastPrintedStatus(pattern: string, output: string): number | undefined {
  const lines = output.split('\n').filter((line) => line !== '');
  const last = lines[lines.length - 1];
  if (last === undefined) return undefined;
  let match: RegExpExecArray | null;
  try {
    match = new RegExp(`^${pattern}$`).exec(last);
  } catch {
    return undefined;
  }
  const value = Number(match?.[1]);
  return match !== null && Number.isFinite(value) ? value : undefined;
}

/**
 * The exit status an `echo`/`printf` segment after the gate PRINTED into the
 * output, or undefined when no such segment can show it.
 *
 * Two shapes (the direct one decided 2026-12-15, the S1 defect; the saved one
 * added 2026-12-17 for the CI-lock wrapper lanes). The gate ends with `;` (or
 * a newline), so the shell reports the LAST segment's code — but the gate's own
 * status was printed into the output: either by an `echo`/`printf` whose words
 * contain `$?` in the very next segment, or by saving it into a variable
 * (`tc=$?`) that a later `echo`/`printf` prints. The printing segment needs no
 * file redirect and a tail that reaches the output; the LAST matching line
 * wins.
 */
export function printedGateStatus(
  parts: CommandPart[],
  index: number,
  output: string | undefined,
): number | undefined {
  if (output === undefined) return undefined;
  const echoPart = statusEchoPart(parts, index);
  if (echoPart !== undefined) {
    if (echoPart.tokens.some(isFileRedirect)) return undefined;
    const program = partProgram(echoPart);
    if (program === undefined) return undefined;
    const pattern = statusPattern(program, programWords(echoPart, program));
    if (pattern === undefined) return undefined;
    return printedStatusAt(parts, index + 1, echoPart, pattern, output);
  }
  const varName = savedStatusVariable(parts, index);
  if (varName === undefined) return undefined;
  return savedPrintedStatus(parts, index, varName, output);
}

/** The status the saved variable carries to the output: the scan found the
 *  printing segment, it has no file redirect, its tail reaches the output and
 *  its pattern matches a printed line. */
function savedPrintedStatus(
  parts: CommandPart[],
  index: number,
  varName: string,
  output: string,
): number | undefined {
  const scan = scanSavedStatus(parts, index, varName);
  if (scan.kind !== 'echo') return undefined;
  if (scan.echoPart.tokens.some(isFileRedirect)) return undefined;
  if (scan.pattern === undefined) return undefined;
  return printedStatusAt(parts, scan.echoIndex, scan.echoPart, scan.pattern, output);
}

/** The status the printing segment shows, read by the rule its position allows.
 *  An echo that reaches the output as the last command keeps the last-line rule.
 *  Any other echo is credited only when its own separator is not a pipe and the
 *  output holds exactly one line that is the status, uncapped (see
 *  `uniquePrintedStatus`). */
function printedStatusAt(
  parts: CommandPart[],
  echoIndex: number,
  echoPart: CommandPart,
  pattern: string,
  output: string,
): number | undefined {
  if (placeholderAfterStatus(pattern)) return undefined;
  if (echoTailReachesOutput(parts, echoIndex, echoPart)) return lastPrintedStatus(pattern, output);
  if (!NON_LAST_ECHO_SEPS.has(echoPart.sep)) return undefined;
  return uniquePrintedStatus(pattern, output);
}

/** Whether a free placeholder (`[^\n]*?`) follows the status capture. Free text
 *  can hold a line break, and a line break after the status moves the real
 *  status off the line the pattern reads, so the status must come last
 *  (BL-114 REREVIEW7). A placeholder BEFORE the status is safe: the echo's last
 *  line still ends with the literal text and the status. Every shape writes its
 *  status as `(\d+)`. */
function placeholderAfterStatus(pattern: string): boolean {
  return pattern.indexOf('[^\\n]*?') > pattern.indexOf('(\\d+)');
}

/** The separators a non-last status echo may end with. A pipe masks its stdout.
 *  `&` is not listed on purpose: `chainRefused` refuses any `&` part before this
 *  is asked, since a backgrounded echo can print after the output was read. */
const NON_LAST_ECHO_SEPS = new Set([';', '\n', '&&', '||']);

/** The status of a non-last echo: exactly one output line ends with the pattern
 *  (so a status glued onto earlier output still counts as a match), that line
 *  matches the whole pattern, and the output was not capped. A later command's
 *  output can bury the status line, so a count of one is the only proof left. */
function uniquePrintedStatus(pattern: string, output: string): number | undefined {
  if (output.includes(CAP_OMITTED_MARKER)) return undefined;
  let endMatcher: RegExp;
  let wholeMatcher: RegExp;
  try {
    endMatcher = new RegExp(`${pattern}$`);
    wholeMatcher = new RegExp(`^${pattern}$`);
  } catch {
    return undefined;
  }
  const lines = output.split('\n').filter((line) => endMatcher.test(line));
  const [only] = lines;
  if (lines.length !== 1 || only === undefined) return undefined;
  const match = wholeMatcher.exec(only);
  const value = Number(match?.[1]);
  return match !== null && Number.isFinite(value) ? value : undefined;
}

/** The whole-line regex source that matches what the segment prints, with the
 *  status as capture group 1; undefined when the shape carries no status. */
function statusPattern(program: SegmentProgram, argWords: ShellWord[]): string | undefined {
  if (!reportingWordsSound(program.program, argWords)) return undefined;
  if (program.program === 'printf') {
    const parsed = printfWords(argWords);
    if (parsed === undefined) return undefined;
    // The body is the format without its trailing `\n` (the newline the
    // whole-line pattern already supplies); escaping happens after the strip.
    const body = printfFormatBody(parsed.format, undefined);
    if (body === undefined) return undefined;
    const { args } = parsed;
    if (body.includes('$?')) {
      if (!onlyStatusExpands(args, -1)) return undefined;
      return escapeRegExp(body).replaceAll('\\$\\?', '(\\d+)');
    }
    // A `"$?"` argument prints through the same positional parser as a saved
    // variable: exactly the status word, and every other argument plain.
    const pos = args.findIndex((arg) => isStatusWord(arg, undefined));
    if (pos < 0 || !onlyStatusExpands(args, pos)) return undefined;
    return positionalPrintfPattern(body, pos, args.length);
  }
  const words = echoedText(program);
  if (!words.includes('$?') || words.replaceAll('$?', '').includes('$')) return undefined;
  return escapeRegExp(words).replaceAll('\\$\\?', '(\\d+)');
}
