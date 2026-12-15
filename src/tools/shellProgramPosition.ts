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
 * about which program runs, not which path spelled it.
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
  const first = part.tokens.find(
    (token) =>
      !PROGRAM_INTRODUCERS.has(token) &&
      !token.startsWith('-') &&
      !ENVIRONMENT_ASSIGNMENT.test(token),
  );
  if (first === undefined) return undefined;
  const [program = first] = first.toLowerCase().split(/[\\/]/u).slice(-1);
  const index = part.tokens.indexOf(first);
  return { program, args: part.tokens.slice(index + 1) };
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

/** Whether what follows the echo reaches the output: nothing, or a single
 *  `| tee` that is last and redirect-free (`tee -a log` also writes the file,
 *  but stdout still reaches the tool result). */
function echoTailReachesOutput(
  parts: CommandPart[],
  index: number,
  echoPart: CommandPart,
): boolean {
  if (echoPart.sep === '') return true;
  if (echoPart.sep !== '|') return false;
  const tee = parts[index + 2];
  if (tee === undefined || tee.sep !== '' || partProgram(tee)?.program !== 'tee') return false;
  return !tee.tokens.some(isFileRedirect);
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
 * The shape (decided 2026-12-15, the S1 defect): the gate ends with `;` (or a
 * newline), the very next segment is an `echo` or `printf` whose words contain
 * `$?`, it has no file redirect, and what follows it is nothing or a single `|
 * tee` that is last and redirect-free — so the printed line reaches the tool
 * result. The pattern is the segment's words with `$?` (or, for `printf`, the
 * first `%d`/`%i` of the format) replaced by a number; the LAST match wins.
 */
function printedGateStatus(
  parts: CommandPart[],
  index: number,
  output: string | undefined,
): number | undefined {
  if (output === undefined) return undefined;
  const echoPart = statusEchoPart(parts, index);
  if (echoPart === undefined) return undefined;
  if (echoPart.tokens.some(isFileRedirect)) return undefined;
  if (!echoTailReachesOutput(parts, index, echoPart)) return undefined;
  const program = partProgram(echoPart);
  if (program === undefined) return undefined;
  const pattern = statusPattern(program);
  if (pattern === undefined) return undefined;
  return lastPrintedStatus(pattern, output);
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
 * leading arguments) AND its own exit status reached the evidence: either the
 * shell reported it for the whole line, or a trailing `; echo "exit: $?"`
 * segment PRINTED it into the output and printed 0.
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
  const wanted = segmentPrograms(gate)[0];
  if (wanted === undefined) return false;
  return parts.some((part, index) => {
    const running = partProgram(part);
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
  const wanted = segmentPrograms(gate)[0];
  if (wanted === undefined) return false;
  return parts.some((part) => {
    const running = partProgram(part);
    if (running === undefined || running.program !== wanted.program) return false;
    return wanted.args.every((arg, position) => running.args[position] === arg);
  });
}

/** The index of the LAST segment that runs `gate`, or -1 when none does. */
function lastGateIndex(parts: CommandPart[], wanted: SegmentProgram): number {
  let index = -1;
  for (let at = 0; at < parts.length; at += 1) {
    const running = partProgram(parts[at]);
    if (running === undefined || running.program !== wanted.program) continue;
    if (!wanted.args.every((arg, position) => running.args[position] === arg)) continue;
    index = at;
  }
  return index;
}

/** The program that ends the mask: the last stage of the pipe chain after the
 *  gate (`; echo "exit: $?" | tail -1` is `tail`, not `echo`). */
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
  const wanted = segmentPrograms(gate)[0];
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

/** The cause when the segment after the gate is a status echo: redirected to a
 *  file, or printed with a nonzero status. Undefined when the shape does not
 *  hold or the printed status is not in the output — the caller then names the
 *  program that masks the gate instead. */
function statusEchoMissCause(
  parts: CommandPart[],
  index: number,
  gate: string,
  output: string | undefined,
): string | undefined {
  const echoPart = statusEchoPart(parts, index);
  if (echoPart === undefined) return undefined;
  if (echoPart.tokens.some(isFileRedirect)) {
    return ` The \`echo $?\` after \`${gate}\` writes to a file, so its status is not in the output: print it to the output, or end the line with the gate.`;
  }
  if (!echoTailReachesOutput(parts, index, echoPart)) return undefined;
  const status = printedGateStatus(parts, index, output);
  if (status === undefined) return undefined;
  return ` \`${gate}\` printed exit ${status}: it failed.`;
}
