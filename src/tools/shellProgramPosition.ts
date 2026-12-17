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

/** Words that only introduce a program, so the program sits after them. */
const PROGRAM_INTRODUCERS = new Set(['npx', 'sudo', 'env', 'time', 'command']);

/** `NAME=value` sitting before a program: an environment setting for that one
 *  run, not the program itself (`FOO=1 npx vitest`, `env FOO=1 vitest`). */
const ENVIRONMENT_ASSIGNMENT = /^[a-z_][a-z0-9_]*=/iu;

/** The text of a quoted run that starts just after `index`, plus the index one
 *  past its closing quote. A single quote takes no escapes; a double quote
 *  escapes `"` and `\`. An unterminated quote runs to the end of the command. */
function readQuoted(command: string, index: number, quote: string): [string, number] {
  let text = '';
  let at = index;
  while (at < command.length) {
    const char = command[at];
    if (quote === '"' && char === '\\' && (command[at + 1] === '"' || command[at + 1] === '\\')) {
      text += command[at + 1];
      at += 2;
      continue;
    }
    if (char === quote) return [text, at + 1];
    text += char;
    at += 1;
  }
  return [text, at];
}

/** One command of a command line, with the operator that ended it. */
interface CommandPart {
  /** The command's words, quotes removed, a quoted space kept inside one word. */
  tokens: string[];
  /** The operator that ended this part — `&&`, `||`, `|`, `&`, `;` or a newline
   *  — or `''` when the command line ended here. */
  sep: string;
}

/** Split a command into the commands the shell would run in order.
 *
 *  Quote-aware, because the operators also appear inside patterns:
 *  `rg -n "vitest|tsc" src` is ONE command. The naive split cut it at the `|`
 *  inside the quotes, stripped the trailing quote and left `tsc` as a segment
 *  program, so a read-only search waited on another lane's build lock (BL-099).
 *  A quoted space stays one word; an unquoted backslash escapes only a
 *  character that would otherwise act, so a Windows path separator survives.
 *
 *  Parts with no words are KEPT: an empty part still carries its operator, and
 *  dropping it would hide a `;` that masks the previous command's status.
 */
function commandParts(command: string): CommandPart[] {
  const parts: CommandPart[] = [];
  let tokens: string[] = [];
  let current = '';
  const endToken = (): void => {
    if (current !== '') {
      tokens.push(current);
      current = '';
    }
  };
  const endPart = (sep: string): void => {
    endToken();
    parts.push({ tokens, sep });
    tokens = [];
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    const next = command[index + 1];
    if (char === "'" || char === '"') {
      const [text, after] = readQuoted(command, index + 1, char);
      current += text;
      index = after - 1;
      continue;
    }
    // An unquoted backslash escapes only something that would otherwise act:
    // a quote, an operator, whitespace, or another backslash. Before an
    // ordinary character it is a Windows path separator and stays where it is,
    // so `.\node_modules\.bin\vitest` still reduces to `vitest` below.
    if (char === '\\' && next !== undefined && /[\s'"|;&\\]/u.test(next)) {
      current += next;
      index += 1;
      continue;
    }
    if (char === '&' && next === '&') {
      endPart('&&');
      index += 1;
      continue;
    }
    if (char === '|' && next === '|') {
      endPart('||');
      index += 1;
      continue;
    }
    if (char === '|' || char === ';' || char === '\n') {
      endPart(char);
      continue;
    }
    // A lone `&` backgrounds the command before it, so what follows decides the
    // status the shell reports. `2>&1`, `<&0` and `&> log` are redirections,
    // not separators, and stay inside their word.
    if (char === '&' && !/[<>]/u.test(command[index - 1] ?? '') && !/[<>]/u.test(next ?? '')) {
      endPart('&');
      continue;
    }
    if (/\s/u.test(char)) {
      endToken();
      continue;
    }
    current += char;
  }
  endPart('');
  return parts;
}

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
  if (!/^(?:[0-9]*>>?|&>)/u.test(token)) return false;
  return !/^[0-9]*>&[0-9]*$/u.test(token);
}

/** The words a segment passes to its program, without leading flags (`-n`,
 *  `-e`), joined with one space — the text an `echo` would print. */
function echoedText(program: SegmentProgram): string {
  const args = [...program.args];
  while (args.length > 0 && args[0].startsWith('-')) args.shift();
  return args.join(' ');
}

/** Escape `text` for a regex. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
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
  const match = SAVED_STATUS_ASSIGNMENT.exec(word);
  return match?.[1];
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

/** Whether a segment reassigns the saved variable: an assignment word in the
 *  LEADING positions, before any program runs, matching the name
 *  case-sensitively — so `tc=0` taints `tc`, never `TC`, and a quoted argument
 *  like `rg -n "tc=0" src` or `git commit -m "tc=0"` sits after the program
 *  and taints nothing. */
function reassignsSavedVar(part: CommandPart, varName: string): boolean {
  for (const token of part.tokens) {
    if (!ENVIRONMENT_ASSIGNMENT.test(token)) return false;
    if (token.startsWith(`${varName}=`)) return true;
  }
  return false;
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
  if (program.program === 'printf') return printfSavedPattern(program, varName);
  const words = echoedText(program);
  if (countSavedRefs(words, varName) !== 1) return undefined;
  return substituteSavedRefs(words, varName);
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
function printfSavedPattern(program: SegmentProgram, varName: string): string | undefined {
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

/** Separators after a status echo whose stdout still reaches the tool result:
 *  the line ending, `&&`, `||` and a newline never suppress it. `|` and `&` do
 *  — `|` only through the single `| tee` below, and `&` backgrounds it. */
const OUTPUT_REACHING_SEPS = new Set(['', ';', '\n', '&&', '||']);

/** Whether the echo's stdout reaches the tool result: nothing that suppresses
 *  it, or a single `| tee` whose own tail again reaches the output (`tee -a log`
 *  also writes the file, but stdout still reaches the tool result). `| tail`
 *  masks the echo and `&` backgrounds it. */
function echoTailReachesOutput(
  parts: CommandPart[],
  echoIndex: number,
  echoPart: CommandPart,
): boolean {
  if (OUTPUT_REACHING_SEPS.has(echoPart.sep)) return true;
  if (echoPart.sep !== '|') return false;
  const tee = parts[echoIndex + 1];
  if (tee === undefined || partProgram(tee)?.program !== 'tee') return false;
  if (tee.tokens.some(isFileRedirect)) return false;
  return OUTPUT_REACHING_SEPS.has(tee.sep);
}

/** The last whole line of `output` matching the pattern, as its capture group
 *  1; undefined when no line matches. */
function lastPrintedStatus(pattern: string, output: string): number | undefined {
  let regex: RegExp;
  try {
    regex = new RegExp(`^${pattern}$`, 'gm');
  } catch {
    return undefined;
  }
  let status: number | undefined;
  for (const match of output.matchAll(regex)) {
    const value = Number(match[1]);
    if (Number.isFinite(value)) status = value;
  }
  return status;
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
    if (!echoTailReachesOutput(parts, index + 1, echoPart)) return undefined;
    const program = partProgram(echoPart);
    if (program === undefined) return undefined;
    const pattern = statusPattern(program);
    if (pattern === undefined) return undefined;
    return lastPrintedStatus(pattern, output);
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
  if (!echoTailReachesOutput(parts, scan.echoIndex, scan.echoPart)) return undefined;
  if (scan.pattern === undefined) return undefined;
  return lastPrintedStatus(scan.pattern, output);
}

/** The whole-line regex source that matches what the segment prints, with the
 *  status as capture group 1; undefined when the shape carries no status. */
function statusPattern(program: SegmentProgram): string | undefined {
  if (program.program === 'printf') {
    const [format = '', ...rest] = program.args;
    // printf prints its own format: a trailing `\n` (backslash + n) is the
    // newline the whole-line pattern already supplies — strip it BEFORE
    // escaping, or the doubled backslash leaves a stray one in the pattern —
    // and `%d`/`%i` prints the argument that follows.
    const body = format.replace(/\\n$/u, '');
    if (format.includes('$?')) {
      return escapeRegExp(body).replaceAll('\\$\\?', '(\\d+)');
    }
    if (rest.includes('$?')) {
      return escapeRegExp(body).replace(/%(?:d|i)/u, '(\\d+)');
    }
    return undefined;
  }
  const words = echoedText(program);
  if (!words.includes('$?')) return undefined;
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
  if (wanted === undefined) return false;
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
  const masking = maskingProgram(parts, index);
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
