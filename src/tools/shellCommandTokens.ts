/** Program and Git invocation normalization shared by shell classification rules. */

/** Which shell a command line will actually be run in. Owned here because both
 *  the classifier and its read-only rules need it, and neither should own the
 *  other. */
export type ShellKind = 'pwsh' | 'powershell' | 'bash';

export function baseProgram(value: string): string {
  return (value.split(/[\\/]/u).pop() ?? value).replace(/\.(exe|cmd|bat)$/iu, '').toLowerCase();
}

/** Words that only wrap another command, so the real program sits after them.
 *  Every deny rule and the delete-target reader find the program through this set,
 *  so a wrapper that is not here turns a refused `rm -rf ..` into a plain run:
 *  `timeout 30 rm -rf ..`, `nohup rm -rf .. &` and `time rm -rf ..` all ran with
 *  nothing shown (BL-088). */
const PREFIXES = new Set([
  'sudo',
  'doas',
  'command',
  'env',
  'gsudo',
  'time',
  'nohup',
  'nice',
  'stdbuf',
  'timeout',
  'watch',
  'strace',
]);
const GIT_VALUE_OPTIONS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
]);
const GIT_SWITCHES = new Set([
  '-p',
  '-P',
  '--paginate',
  '--no-pager',
  '--bare',
  '--no-replace-objects',
  '--no-lazy-fetch',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-optional-locks',
]);

export interface GitInvocation {
  /** The tokens with git's global options (and their values) removed. */
  command: readonly string[];
  /** The removed global options and values. */
  globals: readonly string[];
  /** A global option outside the known sets was skipped, e.g. `--exec-path=/x`. */
  unknownGlobal: boolean;
}

/**
 * Splits git's global options off the subcommand. Unknown options are skipped
 * too, so a deny rule still finds `reset --hard` after one, and are flagged so a
 * read-only check can refuse what it does not understand.
 */
export function splitGitGlobals(tokens: readonly string[]): GitInvocation {
  // The same peel every other rule uses: a wrapper's own options and operands
  // (`timeout 30 git -C /repo reset --hard`) must not hide the subcommand.
  const gitIndex = skipCommandWrappers(tokens);
  if (baseProgram(tokens[gitIndex] ?? '') !== 'git') {
    return { command: tokens, globals: [], unknownGlobal: false };
  }
  let index = gitIndex + 1;
  let unknownGlobal = false;
  while (index < tokens.length) {
    const option = tokens[index] ?? '';
    if (GIT_VALUE_OPTIONS.has(option)) {
      if (index + 1 >= tokens.length) break;
      index += 2;
    } else if (
      GIT_SWITCHES.has(option) ||
      /^--(?:git-dir|work-tree|namespace|config-env)=/u.test(option) ||
      /^-[Cc].+/u.test(option)
    ) {
      index += 1;
    } else if (/^-./u.test(option)) {
      unknownGlobal = true;
      index += 1;
    } else {
      break;
    }
  }
  return {
    command: [...tokens.slice(0, gitIndex + 1), ...tokens.slice(index)],
    globals: tokens.slice(gitIndex + 1, index),
    unknownGlobal,
  };
}

/** Remove Git global options before the subcommand, including their values. */
export function gitCommandTokens(tokens: readonly string[]): readonly string[] {
  return splitGitGlobals(tokens).command;
}

/** Options that carry their own value, per wrapper: `sudo -u root rm` has to
 *  reach `rm`, and `-u` must not be read as the program. `env -S` hands the rest
 *  of the line to a shell as one string, so the scan stops there. */
const WRAPPER_VALUE_OPTIONS = new Map<string, ReadonlySet<string>>([
  [
    'sudo',
    new Set([
      '-u',
      '-g',
      '-c',
      '-d',
      '-h',
      '-p',
      '-r',
      '-t',
      '--user',
      '--group',
      '--other-user',
      '--close-from',
      '--chdir',
      '--host',
      '--prompt',
      '--role',
      '--type',
      '--command-timeout',
    ]),
  ],
  ['doas', new Set(['-u', '-c'])],
  ['env', new Set(['-u', '-c', '-s', '--unset', '--chdir', '--split-string'])],
  ['gsudo', new Set(['-u', '--user', '-g', '--group', '-c', '--chdir'])],
  ['time', new Set(['-f', '--format', '-o', '--output'])],
  ['nice', new Set(['-n', '--adjustment', '-c', '--class', '-p', '--priority', '--policy'])],
  ['stdbuf', new Set(['-i', '--input', '-o', '--output', '-e', '--error'])],
  ['timeout', new Set(['-k', '--kill-after', '-s', '--signal'])],
  ['watch', new Set(['-n', '--interval'])],
  [
    'strace',
    new Set([
      '-o',
      '--output',
      '-p',
      '--pid',
      '-e',
      '--expr',
      '-s',
      '--string-limit',
      '--path',
      '-u',
      '--user',
    ]),
  ],
]);

/** Wrappers that take an operand of their own before the command they wrap.
 *  `timeout 30 rm` has a duration that does not start with `-`, so without this the
 *  operand would be read as the program. */
const WRAPPER_OPERANDS = new Set(['timeout']);

/** The index of the real program, after the wrapper words in `PREFIXES`, their
 *  options and any `NAME=value` assignments in front of them. */
function skipCommandWrappers(tokens: readonly string[]): number {
  let index = 0;
  while (index < tokens.length) {
    const wrapper = baseProgram(tokens[index] ?? '');
    if (!PREFIXES.has(wrapper)) break;
    index += 1;
    let operands = WRAPPER_OPERANDS.has(wrapper) ? 1 : 0;
    while (index < tokens.length) {
      const token = tokens[index] ?? '';
      if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(token)) {
        index += 1;
        continue;
      }
      if (token === '--') {
        index += 1;
        // `timeout -- 30 rm`: the separator ends the options, not the duration the
        // wrapper still needs.
        if (operands > 0 && index < tokens.length) {
          operands -= 1;
          index += 1;
        }
        break;
      }
      if (!token.startsWith('-') || token === '-') {
        if (operands > 0) {
          operands -= 1;
          index += 1;
          continue;
        }
        break;
      }
      const option = token.toLowerCase();
      if (WRAPPER_VALUE_OPTIONS.get(wrapper)?.has(option)) index += 1;
      index += 1;
      // env -S consumes the rest as one shell command string.
      if (wrapper === 'env' && (option === '-s' || option === '--split-string')) break;
    }
  }
  if (tokens[index] === '&') index += 1;
  return index;
}

/**
 * Where one of `names` runs in command position: the statement's own program, or
 * a git subcommand, so a rule written for `rm` also reads `git rm`. Shared by
 * every deny rule and by the delete-target reader, so what gets gated and what an
 * approval key may cover cannot disagree about where the command starts.
 */
export function commandIndexes(tokens: readonly string[], names: readonly string[]): number[] {
  const index = skipCommandWrappers(tokens);
  const program = baseProgram(tokens[index] ?? '');
  if (names.includes(program)) return [index];
  if (program === 'git' && names.includes((tokens[index + 1] ?? '').toLowerCase()))
    return [index + 1];
  return [];
}

/** The option tokens (`-r`, `--recursive`, `/s`) of a command's arguments. */
export function commandFlags(tokens: readonly string[]): string[] {
  return tokens.filter((token) => token.startsWith('-') || token.startsWith('/'));
}

/**
 * `git rm --cached <path>` unstages a path and leaves the file on disk: it
 * deletes nothing, so no recursive-delete rule may read it as one. Shared by
 * every rule that can match `rm` (the two `rm` rules, `recursive Remove-Item`,
 * which takes `rm` as PowerShell's alias) and by `rdeleteTargetsFor`, so the
 * exclusion cannot disagree between what gets gated and what an approval key
 * may cover.
 *
 * The token must be exactly `--cached` and must sit **before** `--`: git reads
 * everything after the separator as pathnames, so `git rm -r -- --cached dir`
 * really does delete a folder named `--cached` beside `dir`.
 */
export function isGitRmCachedOnly(tokens: readonly string[]): boolean {
  const index = commandIndexes(tokens, ['git'])[0];
  if (index === undefined) return false;
  const rest = tokens.slice(index + 1).map((token) => token.toLowerCase());
  if (rest[0] !== 'rm') return false;
  const args = rest.slice(1);
  const separator = args.indexOf('--');
  return (separator >= 0 ? args.slice(0, separator) : args).includes('--cached');
}
