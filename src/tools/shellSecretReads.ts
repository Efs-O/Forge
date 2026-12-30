/**
 * The shell-token half of the secret gate: which arguments of a command name a file
 * the secret list knows, and whether that file can be located.
 *
 * Split out of `secretPaths.ts` at the seam that file's own comments already name:
 * `secretPaths.ts` owns the pattern list and the matcher, and this file asks that
 * matcher of shell statements. They change for different reasons — the list changes
 * when the owner approves another pattern, this file changes when the shell grammar
 * does — and the token scanners are what `shellPolicy.ts` and the shell tool's
 * approval gate consume, so a reader looking for "what does this command read" lands
 * here instead of halfway down a 500-line matcher.
 *
 * `tokenPathCandidate` stays in `secretPaths.ts`, because `ownerPaths.ts`,
 * `shellWritePositions.ts` and the deny list read the same token grammar for other
 * lists: three spellings of one token rule is how `git rm -f README.md` and
 * `git rm -f notes.env.md` got judged differently rather than consistently.
 */
import * as os from 'os';
import {
  matchesSecretPattern,
  resolvePathForMatch,
  secretPathAllowListFor,
  secretPatternsFor,
  tokenPathCandidate,
} from './secretPaths';
import { globSecretPattern, isGlobToken, revPathOf } from './secretReadTargets';
import type { ForgeConfig } from '../config/types';
import { baseProgram, type ShellKind } from './shellCommandTokens';
import { isMetadataOnlyRead } from './shellReadOnlyRules';

const PATTERN_PROGRAMS = new Set(['grep', 'egrep', 'fgrep', 'rg']);
/**
 * `Select-String`'s parameters, read from `Get-Command Select-String | % Parameters`
 * on this machine under the `pwsh` this tool classifies (PowerShell 7.6.9), each under
 * its name and its aliases (`LiteralPath` carries `PSPath` and `LP`; Windows PowerShell
 * 5.1 has no `LP`, and refuses `-LP` outright): what a flag takes, so only the file
 * parameters are scanned. PowerShell binds a parameter by any prefix that names exactly
 * one of them, which is why `-Patt`, `-LiteralP` and `-LP` are real spellings, while an
 * ambiguous prefix (`-p`, `-pa`, `-li`) is refused and treated here as taking nothing.
 */
type FlagTakes = 'pattern' | 'file' | 'value' | 'switch';
const SELECT_STRING_FLAG_TAKES = new Map<string, FlagTakes>([
  ['pattern', 'pattern'],
  ['path', 'file'],
  ['literalpath', 'file'],
  ['pspath', 'file'],
  ['lp', 'file'],
  ['context', 'value'],
  ['include', 'value'],
  ['exclude', 'value'],
  ['encoding', 'value'],
  ['inputobject', 'value'],
  ['pipelinevariable', 'value'],
  ['list', 'switch'],
  ['notmatch', 'switch'],
  ['simplematch', 'switch'],
  ['casesensitive', 'switch'],
  ['allmatches', 'switch'],
  ['quiet', 'switch'],
]);

/** Which parameter a flag token names, or undefined when its prefix is ambiguous or
 *  unknown. `-Path` and `-Path:.env` and `-PS:C:\proj\.env` all name the same thing. */
function selectStringFlagTakes(token: string): FlagTakes | undefined {
  const prefix = /^-([\w]+)/u.exec(token)?.[1]?.toLowerCase();
  if (!prefix) return undefined;
  const named = [...SELECT_STRING_FLAG_TAKES.keys()].filter((name) => name.startsWith(prefix));
  return named.length === 1 ? SELECT_STRING_FLAG_TAKES.get(named[0] ?? '') : undefined;
}
/** The grep options that take a value (so their operand is never a pattern):
 *  shared with `shellGrepRetry.ts`, which skips these values when merging a
 *  retry's patterns. */
export const GREP_VALUE_OPTIONS = new Set([
  '-m',
  '-A',
  '-B',
  '-C',
  '-d',
  '-D',
  '--max-count',
  '--after-context',
  '--before-context',
  '--context',
  '--directories',
  '--devices',
  '--include',
  '--exclude',
  '--exclude-from',
  '--exclude-dir',
  '--binary-files',
  '--label',
  '--context-separator',
  '--group-separator',
]);
const RG_VALUE_OPTIONS = new Set([
  '-g',
  '-t',
  '-T',
  '-m',
  '-A',
  '-B',
  '-C',
  '-M',
  '-j',
  '--type',
  '--type-not',
  '--glob',
  '--iglob',
  '--max-count',
  '--context',
  '--after-context',
  '--before-context',
  '--max-columns',
  '--threads',
  '--max-depth',
  '--max-filesize',
  '--sort',
  '--sortr',
  '--engine',
  '--encoding',
  '--color',
  '--colors',
  '--type-add',
  '--type-clear',
]);
function markPatternProgramArgs(
  tokens: readonly string[],
  program: string,
  result: Set<number>,
): void {
  let patternSeen = false;
  let optionsEnded = false;
  const valueOptions = program === 'rg' ? RG_VALUE_OPTIONS : GREP_VALUE_OPTIONS;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index] ?? '';
    if (optionsEnded) {
      if (!patternSeen) {
        result.add(index);
        patternSeen = true;
      }
      continue;
    }
    if (token === '--') {
      result.add(index);
      optionsEnded = true;
      continue;
    }
    if (token === '-e' || token === '--regexp') {
      result.add(index);
      if (index + 1 < tokens.length) result.add(++index);
      patternSeen = true;
    } else if (token.startsWith('--regexp=')) {
      result.add(index);
      patternSeen = true;
    } else if (token === '-f' || token === '--file') {
      // Unlike -e, a file operand is itself a path and must be scanned.
      result.add(index);
      patternSeen = true;
    } else if (valueOptions.has(token)) {
      result.add(index);
      if (index + 1 < tokens.length) result.add(++index);
    } else if (token.startsWith('-') && token !== '-') {
      // Flags do not take a value. In particular, `-i` must not hide a pattern.
      result.add(index);
    } else if (!patternSeen) {
      result.add(index);
      patternSeen = true;
    }
  }
}

function markSelectStringArgs(tokens: readonly string[], result: Set<number>): void {
  // PowerShell fills a named parameter first — from the next token, or from the text
  // after a colon in `-Path:.env` — and only then binds the bare words left over, in
  // the order the parameters declare them. `Get-Help Select-String -Parameter Pattern`
  // reports position 0 and `-Parameter Path` position 1 on this machine, so a bare
  // word is the pattern only while `-Pattern` is still unbound, and every other
  // operand is a file the command reads:
  //   Select-String -Path .env -Pattern KEY   reads .env
  //   Select-String .env -Pattern KEY         reads .env
  //   Select-String -LiteralPath .env KEY     reads .env (KEY is the pattern)
  //   Select-String KEY .env                  reads .env (KEY is the pattern)
  let patternStillUnbound = !tokens
    .slice(1)
    .some((token) => selectStringFlagTakes(token) === 'pattern');
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index] ?? '';
    const takes = selectStringFlagTakes(token);
    if (takes === 'pattern') {
      // The pattern is never a path: skip the flag, and for the space form the
      // token it takes as its value.
      result.add(index);
      if (!token.includes(':') && index + 1 < tokens.length) result.add(++index);
      patternStillUnbound = false;
    } else if (takes === 'file') {
      // `-Path .env` names the file in the NEXT token: skip the flag and step over
      // the value without skipping it. `-Path:.env` carries it inside the token:
      // skip nothing, so the token is tested by the path it carries.
      if (token.includes(':')) continue;
      result.add(index);
      index += 1;
    } else if (takes === 'value') {
      // A value that is not a path (`-Encoding utf8`, `-Context 2 4`): skip both.
      result.add(index);
      if (!token.includes(':') && index + 1 < tokens.length) result.add(++index);
    } else if (token.startsWith('-')) {
      result.add(index);
    } else if (patternStillUnbound) {
      result.add(index);
      patternStillUnbound = false;
    }
  }
}

function markGitMessageArgs(tokens: readonly string[], result: Set<number>): void {
  const subcommand = tokens
    .slice(1)
    .find((token) => !token.startsWith('-'))
    ?.toLowerCase();
  if (subcommand !== 'commit' && subcommand !== 'tag') return;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index] ?? '';
    if (token === '-m' || token === '--message') {
      result.add(index);
      if (index + 1 < tokens.length) result.add(++index);
    } else if (token.startsWith('--message=') || (token.startsWith('-m') && token.length > 2)) {
      result.add(index);
    } else if ((token === '-F' || token === '--file') && tokens[index + 1] === '-') {
      result.add(index + 1);
      index += 1;
    }
  }
}

const FIND_NAME_FLAGS: ReadonlySet<string> = new Set([
  '-name',
  '-iname',
  '-path',
  '-ipath',
  '-wholename',
  '-iwholename',
]);
const FIND_EXEC_FLAGS: ReadonlySet<string> = new Set(['-exec', '-execdir', '-ok', '-okdir']);

/** `find . -name "*.pem"` only lists names; the glob is a secret read only when an
 *  exec action hands the matches to a reader. Without one, the `-name` value is ignored. */
function markFindNameArgs(tokens: readonly string[], result: Set<number>): void {
  if (tokens.some((token) => FIND_EXEC_FLAGS.has(token.toLowerCase()))) return;
  tokens.forEach((token, index) => {
    if (FIND_NAME_FLAGS.has(token.toLowerCase())) result.add(index + 1);
  });
}

/** Argument indexes which are expressions or labels, not file operands. */
function nonPathArguments(
  tokens: readonly string[],
  readsMetadataTarget: boolean,
  shell?: ShellKind,
): Set<number> {
  const result = new Set<number>();
  const program = baseProgram(tokens[0] ?? '');
  if (shell && isMetadataOnlyRead(tokens, shell) && !readsMetadataTarget) {
    return new Set(tokens.map((_, index) => index));
  }
  if (PATTERN_PROGRAMS.has(program)) markPatternProgramArgs(tokens, program, result);
  if (program === 'select-string') markSelectStringArgs(tokens, result);
  if (program === 'git') markGitMessageArgs(tokens, result);
  if (program === 'find') markFindNameArgs(tokens, result);
  return result;
}

/**
 * The first token of a statement that reads a secret path, the pattern that matched
 * it, and how many such tokens the statement has — the count is what tells a caller
 * whether this command can be keyed by ONE file at all.
 *
 * Whole tokens only: `git rm -f notes.env.md` is not a `.env` secret, and a substring
 * rule would have made every command that mentions `.env` inside a longer name ask for
 * approval (docs/CLAUDE.md, Agent-Ergonomics Traps).
 *
 * With a `resolve`, a token named relative to the folder the command runs in is
 * compared against an allow entry naming the same file absolutely — `cat .env` in a
 * workspace whose `.env` the owner allowed, the re-run finding 3 again. Without one
 * only the spelling inside the token is compared, which is what a window with no
 * folder open gets, and what the taint question gets either way.
 */
function firstSecretTokenIn(
  tokens: readonly string[],
  patterns: readonly string[],
  options: {
    home: string;
    platform: NodeJS.Platform;
    allow: readonly string[];
    shell?: ShellKind;
    resolve?: (value: string) => string | undefined;
    readsMetadataTarget?: boolean;
    /** The folder the command runs in: a glob is expanded against its names. */
    cwd?: string;
  },
): { pattern: string; candidate: string; total: number; glob: boolean } | undefined {
  let total = 0;
  let first: { pattern: string; candidate: string; glob: boolean } | undefined;
  const program = baseProgram(tokens[0] ?? '');
  const ignored = nonPathArguments(tokens, options.readsMetadataTarget === true, options.shell);
  for (let index = 1; index < tokens.length; index += 1) {
    if (
      /^\$(?:_|[A-Za-z][\w]*)\.[A-Za-z_][\w]*$/u.test(tokens[index] ?? '') &&
      tokens[index + 1]?.toLowerCase() === '-match'
    ) {
      ignored.add(index + 1);
      if (index + 2 < tokens.length) ignored.add(index + 2);
    }
    if (ignored.has(index)) continue;
    const token = tokens[index] ?? '';
    // PowerShell's `$_.Key` member expressions are values, not
    // paths. A real path still has a separator after the variable reference.
    if (/^\$(?:_|[A-Za-z][\w]*)\.[A-Za-z_][\w]*$/u.test(token)) continue;
    // PowerShell can bind a parameter's value inside the token — `-Path:.env`,
    // `-LiteralPath:C:\proj\.env` — so a flag token that survived the skip set above
    // is tested by the text after its first colon, not whole. A pattern spelled
    // `-Pattern:KEY` never reaches here: the scanner already skipped it.
    const hit = tokenSecretMatch(token, program, patterns, options);
    if (!hit) continue;
    total += 1;
    if (!first) first = hit;
  }
  return first ? { ...first, total } : undefined;
}

/** The secret pattern one shell token names, its path candidate, and whether the
 *  spelling is a glob. A `git` token with a colon is read as `<rev>:<path>` first, so
 *  `HEAD:.env` is judged as `.env`; a drive letter (`C:\x`) is not a rev. */
function tokenSecretMatch(
  token: string,
  program: string,
  patterns: readonly string[],
  options: {
    home: string;
    platform: NodeJS.Platform;
    allow: readonly string[];
    shell?: ShellKind;
    resolve?: (value: string) => string | undefined;
    cwd?: string;
  },
): { pattern: string; candidate: string; glob: boolean } | undefined {
  const carriedValue = /^-[A-Za-z]\w*:(.+)$/u.exec(token)?.[1];
  const rev =
    program === 'git' && token.includes(':') && !/^[A-Za-z]:/u.test(token)
      ? revPathOf(token)
      : undefined;
  const candidate = tokenPathCandidate(rev ?? carriedValue ?? token);
  if (!candidate || candidate.includes('=')) return undefined;
  const glob = isGlobToken(candidate);
  const pattern = glob
    ? globSecretPattern(candidate, patterns, {
        home: options.home,
        platform: options.platform,
        ...(options.shell ? { shell: options.shell } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
      })
    : matchesSecretPattern(candidate, patterns, options);
  return pattern ? { pattern, candidate, glob } : undefined;
}

/**
 * Does this shell statement read one of the secret paths?
 *
 * The single-statement question, kept as its own entry point because its tests pin
 * the matcher statement by statement (`test/unit/SecretPaths.test.ts`), and because
 * `shellStatementReadsSecret` is the question `secretPaths.ts` has always answered.
 */
export function shellStatementReadsSecret(
  tokens: readonly string[],
  patterns: readonly string[],
  options: {
    home?: string;
    platform?: NodeJS.Platform;
    allow?: readonly string[];
    shell?: ShellKind;
    /** The folder the command runs in, so a relative token can be recognised as the
     *  absolute path the owner put on the allow list. */
    cwd?: string;
  } = {},
): string | undefined {
  const home = options.home ?? os.homedir();
  const platform = options.platform ?? process.platform;
  return firstSecretTokenIn(tokens, patterns, {
    home,
    platform,
    allow: options.allow ?? [],
    ...(options.shell ? { shell: options.shell } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.cwd
      ? { resolve: (value: string) => resolvePathForMatch(value, home, platform, options.cwd) }
      : {}),
  })?.pattern;
}

/**
 * Which statements of one command read a path the secret gate knows: the pattern
 * that matched, plus the one file when the command reads exactly one secret file and
 * this matcher can say where it is.
 *
 * It keeps the COUNT as well as the pattern, because an approval key has to name one
 * file: a command that reads two secret files has no single file to name, so its card
 * stays unkeyable rather than being answered by a rule for whichever file the matcher
 * happened to find first. A file is named only when its token can be located —
 * absolute, or relative to the folder the command runs in — never guessed, because a
 * key naming the wrong file is an approval the owner gave to a different file.
 *
 * Asked twice with the same code, and the two answers are not the same: `honorAllowList`
 * true is the CARD question (a path the owner put in `permissions.secret_paths_allow`
 * asks for nothing), false is the TAINT question (that same path still marks the chat,
 * because the escape hatch is for the prompt, not for the exfil rule).
 */
export function secretReadInStatements(
  statements: readonly (readonly string[])[],
  options: {
    config?: ForgeConfig;
    home?: string;
    platform?: NodeJS.Platform;
    /** The folder the command runs in, so a relative token can be located. */
    cwd?: string;
    honorAllowList: boolean;
    shell?: ShellKind;
    /** Statements whose metadata operand flows to a content-reading pipe. */
    readsMetadataTargets?: ReadonlySet<number>;
  },
): { pattern: string; file?: string; count: number } | undefined {
  const home = options.home ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const patterns = secretPatternsFor(options.config);
  const allow = options.honorAllowList ? secretPathAllowListFor(options.config, home) : [];
  const scan = {
    home,
    platform,
    allow,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.cwd
      ? { resolve: (value: string) => resolvePathForMatch(value, home, platform, options.cwd) }
      : {}),
  };
  let total = 0;
  let first: { pattern: string; candidate: string; glob: boolean } | undefined;
  for (const [index, statement] of statements.entries()) {
    const read = firstSecretTokenIn(statement, patterns, {
      ...scan,
      ...(options.shell ? { shell: options.shell } : {}),
      readsMetadataTarget: options.readsMetadataTargets?.has(index) === true,
    });
    if (!read) continue;
    total += read.total;
    if (!first) first = { pattern: read.pattern, candidate: read.candidate, glob: read.glob };
  }
  if (!first) return undefined;
  // A glob names several or unknown files, so its card has no single file to key on.
  const file =
    total === 1 && !first.glob
      ? resolvePathForMatch(first.candidate, home, platform, options.cwd)
      : undefined;
  return { pattern: first.pattern, ...(file ? { file } : {}), count: total };
}
