/**
 * Which program each shell segment actually runs.
 *
 * Two guards need this answer and they must not disagree: the CI-lock wait
 * decides whether a command is heavy (`shellCiWait.ts`), and stop check S1
 * decides whether a declared gate ran (`stopChecks.ts`). Both need THE PROGRAM,
 * not "the word appears somewhere in the command": `rg -n vitest src` and
 * `git commit -m "run vitest first"` read the word and run no gate, and counting
 * them would make a read-only search wait on someone else's build lock.
 *
 * A command is split on the shell's control operators first, because
 * `npm run ci && npx vitest run` is two commands and the second one is heavy.
 * Inside a segment, words that only ever introduce a program (`npx`, `time`)
 * and leading flags are skipped, and the program is reduced to its basename, so
 * `./node_modules/.bin/vitest` answers `vitest`: the guard is about which
 * program runs, not which path spelled it.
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

/** Split a command into the segments the shell would run in order, each segment
 *  already cut into tokens.
 *
 *  Quote-aware, because the operators also appear inside patterns:
 *  `rg -n "vitest|tsc" src` is ONE segment. The naive split cut it at the `|`
 *  inside the quotes, stripped the trailing quote and left `tsc` as a segment
 *  program, so a read-only search waited on another lane's build lock (BL-099).
 *  A quoted space stays one token, and a backslash escapes the next character.
 */
function commandSegments(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let current = '';
  const endToken = (): void => {
    if (current !== '') {
      tokens.push(current);
      current = '';
    }
  };
  const endSegment = (): void => {
    endToken();
    if (tokens.length > 0) segments.push(tokens);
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
      endSegment();
      index += 1;
      continue;
    }
    if (char === '|' && next === '|') {
      endSegment();
      index += 1;
      continue;
    }
    if (char === '|' || char === ';' || char === '\n') {
      endSegment();
      continue;
    }
    if (/\s/u.test(char)) {
      endToken();
      continue;
    }
    current += char;
  }
  endSegment();
  return segments;
}

export interface SegmentProgram {
  /** The program's basename, lowercased: `vitest`, `npm`, `git`. */
  program: string;
  /** Every token after it, unmodified. */
  args: string[];
}

/** The program of each segment of `command`, in order. */
export function segmentPrograms(command: string): SegmentProgram[] {
  const found: SegmentProgram[] = [];
  for (const tokens of commandSegments(command)) {
    let index = 0;
    for (;;) {
      const token = tokens[index];
      if (token === undefined) break;
      if (
        !PROGRAM_INTRODUCERS.has(token) &&
        !token.startsWith('-') &&
        !ENVIRONMENT_ASSIGNMENT.test(token)
      )
        break;
      index += 1;
    }
    const token = tokens[index];
    if (token === undefined) continue;
    const [program = token] = token.toLowerCase().split(/[\\/]/u).slice(-1);
    found.push({ program, args: tokens.slice(index + 1) });
  }
  return found;
}

/**
 * Whether `command` runs the program (and, when the gate names one, the leading
 * arguments) that `gate` names. The gate is read the same way as a command, so
 * a declaration of `npm run check:changed` matches that call and not the string
 * `check:changed` sitting inside some other word.
 */
export function commandRunsGate(command: string, gate: string): boolean {
  const wanted = segmentPrograms(gate)[0];
  if (wanted === undefined) return false;
  return segmentPrograms(command).some(
    (segment) =>
      segment.program === wanted.program &&
      wanted.args.every((arg, position) => segment.args[position] === arg),
  );
}
