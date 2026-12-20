import { baseProgram } from './shellCommandTokens';

type NestedShellKind = 'bash' | 'pwsh';

/** Scan from the opening `$(` to the index after its matching `)`, or undefined if unclosed. */
function scanParenSubstitutionEnd(command: string, openIndex: number): number | undefined {
  let depth = 1;
  let index = openIndex + 2;
  let quote: 'single' | 'double' | undefined;
  let escaped = false;
  while (index < command.length && depth > 0) {
    const char = command[index] ?? '';
    if (escaped) escaped = false;
    else if (char === '\\') escaped = true;
    else if (quote === 'single') {
      if (char === "'") quote = undefined;
    } else if (quote === 'double') {
      if (char === '"') quote = undefined;
    } else if (char === "'") quote = 'single';
    else if (char === '"') quote = 'double';
    else if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    index += 1;
  }
  return depth === 0 ? index : undefined;
}

function consumeQuotedValue(command: string, start: number, quote: string): number | undefined {
  let index = start + 1;
  while (index < command.length && command[index] !== quote) index += 1;
  return command[index] === quote ? index + 1 : undefined;
}

function consumeBashAssignmentValue(command: string, start: number): number | undefined {
  const opening = command.slice(start, start + 2);
  if (opening === '$(') return scanParenSubstitutionEnd(command, start);
  const first = command[start];
  if (first === '`' || first === "'" || first === '"') {
    return consumeQuotedValue(command, start, first);
  }
  let index = start;
  while (index < command.length && !/[\s;]/u.test(command[index] ?? '')) index += 1;
  return index;
}

/** True for a bash command line containing only variable assignments. Values
 *  may contain command substitutions, whose commands are classified separately. */
export function isBashAssignmentOnly(command: string): boolean {
  let index = 0;
  const skipSpace = (): void => {
    while (/\s/u.test(command[index] ?? '')) index += 1;
  };
  while (index < command.length) {
    skipSpace();
    if (command[index] === ';') {
      index += 1;
      skipSpace();
    }
    const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/u.exec(command.slice(index));
    if (!assignment) return false;
    const afterValue = consumeBashAssignmentValue(command, index + assignment[0].length);
    if (afterValue === undefined) return false;
    index = afterValue;
    skipSpace();
    if (index < command.length && command[index] !== ';') return false;
  }
  return true;
}

function maskAssignmentSubstitution(
  command: string,
  valueStart: number,
): { nextIndex: number; text: string } {
  if (command.startsWith('$(', valueStart)) {
    const end = scanParenSubstitutionEnd(command, valueStart);
    return end !== undefined
      ? { nextIndex: end, text: 'assignment_value' }
      : { nextIndex: command.length, text: command.slice(valueStart) };
  }
  if (command[valueStart] === '`') {
    const end = consumeQuotedValue(command, valueStart, '`');
    return end !== undefined
      ? { nextIndex: end, text: 'assignment_value' }
      : { nextIndex: command.length, text: '' };
  }
  return { nextIndex: valueStart, text: '' };
}

/** Hide a substitution only when it supplies an assignment value; command
 *  substitutions used as commands retain the parser's conservative behavior. */
export function maskBashAssignmentSubstitutions(command: string): string {
  let index = 0;
  let result = '';
  let statementStart = true;
  while (index < command.length) {
    if (statementStart) {
      const whitespace = /^\s+/u.exec(command.slice(index))?.[0];
      if (whitespace) {
        result += whitespace;
        index += whitespace.length;
        continue;
      }
      if (command.startsWith('export ', index)) {
        result += 'export ';
        index += 'export '.length;
        continue;
      }
      const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/u.exec(command.slice(index));
      if (assignment) {
        const masked = maskAssignmentSubstitution(command, index + assignment[0].length);
        result += assignment[0] + masked.text;
        index = masked.nextIndex;
        statementStart = false;
        continue;
      }
      statementStart = false;
    }
    const char = command[index] ?? '';
    result += char;
    index += 1;
    if (char === ';' || char === '|') statementStart = true;
  }
  return result;
}

function expandKnownBashVariables(token: string, variables: ReadonlyMap<string, string>): string {
  return token.replace(
    /\$([A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})/gu,
    (raw, named: string) => {
      const name = named.startsWith('{') ? named.slice(1, -1) : named;
      return variables.get(name) ?? raw;
    },
  );
}

const KNOWN_HOME_VAR_PATTERN =
  /\$(?:\{(?:HOME|USERPROFILE)(?:[^A-Za-z0-9_}][^}]*)?\}|(?:HOME|USERPROFILE)\b)/giu;

const BASH_ASSIGNMENT_BUILTINS = new Set(['export', 'readonly', 'declare', 'local', 'typeset']);

/** Expand literal bash assignments (including `$HOME`/`$USERPROFILE`-anchored
 *  paths) for later statements and redirect targets on this command line.
 *  Runtime values remain opaque so the guards do not guess what the shell
 *  will compute. */
export function expandLiteralBashAssignments<R extends { target: string; statementIndex: number }>(
  source: readonly (readonly string[])[],
  redirects: readonly R[] = [],
): { statements: string[][]; redirects: R[] } {
  const variables = new Map<string, string>();
  const expandedRedirects: R[] = redirects.map((redirect) => ({ ...redirect }));
  const statements = source.map((original, index) => {
    const statement = [...original];
    let start = 0;
    if (BASH_ASSIGNMENT_BUILTINS.has(statement[0] ?? '')) {
      start = 1;
      while (start < statement.length && (statement[start] ?? '').startsWith('-')) start += 1;
    }
    const assigned = statement.slice(start);
    if (
      assigned.length > 0 &&
      assigned.every((token) => /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/su.test(token))
    ) {
      for (const token of assigned) {
        const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/su.exec(token);
        if (!match) continue;
        const [, name = '', rawValue = ''] = match;
        const value = expandKnownBashVariables(rawValue, variables);
        const withoutKnownHome = value.replace(KNOWN_HOME_VAR_PATTERN, '');
        if (!/[$`]/u.test(withoutKnownHome)) variables.set(name, value);
      }
      return statement;
    }
    for (const redirect of expandedRedirects) {
      if (redirect.statementIndex === index) {
        redirect.target = expandKnownBashVariables(redirect.target, variables);
      }
    }
    return statement.map((token) => expandKnownBashVariables(token, variables));
  });
  return { statements, redirects: expandedRedirects };
}

/** A PowerShell block that is only an expression over `$` variables. */
export function isPurePwshExpression(block: string): boolean {
  const unquoted = block.replace(/'[^']*'|"[^"$`]*"/gu, '""').trim();
  return /^\$/u.test(unquoted) && !/[()=;|&{}[\]`]/u.test(unquoted);
}

export interface NestedShellCommand {
  command: string;
  shell: NestedShellKind;
}

/** Remove bash loop/branch syntax so statement classification reaches its command. */
export function executableStatements(statements: readonly (readonly string[])[]): string[][] {
  return statements.flatMap((source) => {
    const statement = [...source];
    while (
      statement.length &&
      ['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{'].includes(
        (statement[0] ?? '').toLowerCase(),
      )
    ) {
      statement.shift();
    }
    if (statement.at(-1) === '}') statement.pop();
    const first = (statement[0] ?? '').toLowerCase();
    if (!statement.length || ['done', 'fi', 'esac'].includes(first)) return [];
    // `for x in ...`, `select x in ...`, and `case x in` are syntax headers;
    // keep `for`/`select` when they carry a substitution or process substitution
    // so the owner-file and read-only checks still judge it.
    if (['for', 'select'].includes(first)) {
      if (statement.some((token) => /\$\(|`|\(/u.test(token))) return [statement];
      return [];
    }
    if (first === 'case') {
      const arm = statement.findIndex((token) => /^[^()]+\)$/u.test(token));
      if (arm < 0) return [];
      statement.splice(0, arm + 1);
    }
    if (/^[^()]+\)$/u.test(first)) statement.shift();
    while (statement.at(-1) === ';;') statement.pop();
    return statement.length ? [statement] : [];
  });
}

const POSIX_SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh']);
// Shell options that take the next argument as their value (`bash -o pipefail -c ...`).
const POSIX_VALUE_OPTIONS = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']);
// Windows PowerShell options that take a value; its first bare argument starts the command.
const POWERSHELL_VALUE_OPTIONS = new Set([
  '-executionpolicy',
  '-ep',
  '-ex',
  '-inputformat',
  '-if',
  '-outputformat',
  '-of',
  '-windowstyle',
  '-w',
  '-psconsolefile',
  '-version',
  '-v',
  '-configurationname',
  '-config',
  '-workingdirectory',
  '-wd',
]);

/** `-c`, `-co`, ... `-command`, `-cwa`, `-commandwithargs`, with `-`, `--` or `/`. */
function isPwshCommandOption(token: string): boolean {
  const name = token.toLowerCase().replace(/^(?:--?|\/)/u, '');
  if (name === token.toLowerCase()) return false;
  return (
    name === 'cwa' || name === 'commandwithargs' || (name.length > 0 && 'command'.startsWith(name))
  );
}
function extractPosixShellCommand(
  statement: readonly string[],
  index: number,
): NestedShellCommand | undefined {
  for (let arg = index + 1; arg < statement.length; arg += 1) {
    const option = statement[arg] ?? '';
    if (option === '--') break;
    if (POSIX_VALUE_OPTIONS.has(option)) {
      arg += 1;
      continue;
    }
    if (!/^[-+]/u.test(option) || option === '-') break;
    if (option === '-c' || (/^-[a-zA-Z]+$/u.test(option) && option.slice(1).includes('c'))) {
      const value = statement[arg + 1];
      if (value) return { command: value, shell: 'bash' };
    }
    const attached = /^-[a-zA-Z]*c([\s\S]+)$/u.exec(option);
    if (attached) return { command: attached[1], shell: 'bash' };
  }
  return undefined;
}

function attachedPwshCommand(rawOption: string): string | undefined {
  const match =
    /^(?:--?|\/)(?:commandwithargs|cwa|command|comman|comma|comm|com|co|c)[:=]([\s\S]+)$/iu.exec(
      rawOption,
    );
  return match?.[1];
}

function extractPwshCommand(
  statement: readonly string[],
  index: number,
  program: string,
): NestedShellCommand | undefined {
  for (let arg = index + 1; arg < statement.length; arg += 1) {
    const rawOption = statement[arg] ?? '';
    const option = rawOption.toLowerCase();
    if (isPwshCommandOption(option)) {
      const value = statement[arg + 1];
      return value ? { command: value, shell: 'pwsh' } : undefined;
    }
    if (option === '-encodedcommand' || option === '-enc' || option === '-ec') break;
    if (option === '-file' || option === '-f') break;
    if (POWERSHELL_VALUE_OPTIONS.has(option)) {
      arg += 1;
      continue;
    }
    const attached = attachedPwshCommand(rawOption);
    if (attached) return { command: attached, shell: 'pwsh' };
    // Windows PowerShell reads its first bare argument as -Command; pwsh
    // 7 reads it as -File, which runs a script rather than a command string.
    if (!option.startsWith('-')) {
      return program === 'powershell'
        ? { command: statement.slice(arg).join(' '), shell: 'pwsh' }
        : undefined;
    }
  }
  return undefined;
}

function extractXargsCommand(
  statement: readonly string[],
  index: number,
): NestedShellCommand | undefined {
  let arg = index + 1;
  while (arg < statement.length && (statement[arg] ?? '').startsWith('-')) {
    const option = statement[arg] ?? '';
    arg += 1;
    if (['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s'].includes(option)) arg += 1;
  }
  return arg < statement.length
    ? { command: statement.slice(arg).join(' '), shell: 'bash' }
    : undefined;
}

/** Tokens that may stand before a command without taking it out of command
 *  position: the wrappers that pass the command through, and the shell keywords
 *  a statement splits at. */
const COMMAND_PREFIX_TOKENS = new Set([
  'command',
  'builtin',
  'time',
  '!',
  '{',
  'if',
  'then',
  'else',
  'elif',
  'while',
  'until',
  'do',
]);

/** True when this position starts the statement's command: everything before it
 *  is an assignment or one of those tokens. `eval` is ordinary text too often to
 *  match anywhere (`rg eval src` is a search for the word, not an eval). */
function inCommandPosition(statement: readonly string[], index: number): boolean {
  return statement
    .slice(0, index)
    .every(
      (token) =>
        /^[A-Za-z_][A-Za-z0-9_]*=/u.test(token) || COMMAND_PREFIX_TOKENS.has(token.toLowerCase()),
    );
}

/** `eval` concatenates its arguments and feeds them to the current shell, so
 *  they are shell text exactly like `sh -c`'s argument (BL-077). */
function extractEvalCommand(
  statement: readonly string[],
  index: number,
): NestedShellCommand | undefined {
  const value = statement.slice(index + 1).join(' ');
  return value.trim() ? { command: value, shell: 'bash' } : undefined;
}

/** The shell command string this argv position passes to another shell, if any.
 *  Python, Node, Perl and Ruby source is not shell syntax and is never scanned. */
function nestedCommandAt(
  statement: readonly string[],
  index: number,
  program: string,
): NestedShellCommand | undefined {
  if (POSIX_SHELLS.has(program)) return extractPosixShellCommand(statement, index);
  if (program === 'pwsh' || program === 'powershell')
    return extractPwshCommand(statement, index, program);
  if (program === 'cmd') {
    const switchIndex = statement.findIndex(
      (token, arg) => arg > index && /^\/[ck]$/iu.test(token),
    );
    const value = switchIndex >= 0 ? statement[switchIndex + 1] : undefined;
    return value ? { command: value, shell: 'bash' } : undefined;
  }
  if (program === 'xargs') return extractXargsCommand(statement, index);
  return undefined;
}

const ENV_VALUE_OPTIONS = new Set([
  '-u',
  '-C',
  '--unset',
  '--chdir',
  '--block-signal',
  '--default-signal',
  '--ignore-signal',
  '--argv0',
]);

function extractEnvSplitString(
  statement: readonly string[],
  index: number,
): NestedShellCommand | undefined {
  for (let arg = index + 1; arg < statement.length; arg += 1) {
    const token = statement[arg] ?? '';
    if (token === '--') break;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(token)) continue;
    if (token === '-S' || token === '--split-string') {
      const value = statement[arg + 1];
      return value ? { command: value, shell: 'bash' } : undefined;
    }
    const attached = /^(?:--split-string=|-S)([\s\S]+)$/u.exec(token);
    if (attached) return { command: attached[1], shell: 'bash' };
    if (ENV_VALUE_OPTIONS.has(token)) {
      arg += 1;
      continue;
    }
    if (!token.startsWith('-') || token === '-') break;
  }
  return undefined;
}

/** Find shell command strings passed as argv values; interpreter source is deliberately excluded. */
export function extractCommandStrings(
  statements: readonly (readonly string[])[],
): NestedShellCommand[] {
  const found: NestedShellCommand[] = [];
  for (const statement of statements) {
    for (let index = 0; index < statement.length; index += 1) {
      const program = baseProgram(statement[index] ?? '');
      if (program === 'env') {
        const nestedEnv = extractEnvSplitString(statement, index);
        if (nestedEnv) found.push(nestedEnv);
        if (nestedEnv) break;
      }
      if (program === 'eval' && inCommandPosition(statement, index)) {
        const nested = extractEvalCommand(statement, index);
        if (nested) found.push(nested);
        // The nested pass re-reads everything after `eval`, so scanning the same
        // statement again would classify every suffix once more (BL-077).
        break;
      }
      const nested = nestedCommandAt(statement, index, program);
      if (nested) found.push(nested);
    }
  }
  return found;
}
