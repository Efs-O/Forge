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
  'builtin',
  'exec',
  'env',
  'gsudo',
  'time',
  'nohup',
  'nice',
  'stdbuf',
  'timeout',
  'xargs',
  'watch',
  'strace',
  'ltrace',
  'busybox',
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

/** A PowerShell parameter bound to its value with a colon (`-Path:$PROFILE`): the value
 *  after the colon, or undefined for any other token. */
export function colonBoundValue(token: string): string | undefined {
  return /^-[A-Za-z]\w*:(.+)$/u.exec(token)?.[1];
}

/** Remove Git global options before the subcommand, including their values. */
export function gitCommandTokens(tokens: readonly string[]): readonly string[] {
  return splitGitGlobals(tokens).command;
}

interface WrapperSpec {
  readonly valueOptions: ReadonlySet<string>;
  readonly switchOptions: ReadonlySet<string>;
  readonly outputOptions?: ReadonlySet<string>;
  readonly chdirOptions?: ReadonlySet<string>;
  readonly splitStringOptions?: ReadonlySet<string>;
  readonly allowNumericFlag?: boolean;
}

const words = (text: string): ReadonlySet<string> => new Set(text ? text.split(' ') : []);

function wrapperSpec(
  values: string,
  switches: string,
  extra?: { output?: string; chdir?: string; splitString?: string; allowNumericFlag?: boolean },
): WrapperSpec {
  return {
    valueOptions: words(values),
    switchOptions: words(switches),
    ...(extra?.output ? { outputOptions: words(extra.output) } : {}),
    ...(extra?.chdir ? { chdirOptions: words(extra.chdir) } : {}),
    ...(extra?.splitString ? { splitStringOptions: words(extra.splitString) } : {}),
    ...(extra?.allowNumericFlag ? { allowNumericFlag: true } : {}),
  };
}

/** Options per wrapper: value options, known 0-arg switches, and special
 *  output/chdir/split-string options. Unknown options set `unknownOption` so
 *  callers can fail closed when a protected path appears anywhere in the
 *  statement. */
const WRAPPER_SPECS = new Map<string, WrapperSpec>([
  [
    'sudo',
    wrapperSpec(
      '-u -g -c -C -D -h -p -r -R -t -T -U -a --user --group --other-user --close-from --chdir --chroot --host --prompt --role --type --command-timeout --auth-type',
      '-A -b -E -e -H -i -K -k -l -n -P -S -s -v -V --askpass --background --preserve-env --edit --set-home --login --remove-timestamp --reset-timestamp --list --non-interactive --preserve-groups --stdin --shell --validate --version --help',
      { chdir: '-D --chdir -R --chroot' },
    ),
  ],
  ['doas', wrapperSpec('-u -c', '-L -n -s')],
  ['command', wrapperSpec('', '-p -v -V')],
  ['builtin', wrapperSpec('', '')],
  ['exec', wrapperSpec('-a', '-c -l')],
  [
    'env',
    wrapperSpec(
      '-u -C -S --unset --chdir --split-string --block-signal --default-signal --ignore-signal --argv0',
      '-i -0 -v --ignore-environment --null --debug --help --version',
      { chdir: '-C --chdir', splitString: '-S --split-string' },
    ),
  ],
  [
    'gsudo',
    wrapperSpec(
      '-u -g -c -C -w --user --group --chdir --workdir --integrity --loglevel',
      '-n -d -k --new --direct --copy --wait --system --ti --reset-timestamp',
      { chdir: '-C --chdir -w --workdir' },
    ),
  ],
  [
    'time',
    wrapperSpec('-f --format -o --output', '-p -a -v -q --portability --append --verbose --quiet', {
      output: '-o --output',
    }),
  ],
  ['nohup', wrapperSpec('', '--help --version')],
  [
    'nice',
    wrapperSpec('-n --adjustment -c --class -p --priority --policy', '--help --version', {
      allowNumericFlag: true,
    }),
  ],
  ['stdbuf', wrapperSpec('-i --input -o --output -e --error', '--help --version')],
  [
    'timeout',
    wrapperSpec(
      '-k --kill-after -s --signal',
      '--preserve-status --foreground -v --verbose --help --version',
    ),
  ],
  [
    'xargs',
    wrapperSpec(
      '-a --arg-file -d --delimiter -e -E --eof -i -I --replace -l -L --max-lines -n --max-args -P --max-procs -s --max-chars --process-slot-var',
      '-0 --null -o --open-tty -p --interactive -r --no-run-if-empty -t --verbose -x --exit --show-limits --help --version',
    ),
  ],
  [
    'watch',
    wrapperSpec(
      '-n --interval',
      '-b --beep -c --color -d --differences -e --errexit -g --chgexit -p --precise -t --no-title -x --exec -q --no-wrap -w --no-rerun',
    ),
  ],
  [
    'strace',
    wrapperSpec(
      '-o --output -p --pid -e --expr -s --string-limit --path -u --user -P -E --env -S --sort-by -O -I',
      '-f -ff -F -c -C -d -i -k -q -r -t -tt -ttt -T -v -w -x -xx -y -yy -z -Z -A',
      { output: '-o --output' },
    ),
  ],
  [
    'ltrace',
    wrapperSpec(
      '-o --output -p --pid -e -s -u -A -F -l --library -x',
      '-f -c -C -d -i -r -S -t -tt -ttt -T -V -w',
      { output: '-o --output' },
    ),
  ],
  ['busybox', wrapperSpec('', '')],
]);

/** Wrappers that take an operand of their own before the command they wrap.
 *  `timeout 30 rm` has a duration that does not start with `-`, so without this the
 *  operand would be read as the program. */
const WRAPPER_OPERANDS = new Set(['timeout']);

export interface UnwrappedWrappers {
  readonly cmdIndex: number;
  readonly outputValues: readonly string[];
  readonly chdirValues: readonly string[];
  readonly splitString: boolean;
  readonly unknownOption: boolean;
}

interface WrapperScanAcc {
  outputValues: string[];
  chdirValues: string[];
  splitString: boolean;
  unknownOption: boolean;
}

function recordOptionValue(
  spec: WrapperSpec | undefined,
  flag: string,
  value: string | undefined,
  acc: WrapperScanAcc,
): void {
  if (value !== undefined) {
    if (spec?.outputOptions?.has(flag)) acc.outputValues.push(value);
    if (spec?.chdirOptions?.has(flag)) acc.chdirValues.push(value);
  }
  if (spec?.splitStringOptions?.has(flag)) acc.splitString = true;
}

function isKnownShortCluster(spec: WrapperSpec | undefined, token: string): boolean {
  if (!spec || token.length <= 2) return false;
  return [...token.slice(1)].every((ch) => spec.switchOptions.has(`-${ch}`));
}

function stepLongWrapperOption(
  tokens: readonly string[],
  index: number,
  spec: WrapperSpec | undefined,
  acc: WrapperScanAcc,
): { nextIndex: number; stop: boolean } {
  const token = tokens[index] ?? '';
  const eq = token.indexOf('=');
  const flag = (eq >= 0 ? token.slice(0, eq) : token).toLowerCase();
  const isSplit = Boolean(spec?.splitStringOptions?.has(flag));
  if (eq >= 0) {
    if (spec?.valueOptions.has(flag)) recordOptionValue(spec, flag, token.slice(eq + 1), acc);
    else acc.unknownOption = true;
    return { nextIndex: index + 1, stop: isSplit };
  }
  if (spec?.valueOptions.has(flag)) {
    recordOptionValue(spec, flag, tokens[index + 1], acc);
    return { nextIndex: Math.min(index + 2, tokens.length), stop: isSplit };
  }
  if (!spec?.switchOptions.has(flag)) acc.unknownOption = true;
  return { nextIndex: index + 1, stop: false };
}

function stepShortWrapperOption(
  tokens: readonly string[],
  index: number,
  spec: WrapperSpec | undefined,
  acc: WrapperScanAcc,
): { nextIndex: number; stop: boolean } {
  const token = tokens[index] ?? '';
  if (spec?.allowNumericFlag && /^-\d+$/u.test(token)) {
    return { nextIndex: index + 1, stop: false };
  }
  if (spec?.valueOptions.has(token)) {
    recordOptionValue(spec, token, tokens[index + 1], acc);
    return {
      nextIndex: Math.min(index + 2, tokens.length),
      stop: Boolean(spec?.splitStringOptions?.has(token)),
    };
  }
  const shortFlag = token.slice(0, 2);
  if (token.length > 2 && spec?.valueOptions.has(shortFlag)) {
    recordOptionValue(spec, shortFlag, token.slice(2), acc);
    return { nextIndex: index + 1, stop: Boolean(spec?.splitStringOptions?.has(shortFlag)) };
  }
  if (!spec?.switchOptions.has(token) && !isKnownShortCluster(spec, token)) {
    acc.unknownOption = true;
  }
  return { nextIndex: index + 1, stop: false };
}

function stepWrapperOption(
  tokens: readonly string[],
  index: number,
  spec: WrapperSpec | undefined,
  acc: WrapperScanAcc,
): { nextIndex: number; stop: boolean } {
  const token = tokens[index] ?? '';
  return token.startsWith('--')
    ? stepLongWrapperOption(tokens, index, spec, acc)
    : stepShortWrapperOption(tokens, index, spec, acc);
}

function skipWrapperOptions(
  tokens: readonly string[],
  start: number,
  wrapper: string,
  acc: WrapperScanAcc,
): number {
  let index = start;
  let operands = WRAPPER_OPERANDS.has(wrapper) ? 1 : 0;
  const spec = WRAPPER_SPECS.get(wrapper);
  while (index < tokens.length) {
    const token = tokens[index] ?? '';
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(token)) {
      index += 1;
      continue;
    }
    if (token === '--') {
      index += 1;
      if (operands > 0 && index < tokens.length) index += 1;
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
    const step = stepWrapperOption(tokens, index, spec, acc);
    index = step.nextIndex;
    if (step.stop) break;
  }
  return index;
}

/** Unwrap leading wrapper commands, returning the wrapped command index and
 *  any output, chdir, split-string, or unknown options encountered. */
export function unwrapCommandWrappers(tokens: readonly string[]): UnwrappedWrappers {
  let index = 0;
  const acc: WrapperScanAcc = {
    outputValues: [],
    chdirValues: [],
    splitString: false,
    unknownOption: false,
  };
  while (index < tokens.length) {
    while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[index] ?? '')) {
      index += 1;
    }
    const wrapper = baseProgram(tokens[index] ?? '');
    if (!PREFIXES.has(wrapper)) break;
    index = skipWrapperOptions(tokens, index + 1, wrapper, acc);
    if (acc.splitString) break;
  }
  if (tokens[index] === '&') index += 1;
  return { cmdIndex: index, ...acc };
}

/** The index of the real program, after the wrapper words in `PREFIXES`, their
 *  options and any `NAME=value` assignments in front of them. */
export function skipCommandWrappers(tokens: readonly string[]): number {
  return unwrapCommandWrappers(tokens).cmdIndex;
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

/** Fold tokens to lower case for flag and subcommand comparisons. */
export const lower = (tokens: readonly string[]) => tokens.map((token) => token.toLowerCase());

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
