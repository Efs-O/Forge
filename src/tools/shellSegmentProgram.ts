/**
 * The program a shell segment runs: its basename, the arguments after it, and
 * the introducer and flag skip that finds it. The gate matcher and the
 * printed-status reader both read programs this way, so the rule lives once.
 */

import type { CommandPart } from './shellCommandParts';
import type { ShellWord } from './shellWords';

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
export function partProgram(part: CommandPart): SegmentProgram | undefined {
  return tokensProgram(part.tokens);
}

/** The words after `program`, with their quoting. `tokensProgram` takes the
 *  args as the tail of the part's tokens, so the same tail of `words` holds them. */
export function programWords(part: CommandPart, program: SegmentProgram): ShellWord[] {
  return part.words.slice(part.words.length - program.args.length);
}

/** The program a list of words runs, with the introducer/flag skip and the
 *  basename reduction: the guard is about which program runs, not which path
 *  spelled it. */
export function tokensProgram(tokens: string[]): SegmentProgram | undefined {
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
export function basenameOf(token: string): string {
  const [last = ''] = token.toLowerCase().split(/[\\/]/u).slice(-1);
  return last;
}
