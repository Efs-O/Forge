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

/**
 * Whether `command` ran `gate` (the program, and, when the gate names them, the
 * leading arguments) AND the exit code the shell reports for the whole line is
 * that gate's own. The gate is read the same way as a command, so a declaration
 * of `npm run check:changed` matches that call and not the string
 * `check:changed` sitting inside some other word.
 *
 * Any matching command counts, so `npx vitest run | tail -20; npx vitest run`
 * passes on its second, unmasked run rather than failing on the piped first.
 */
export function commandRanGateWithVisibleExit(command: string, gate: string): boolean {
  const parts = commandParts(command);
  const wanted = segmentPrograms(gate)[0];
  if (wanted === undefined) return false;
  return parts.some((part, index) => {
    const running = partProgram(part);
    if (running === undefined || running.program !== wanted.program) return false;
    if (!wanted.args.every((arg, position) => running.args[position] === arg)) return false;
    return exitStatusIsReported(parts, index);
  });
}
