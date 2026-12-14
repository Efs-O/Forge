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

/** Split a command into the segments the shell would run in order. */
function commandSegments(command: string): string[][] {
  return command.split(/&&|\|\||[;\n|]/u).map((segment) =>
    segment
      .split(/\s+/u)
      .map((token) => token.replace(/^['"]+|['"]+$/gu, ''))
      .filter((token) => token.length > 0),
  );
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
