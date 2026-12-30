/**
 * Which program each shell segment actually runs, and whose exit status the
 * shell would report for a command line.
 *
 * Two guards need this answer and they must not disagree: the CI-lock wait
 * decides whether a command is heavy (`shellCiWait.ts`), and stop check S1
 * decides whether a declared gate ran AND whether the exit code it was handed
 * belongs to that gate (`stopChecks.ts`). Both need THE PROGRAM, not "the word
 * appears somewhere in the command": `rg -n vitest src` and
 * `git commit -m "run vitest first"` read the word and run no gate, and counting
 * them would make a read-only search wait on someone else's build lock.
 *
 * A command is split on the shell's control operators first, because
 * `npm run ci && npx vitest run` is two commands and the second one is heavy.
 * The split is quote-aware (`rg -n "vitest|tsc" src` is one segment, BL-099),
 * and every operator is kept on the part it ended, because the shape of the
 * chain decides whether a segment's own exit status survives to the shell's
 * answer (BL-098). Inside a segment, words that only ever introduce a program
 * (`npx`, `time`) and leading flags are skipped, and the program is reduced to
 * its basename, so `./node_modules/.bin/vitest` answers `vitest`: the guard is
 * about which program runs, not which path spelled it. A `ci-lock.mjs` wrapper
 * (`node scripts/ci-lock.mjs <gate>`) is unwrapped for GATE MATCHING only —
 * the lock script already waited for the lock itself, so the heavy check must
 * not unwrap it and wait twice.
 */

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
import { chainRefused, isSpecialVariable, reportingWordsSound } from './shellStatusRefusals';
import { type CommandPart, commandParts } from './shellCommandParts';
import { type ShellWord } from './shellWords';

/** Words that only introduce a program, so the program sits after them. */
const PROGRAM_INTRODUCERS = new Set(['npx', 'sudo', 'env', 'time', 'command']);

/** `NAME=value` sitting before a program: an environment setting for that one
 *  run, not the program itself (`FOO=1 npx vitest`, `env FOO=1 vitest`). */
const ENVIRONMENT_ASSIGNMENT = /^[a-z_][a-z0-9_]*=/iu;

export interface SegmentProgram {
  /** The program's basename, lowercased: `vitest`, `npm`, `git`. */
  program: string;
  /** Every token after it, unmodified. */
  args: string[];
}

/** The program `part` runs, or undefined when it runs none (`; FOO=1`). */
function partProgram(part: CommandPart): SegmentProgram | undefined {
  return tokensProgram(part.tokens);
}

/** The words after `program`, with their quoting. `tokensProgram` takes the
 *  args as the tail of the part's tokens, so the same tail of `words` holds them. */
function programWords(part: CommandPart, program: SegmentProgram): ShellWord[] {
  return part.words.slice(part.words.length - program.args.length);
}

/** The program a list of words runs, with the introducer/flag skip and the
 *  basename reduction: the guard is about which program runs, not which path
 *  spelled it. */
function tokensProgram(tokens: string[]): SegmentProgram | undefined {
  const first = tokens.find(
    (token) =>
      !PROGRAM_INTRODUCERS.has(token) &&
      !token.startsWith('-') &&
      !ENVIRONMENT_ASSIGNMENT.test(token),
  );
  if (first === undefined) return undefined;
  const program = basenameOf(first);
  const index = tokens.indexOf(first);
  return { program, args: tokens.slice(index + 1) };
}

/** The basename of a path token, lowercased and split on either separator. */
function basenameOf(token: string): string {
  const [last = ''] = token.toLowerCase().split(/[\\/]/u).slice(-1);
  return last;
}

/** This repo's CI-lock wrapper: `node scripts/ci-lock.mjs <gate>` runs `<gate>`
 *  under the lock, and `./scripts/ci-lock.mjs <gate>` runs it through its
 *  shebang. For GATE MATCHING the inner command is the program that ran the
 *  gate; `segmentPrograms()` must NOT unwrap it — a command already wrapped in
 *  the lock waited for the lock itself, and a second wait would serialize the
 *  CI behind itself (`shellCiWait.ts`). */
const CI_LOCK_BASENAME = 'ci-lock.mjs';

/** Whether a word points at the CI-lock wrapper, by its basename. */
function isCiLockScript(token: string): boolean {
  return basenameOf(token) === CI_LOCK_BASENAME;
}

/** The program of a segment for GATE MATCHING: the CI-lock wrapper is peeled
 *  off so the gate inside it is what matched. */
function gatePartProgram(part: CommandPart): SegmentProgram | undefined {
  const program = partProgram(part);
  if (program === undefined) return undefined;
  if (program.program === 'node' && program.args.length >= 2 && isCiLockScript(program.args[0])) {
    return tokensProgram(program.args.slice(1));
  }
  // Run through its shebang: the wrapper IS the program, the gate follows.
  if (program.program === CI_LOCK_BASENAME) return tokensProgram(program.args);
  return program;
}

/** The program a gate DECLARATION runs, unwrapped exactly like the command
 *  side, so a lane may declare the gate as `node scripts/ci-lock.mjs npm run
 *  ci` and a bare `npm run ci` still satisfies it. */
function wantedGateProgram(gate: string): SegmentProgram | undefined {
  for (const part of commandParts(gate)) {
    const program = gatePartProgram(part);
    if (program !== undefined) return program;
  }
  return undefined;
}

/** The program of each command in `command`, in order; commands that run no
 *  program are skipped. */
export function segmentPrograms(command: string): SegmentProgram[] {
  const found: SegmentProgram[] = [];
  for (const part of commandParts(command)) {
    const program = partProgram(part);
    if (program !== undefined) found.push(program);
  }
  return found;
}

/**
 * Whether the exit code the shell reports for `parts` is the one `index`
 * produced (BL-098).
 *
 * A command reached only because something else failed (`||` on its left) may
 * never have run, so a 0 says nothing about it. After the command, only `&&`
 * keeps its status: `&&` short-circuits, so a 0 for the whole line can only
 * mean every `&&`-joined command, this one included, returned 0. Anything else
 * that follows replaces the answer — `npx vitest run 2>&1 | tail -20` reports
 * `tail`'s code, `npm run ci > log; echo done` reports `echo`'s, and a trailing
 * `&` backgrounds the command so the shell exits 0 on starting it.
 */
function exitStatusIsReported(parts: CommandPart[], index: number): boolean {
  if (index > 0 && parts[index - 1].sep === '||') return false;
  for (let at = index; at < parts.length; at += 1) {
    if (at === parts.length - 1) return parts[at].sep === '';
    if (parts[at].sep !== '&&') return false;
  }
  return false;
}

/** A token that redirects a stream to a FILE: `>`, `>>`, `1>`, `1>>`, `&>` and
 *  the digit-prefixed forms. `2>&1` duplicates stderr into stdout, so it is not
 *  one — the output still reaches the tool result. */
function isFileRedirect(token: string): boolean {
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
function statusEchoPart(parts: CommandPart[], index: number): CommandPart | undefined {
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
function savedStatusVariable(parts: CommandPart[], index: number): string | undefined {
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
function scanSavedStatus(parts: CommandPart[], index: number, varName: string): SavedStatusScan {
  for (let at = index + 2; at < parts.length; at += 1) {
    const part = parts[at];
    if (reassignsSavedVar(part, varName) || unsetsSavedVar(part, varName)) {
      return { kind: 'tainted' };
    }
    if (parts[at - 1].sep === '||') continue;
    const pattern = savedEchoPattern(part, varName);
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
function savedEchoPattern(part: CommandPart, varName: string): string | undefined {
  const program = partProgram(part);
  if (program === undefined || (program.program !== 'echo' && program.program !== 'printf')) {
    return undefined;
  }
  const argWords = programWords(part, program);
  if (!reportingWordsSound(program.program, argWords)) return undefined;
  if (program.program === 'printf') return printfSavedPattern(argWords, varName);
  const words = echoedText(program);
  if (countSavedRefs(words, varName) !== 1) return undefined;
  return substituteSavedRefs(words, varName);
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
function echoTailReachesOutput(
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
function lastPrintedStatus(pattern: string, output: string): number | undefined {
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
function printedGateStatus(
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
  if (echoTailReachesOutput(parts, echoIndex, echoPart)) return lastPrintedStatus(pattern, output);
  if (!NON_LAST_ECHO_SEPS.has(echoPart.sep)) return undefined;
  return uniquePrintedStatus(pattern, output);
}

/** The separators a non-last status echo may end with. A pipe masks its stdout;
 *  `&` backgrounds it, so its line may come after the output was read. */
const NON_LAST_ECHO_SEPS = new Set([';', '\n', '&&', '||']);

/** The marker `CappedShellOutput` writes where it cut the middle of the output. */
const CAP_MARKER = 'characters omitted.';

/** The status of a non-last echo: exactly one output line ends with the pattern
 *  (so a status glued onto earlier output still counts as a match), that line
 *  matches the whole pattern, and the output was not capped. A later command's
 *  output can bury the status line, so a count of one is the only proof left. */
function uniquePrintedStatus(pattern: string, output: string): number | undefined {
  if (output.includes(CAP_MARKER)) return undefined;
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

/**
 * Whether `command` ran `gate` (the program, and, when the gate names them, the
 * leading arguments — a `ci-lock.mjs` wrapper is peeled off both sides) AND its
 * own exit status reached the evidence: either the shell reported it for the
 * whole line, or a segment PRINTED it into the output and printed 0 — a
 * trailing `; echo "exit: $?"`, or a status saved into a variable (`tc=$?`)
 * that a later `echo`/`printf` prints.
 *
 * Any matching command counts, so `npx vitest run | tail -20; npx vitest run`
 * passes on its second, unmasked run rather than failing on the piped first.
 */
export function commandRanGateWithVisibleExit(
  command: string,
  gate: string,
  output?: string,
): boolean {
  const parts = commandParts(command);
  const wanted = wantedGateProgram(gate);
  if (wanted === undefined || chainRefused(command, parts)) return false;
  return parts.some((part, index) => {
    const running = gatePartProgram(part);
    if (running === undefined || running.program !== wanted.program) return false;
    if (!wanted.args.every((arg, position) => running.args[position] === arg)) return false;
    if (exitStatusIsReported(parts, index)) return true;
    return printedGateStatus(parts, index, output) === 0;
  });
}

/** Whether `command` ran `gate` at all — the program position, with no view on
 *  whose exit status the evidence carries. The stop checks use it to tell "the
 *  gate never ran" from "the gate ran but did not count". */
export function commandRunsGate(command: string, gate: string): boolean {
  const parts = commandParts(command);
  const wanted = wantedGateProgram(gate);
  if (wanted === undefined) return false;
  return parts.some((part) => {
    const running = gatePartProgram(part);
    if (running === undefined || running.program !== wanted.program) return false;
    return wanted.args.every((arg, position) => running.args[position] === arg);
  });
}

/** The index of the LAST segment that runs `gate`, or -1 when none does. */
function lastGateIndex(parts: CommandPart[], wanted: SegmentProgram): number {
  let index = -1;
  for (let at = 0; at < parts.length; at += 1) {
    const running = gatePartProgram(parts[at]);
    if (running === undefined || running.program !== wanted.program) continue;
    if (!wanted.args.every((arg, position) => running.args[position] === arg)) continue;
    index = at;
  }
  return index;
}

/** The program that ends the mask: the last stage of the pipe chain that starts
 *  at the segment after `index` (`; echo "exit: $?" | tail -1` masks with
 *  `tail`, not `echo`). */
function maskingProgram(parts: CommandPart[], index: number): string | undefined {
  const after = parts[index + 1];
  if (after === undefined) return undefined;
  const afterProgram = partProgram(after);
  if (afterProgram === undefined) return undefined;
  let last = afterProgram.program;
  for (let at = index + 1; at + 1 < parts.length; at += 1) {
    if (parts[at].sep !== '|') break;
    const next = partProgram(parts[at + 1]);
    if (next === undefined) break;
    last = next.program;
  }
  return last;
}

/**
 * Why the best run of `gate` in `command` did not count, in the fixed words the
 * stop checks publish — or undefined when the gate never ran in it, or when it
 * ran with its own status reported and still failed (that is a red run, not a
 * masked one).
 */
export function gateMissCause(
  command: string,
  gate: string,
  output: string | undefined,
): string | undefined {
  const parts = commandParts(command);
  const wanted = wantedGateProgram(gate);
  if (wanted === undefined) return undefined;
  const index = lastGateIndex(parts, wanted);
  if (index < 0) return undefined;
  if (index > 0 && parts[index - 1].sep === '||') {
    return ` \`${gate}\` follows \`||\`, so it runs only when the command before it fails.`;
  }
  const echoCause = statusEchoMissCause(parts, index, gate, output);
  if (echoCause !== undefined) return echoCause;
  // A status echo whose tail never reaches output is the mask's neighbour, not
  // the mask: `npm run ci; echo "exit: $?"; git status` is masked by `git`.
  const echoPart = statusEchoPart(parts, index);
  const maskedAt =
    echoPart !== undefined && !echoTailReachesOutput(parts, index + 1, echoPart)
      ? index + 1
      : index;
  const masking = maskingProgram(parts, maskedAt);
  if (masking === undefined) return undefined;
  return ` \`${masking}\` after \`${gate}\` sets the exit code the shell reports: end the line with the gate, or print its status with \`echo "exit: $?"\` with no redirect.`;
}

/** The cause when a status echo follows the gate: the direct `$?` shape keeps
 *  its old causes and stays silent when it printed no readable status, but the
 *  saved-variable shape never stays silent — it names the taint, the pipe, the
 *  redirect, the unprintable pattern, the missing line, or the printed status.
 *  Undefined only when neither shape holds; the caller then names the program
 *  that masks the gate instead. */
function statusEchoMissCause(
  parts: CommandPart[],
  index: number,
  gate: string,
  output: string | undefined,
): string | undefined {
  const echoPart = statusEchoPart(parts, index);
  if (echoPart !== undefined) {
    if (echoPart.tokens.some(isFileRedirect)) {
      return ` The \`echo $?\` after \`${gate}\` writes to a file, so its status is not in the output: print it to the output, or end the line with the gate.`;
    }
    if (!echoTailReachesOutput(parts, index + 1, echoPart)) return undefined;
    const status = printedGateStatus(parts, index, output);
    if (status === undefined) return undefined;
    return ` \`${gate}\` printed exit ${status}: it failed.`;
  }
  const varName = savedStatusVariable(parts, index);
  if (varName === undefined) return undefined;
  return savedEchoMissCause(parts, index, gate, varName, output);
}

/** The saved-variable miss causes, in the fixed words the stop checks publish. */
function savedEchoMissCause(
  parts: CommandPart[],
  index: number,
  gate: string,
  varName: string,
  output: string | undefined,
): string | undefined {
  const scan = scanSavedStatus(parts, index, varName);
  if (scan.kind === 'tainted') {
    return ` The status saved in \`$${varName}\` after \`${gate}\` is overwritten or unset before an \`echo\` prints it, so it never reaches the output: print it first, or end the line with the gate.`;
  }
  if (scan.kind === 'unprinted') {
    return ` The status saved in \`$${varName}\` after \`${gate}\` is never printed by an \`echo\` or \`printf\`, so it is not in the output: print it with \`echo "exit: $${varName}"\` and no pipe or redirect.`;
  }
  const { echoPart, echoIndex, pattern } = scan;
  if (echoPart.tokens.some(isFileRedirect)) {
    return ` The \`echo "$${varName}"\` after \`${gate}\` writes to a file, so its status is not in the output: print it to the output, or end the line with the gate.`;
  }
  if (!echoTailReachesOutput(parts, echoIndex, echoPart)) {
    const masking = maskingProgram(parts, echoIndex);
    if (masking === undefined) {
      return ` The saved-status \`echo\` after \`${gate}\` is piped or backgrounded, so its status does not reach the output: end the line with the gate, or print the status with no pipe.`;
    }
    return ` \`${masking}\` after the saved-status \`echo\` follows \`${gate}\` and sets the exit code the shell reports: end the line with the gate, or print the status with no pipe.`;
  }
  if (pattern === undefined) {
    return ` The segment after \`${gate}\` prints \`$${varName}\` in a way that cannot carry a number: print it with \`echo "exit: $${varName}"\` and no redirect.`;
  }
  const status = lastPrintedStatus(pattern, output ?? '');
  if (status === undefined) {
    return ` The \`echo "$${varName}"\` after \`${gate}\` printed the saved status, but no line carrying it is in the recorded output.`;
  }
  return ` \`${gate}\` printed exit ${status}: it failed.`;
}
