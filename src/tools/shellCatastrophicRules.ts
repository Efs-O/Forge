/**
 * The two shell deletes that are refused outright, with no card in any mode.
 *
 * The 2026-12-11 incident: `cd .forge/tmp/missing; rm -rf .git`, with no `set -e`.
 * The `cd` failed, so the `rm` ran where the shell already was — the live
 * repository — and took its `.git` directory with it, after the owner had already
 * clicked the card for a command whose working folder they could not see. A
 * recursive delete aimed at `.`, `..`, a filesystem root, the home folder or a
 * bare wildcard does the same damage one level wider. Neither shape is worth a
 * card, because the agent has a better tool for a named path (`delete_file`, which
 * uses the recycle bin) and a probe has a named subfolder it can make for itself.
 *
 * `getBuiltinDenyList()` in `DenyList.ts` runs these two rules before every
 * dangerous delete rule: the classifier takes the first match, and both shapes are
 * also recursive deletes, so behind `recursive force delete` they would only ever
 * produce the card that was clicked before the damage.
 */
import { baseProgram, commandIndexes, isGitRmCachedOnly } from './shellCommandTokens';

/** Programs that take a path away: delete and move. `move` is `cmd`'s, `mi` and
 *  `move-item` PowerShell's, `mv` the shell's; all of them can move a `.git`
 *  directory out from under a repository. */
const DELETE_OR_MOVE_PROGRAMS = [
  'rm',
  'remove-item',
  'ri',
  'rd',
  'rmdir',
  'del',
  'mv',
  'move-item',
  'mi',
  'move',
];

/** The programs a recursive-delete rule can match — the same six `rdeleteTargetsFor` reads. */
const RECURSIVE_DELETE_PROGRAMS = ['rm', 'remove-item', 'ri', 'rd', 'rmdir', 'del'];

/** The three `cmd` builtins, whose switches are spelled `/s` rather than `-s`. */
const CMD_BUILTINS = new Set(['rd', 'rmdir', 'del']);

/** `cmd`'s switches for those builtins: `/s` recurses, `/q` is quiet. Both shells'
 *  spellings are listed, because a switch this reader does not know becomes a
 *  target, and `/q` looks exactly like a one-letter drive root. */
const CMD_SWITCHES = new Set(['/s', '/q', '-s', '-r', '-q']);

/** The switches that make those builtins walk into subdirectories. */
const CMD_RECURSIVE = new Set(['/s', '-s', '-r']);

/** One layer of surrounding quotes off, as the shell hands the word to the program. */
function unquote(token: string): string {
  const first = token[0];
  if (token.length < 2) return token;
  if ((first === '"' || first === "'" || first === '`') && token.endsWith(first))
    return token.slice(1, -1);
  return token;
}

/**
 * Is this token a switch rather than a path? A leading `-` is always a switch, but
 * a leading `/` only is one for the three `cmd` builtins: to `rm` and
 * `Remove-Item`, `/c/repo/.git` and `/c` are paths.
 */
function isSwitchToken(token: string, cmdBuiltin: boolean): boolean {
  if (token.startsWith('-')) return true;
  return cmdBuiltin && /^\/[a-z]$/iu.test(token);
}

/**
 * Does any whole path segment of this token name a repository's `.git` folder?
 * `.gitignore`, `.gitattributes`, `.githooks`, `.github` and `my.git.bak` are not
 * it: the fold is segment by segment, so only a bare `.git` answers. Windows paths
 * are folded case-insensitively, and both separators split.
 */
function namesGitDirectory(token: string): boolean {
  return unquote(token).toLowerCase().split(/[\\/]/u).includes('.git');
}

/**
 * Does this command delete or move a `.git` directory? Read from the program out,
 * so `cat .git/HEAD`, `ls .git` and `rg pattern .git` stay reads, and `git status`
 * and `git diff` are not delete commands at all. `git rm --cached <path>` is
 * excluded with the same predicate the recursive-delete rules use: it unstages a
 * path and leaves the file on disk.
 */
export function movesOrDeletesGitMetadata(tokens: readonly string[]): boolean {
  if (isGitRmCachedOnly(tokens)) return false;
  return commandIndexes(tokens, DELETE_OR_MOVE_PROGRAMS).some((index) => {
    const cmdBuiltin = CMD_BUILTINS.has(baseProgram(tokens[index] ?? ''));
    return tokens
      .slice(index + 1)
      .some((token) => !isSwitchToken(token, cmdBuiltin) && namesGitDirectory(token));
  });
}

/** The current folder and the one above it, in every spelling the shell takes. */
const CURRENT_OR_PARENT = new Set(['.', './', '.\\', '..', '../', '..\\']);

/**
 * A chain of parents: `../..`, `../../`, `..\..\`, and any deeper run of them.
 * Strictly wider than `..`, which is already refused, so it belongs with it
 * (BL-084): deleting the grandparent recursively takes the workspace's parent
 * and every sibling folder under it.
 */
function isParentChain(target: string): boolean {
  return /^\.\.(?:[/\\]\.\.)*[/\\]?$/u.test(target);
}

/** A bare wildcard: everything in the folder the command runs in. `.*` is the
 *  same shape once bash unescapes `.\*` — every dotfile in that folder. */
const BARE_WILDCARDS = new Set(['*', './*', '.\\*', '/*', '\\*', '.*']);

/** The home folder, as bash, PowerShell and `cmd` each write it. */
const HOME_TARGETS = new Set([
  '~',
  '~/',
  '~\\',
  '$home',
  '${home}',
  '%userprofile%',
  '$env:userprofile',
  '$env:home',
]);

/**
 * A filesystem root or a drive root: `/`, `\`, `C:`, `C:\`, `C:/`, and the Git Bash
 * (`/c`) and Cygwin (`/cygdrive/c`) spellings of one. A root with anything under it
 * (`/c/x`, `C:/build`) is a named folder, not a root.
 */
function isFilesystemRoot(target: string): boolean {
  return (
    target === '/' ||
    target === '\\' ||
    /^[a-z]:[\\/]?$/u.test(target) ||
    /^\/[a-z]\/?$/u.test(target) ||
    /^\/cygdrive\/[a-z]\/?$/u.test(target)
  );
}

/**
 * Is this target a folder so wide that recursing into it is the whole machine?
 *
 * A trailing wildcard is stripped and what is left re-tested: "everything in this
 * folder" is the folder the command names without the wildcard, so `../*` is the
 * parent folder's whole contents — the workspace plus every sibling of it — and
 * belongs with `..`, refused outright. `build/*` names a folder the command typed,
 * so stripping leaves `build`, which is not wide, and the ordinary
 * recursive-delete card stays (BL-082).
 */
function isCatastrophicTarget(raw: string): boolean {
  const target = unquote(raw).toLowerCase();
  if (
    CURRENT_OR_PARENT.has(target) ||
    isParentChain(target) ||
    BARE_WILDCARDS.has(target) ||
    HOME_TARGETS.has(target) ||
    isFilesystemRoot(target)
  ) {
    return true;
  }
  // Each pass removes one trailing wildcard segment and re-tests the rest, so
  // `../*/*` and `$env:USERPROFILE\*` are caught as well as `../*`, and a parent
  // chain (`../../*`) is caught with the chain it is aimed at (BL-084). A folder
  // the command named (`../build/*`) still only earns the ordinary card.
  let remainder = target;
  for (;;) {
    const stripped = remainder.replace(/[\\/]\*+$/u, '');
    if (stripped === remainder) return false;
    remainder = stripped;
    // An empty remainder is the root the separator was cut from (`/*/*` walking
    // back to `/*` and then to nothing), so it is as wide as `/` itself.
    if (
      remainder === '' ||
      CURRENT_OR_PARENT.has(remainder) ||
      isParentChain(remainder) ||
      BARE_WILDCARDS.has(remainder) ||
      HOME_TARGETS.has(remainder)
    ) {
      return true;
    }
    if (isFilesystemRoot(remainder)) return true;
  }
}

/**
 * Is this token PowerShell's `-Recurse`? PowerShell resolves any unambiguous prefix
 * of a parameter name, and `-Recurse` is the only Remove-Item parameter whose name
 * starts with `r` (verified against `(Get-Command Remove-Item).Parameters.Keys`), so
 * `-r`, `-re`, `-rec` and `-recurse` all mean it. An exact-token test — which is
 * what `Array.includes` on `['-recurse', '-r']` is — misses every abbreviation the
 * shell itself would accept.
 */
export function isPowerShellRecurseSwitch(token: string): boolean {
  const folded = token.toLowerCase();
  const separator = folded.indexOf(':');
  const name = separator === -1 ? folded : folded.slice(0, separator);
  if (name.length < 2 || !'-recurse'.startsWith(name)) return false;
  if (separator === -1) return true;
  // PowerShell turns a switch off with `-Recurse:$false`. A value that cannot bind
  // (`:false`, `:0`) is a command that fails, not a recursion, so reading it as
  // "not recursing" opens no bypass.
  const value = folded.slice(separator + 1).replace(/^\$/u, '');
  return !(value === 'false' || value === '0' || value === 'no' || value === 'off');
}

/**
 * Does this delete recurse? Read per program, because the same letter means the
 * same thing in three spellings: `rm -r`/`rm --recursive`, `Remove-Item -Recurse`
 * and its `-r`, `rd /s`.
 */
function recurses(program: string, args: readonly string[]): boolean {
  const folded = args.map((token) => token.toLowerCase());
  if (program === 'rm')
    return folded.some((token) => token === '--recursive' || /^-[^-]*r/u.test(token));
  if (program === 'remove-item' || program === 'ri')
    return folded.some((token) => isPowerShellRecurseSwitch(token));
  return folded.some((token) => CMD_RECURSIVE.has(token));
}

/**
 * The paths this delete command is handed: every token that is not a switch, and
 * everything after `--`, where the shell stops reading switches. Mirrors how
 * `rdeleteTargetsFor` reads the same command, so the refused set and the
 * key-able set cannot disagree about what a target was.
 */
function deleteTargets(program: string, args: readonly string[]): string[] {
  const cmdBuiltin = CMD_BUILTINS.has(program);
  const removeItem = program === 'remove-item' || program === 'ri';
  const targets: string[] = [];
  let pathsOnly = false;
  for (const token of args) {
    if (pathsOnly) {
      targets.push(token);
    } else if (token === '--') {
      pathsOnly = true;
    } else if (cmdBuiltin && CMD_SWITCHES.has(token.toLowerCase())) {
      continue;
    } else if (removeItem && token.startsWith('-')) {
      continue;
    } else if (program === 'rm' && /^--?[a-z]/u.test(token)) {
      continue;
    } else {
      targets.push(token);
    }
  }
  return targets;
}

/**
 * Does this command recursively delete the folder it runs in, a filesystem or
 * drive root, the home folder, or everything in the folder it runs in?
 * `rm -rf build`, `rm -rf dist`, `rm -rf ./tmp-fmt` and `rm -rf .forge/tmp/probe`
 * name a subdirectory and keep the ordinary recursive-delete gate.
 */
export function isCatastrophicRecursiveDelete(tokens: readonly string[]): boolean {
  if (isGitRmCachedOnly(tokens)) return false;
  return commandIndexes(tokens, RECURSIVE_DELETE_PROGRAMS).some((index) => {
    const program = baseProgram(tokens[index] ?? '');
    const args = tokens.slice(index + 1);
    return recurses(program, args) && deleteTargets(program, args).some(isCatastrophicTarget);
  });
}
