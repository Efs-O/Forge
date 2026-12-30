/**
 * Recursive searches read every file under a folder, so a secret file in that folder
 * is read by the command even though the command never names it. They get no card,
 * because the owner's agent asks for this kind of search all day. They do taint the
 * chat — but only when the tree really holds a secret file THIS tool would read:
 * `rg` without `--hidden`/`-uu` skips dotfiles, while grep, findstr and
 * `Get-ChildItem -Recurse` reach them. Without a folder to list, nothing taints.
 *
 * The walk is bounded and skips folders no owner keeps secrets in (`.git`,
 * `node_modules`, build output). A tree the walk cannot finish within its entry or
 * time budget cannot be checked, so it taints (fail closed) rather than pass for clean.
 */
import * as fs from 'fs';
import * as path from 'path';
import { secretPatternMatcher } from './secretPaths';
import { isPowerShellRecurseSwitch } from './shellCatastrophicRules';
import { baseProgram, type ShellKind } from './shellCommandTokens';

/** Folders the walk never descends into, unless the search root itself is one of them. */
const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'build',
  'target',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  'coverage',
]);
/** Entries read before the walk gives up and taints. */
const WALK_LIMIT_ENTRIES = 5000;
/** Wall-clock milliseconds before the walk gives up and taints. The walk is synchronous
 *  on the extension host, so this bounds the stall. */
const WALK_LIMIT_MILLIS = 50;
/** How long a finished walk is reused. Repeated greps in one turn cost nothing; the
 *  cache is invalidated by this TTL only. */
const CACHE_TTL_MILLIS = 30_000;
const CACHE_MAX_ENTRIES = 32;
/** The taint pattern for a tree the walk could not finish. */
export const TOO_LARGE = 'recursive search of a tree too large to check';

interface WalkLimits {
  entries: number;
  millis: number;
}

const GREP_PROGRAMS: ReadonlySet<string> = new Set(['grep', 'egrep', 'fgrep']);
const GCI_PROGRAMS: ReadonlySet<string> = new Set(['gci', 'get-childitem']);
const PATH_FLAGS: ReadonlySet<string> = new Set(['-path', '-literalpath']);

interface SearchSpec {
  /** rg skips dotfiles unless told otherwise; the other tools do not. */
  skipHidden: boolean;
  /** Path operands as typed; none means the folder the command runs in. */
  paths: readonly string[];
}

/** Grep's `-r`, `-R`, `--recursive`, or a cluster such as `-rn`. */
function isGrepRecursive(token: string): boolean {
  if (/^--(?:dereference-)?recursive$/u.test(token)) return true;
  return /^-[A-Za-z]+$/u.test(token) && /[rR]/u.test(token);
}

/** The flags that make rg search dotfiles: `--hidden`, `-.` (in any short cluster), or two
 *  `u`s across the short flags (`-uu`, `-u -u`, `-iuu`). A single `-u` is `--no-ignore`,
 *  which leaves dotfiles skipped. */
function rgIncludesHidden(args: readonly string[]): boolean {
  if (args.includes('--hidden')) return true;
  let unrestricted = 0;
  for (const token of args) {
    if (!/^-[A-Za-z.]+$/u.test(token)) continue;
    if (token.includes('.')) return true;
    unrestricted += token.split('').filter((letter) => letter === 'u').length;
  }
  return unrestricted >= 2;
}

/** The non-option tokens of a command's arguments, minus the first when it is the
 *  search pattern. Only findstr reads `/x` as a switch; for every other tool a
 *  `/`-rooted token is a path (`grep -r KEY /home/u/.ssh`). */
function positionals(
  args: readonly string[],
  dropPattern: boolean,
  slashSwitches = false,
): string[] {
  const values = args.filter(
    (token) => !token.startsWith('-') && !(slashSwitches && token.startsWith('/')),
  );
  return dropPattern ? values.slice(1) : values;
}

/** The values bound to `-Path` / `-LiteralPath`, spelled as two tokens or `-Path:x`. */
function namedPaths(args: readonly string[]): string[] {
  const named: string[] = [];
  args.forEach((token, index) => {
    if (PATH_FLAGS.has(token.toLowerCase()) && args[index + 1] !== undefined) {
      named.push(args[index + 1] ?? '');
    }
    const bound = /^-(path|literalpath):(.+)$/iu.exec(token)?.[2];
    if (bound !== undefined) named.push(bound);
  });
  return named;
}

/** Whether one statement searches recursively, and over which paths. A
 *  `Get-ChildItem -Recurse` counts only when a pipe feeds it into Select-String. */
function searchSpecOf(
  tokens: readonly string[],
  pipedToSelectString: boolean,
): SearchSpec | undefined {
  const program = baseProgram(tokens[0] ?? '');
  const args = tokens.slice(1);
  if (GREP_PROGRAMS.has(program) && args.some(isGrepRecursive)) {
    return { skipHidden: false, paths: positionals(args, true) };
  }
  if (program === 'rg') {
    return { skipHidden: !rgIncludesHidden(args), paths: positionals(args, true) };
  }
  if (program === 'findstr' && args.some((token) => token.toLowerCase() === '/s')) {
    return { skipHidden: false, paths: positionals(args, true, true) };
  }
  if (program === 'select-string' && args.some((token) => token.toLowerCase() === '-recurse')) {
    const named = namedPaths(args);
    return { skipHidden: false, paths: named.length > 0 ? named : positionals(args, true) };
  }
  if (GCI_PROGRAMS.has(program) && pipedToSelectString && args.some(isPowerShellRecurseSwitch)) {
    const named = namedPaths(args);
    return { skipHidden: false, paths: named.length > 0 ? named : positionals(args, false) };
  }
  return undefined;
}

/** The folders a search walks: each folder operand that exists, a glob (its names are
 *  the shell's to expand, so the folder it runs in is the superset), or the folder the
 *  command runs in when no path is given. A missing operand searches nothing. */
function searchRoots(paths: readonly string[], cwd: string): string[] {
  if (paths.length === 0) return [cwd];
  const roots = new Set<string>();
  for (const operand of paths) {
    if (/[*?[]/u.test(operand)) {
      roots.add(cwd);
      continue;
    }
    const abs = path.resolve(cwd, operand);
    if (isDirectory(abs)) roots.add(abs);
  }
  return [...roots];
}

function isDirectory(abs: string): boolean {
  try {
    return fs.statSync(abs).isDirectory();
  } catch {
    return false;
  }
}

/** The first secret file under `root` that a tool with this `skipHidden` would read,
 *  or TOO_LARGE when the walk runs out of budget before it finishes. Symlinks are not
 *  followed, and a folder that cannot be listed holds nothing this walk can see. */
function secretUnder(
  root: string,
  skipHidden: boolean,
  matchSecret: (candidate: string) => string | undefined,
  options: { limits: WalkLimits },
): string | undefined {
  const started = performance.now();
  const stack = [root];
  let seen = 0;
  for (let dir = stack.pop(); dir !== undefined; dir = stack.pop()) {
    if (performance.now() - started > options.limits.millis) return TOO_LARGE;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (skipHidden && entry.name.startsWith('.')) continue;
      if (entry.isDirectory() && SKIPPED_DIRS.has(entry.name)) continue;
      seen += 1;
      if (seen > options.limits.entries) return TOO_LARGE;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(abs);
      else if (entry.isFile()) {
        const hit = matchSecret(abs);
        if (hit) return hit;
      }
    }
  }
  return undefined;
}

/**
 * The secret pattern a recursive search in this command would read, or undefined
 * when it reads none (or there is no folder to list). The caller taints the chat with
 * it; the command gets no card.
 */
/** Finished walks by key, oldest first (Map keeps insertion order). */
const walkCache = new Map<string, { at: number; result: string | undefined }>();

/** Reuse a walk finished within the TTL; otherwise walk again and remember the result. */
function cachedWalk(key: string, walk: () => string | undefined): string | undefined {
  const now = performance.now();
  const known = walkCache.get(key);
  if (known && now - known.at < CACHE_TTL_MILLIS) return known.result;
  walkCache.delete(key);
  const result = walk();
  walkCache.set(key, { at: performance.now(), result });
  for (const oldest of walkCache.keys()) {
    if (walkCache.size <= CACHE_MAX_ENTRIES) break;
    walkCache.delete(oldest);
  }
  return result;
}

/** The folder's real path, so `.` and its absolute spelling share one cache entry. */
function realRoot(root: string): string {
  try {
    return fs.realpathSync(root);
  } catch {
    return root;
  }
}

export function recursiveSearchTaint(
  statements: readonly (readonly string[])[],
  separators: readonly string[],
  options: {
    patterns: readonly string[];
    home: string;
    platform: NodeJS.Platform;
    cwd?: string;
    shell?: ShellKind;
    /** Budget override; the defaults are the shipped limits (tests inject small ones). */
    limits?: WalkLimits;
  },
): string | undefined {
  const { cwd } = options;
  if (!cwd) return undefined;
  const limits = options.limits ?? { entries: WALK_LIMIT_ENTRIES, millis: WALK_LIMIT_MILLIS };
  const matchSecret = secretPatternMatcher(options.patterns, {
    home: options.home,
    platform: options.platform,
  });
  for (const [index, tokens] of statements.entries()) {
    const piped =
      separators[index] === 'pipe' &&
      baseProgram(statements[index + 1]?.[0] ?? '') === 'select-string';
    const spec = searchSpecOf(tokens, piped);
    if (!spec) continue;
    for (const root of searchRoots(spec.paths, cwd)) {
      // The key holds everything the walk's answer depends on, not only the folder.
      const key = [
        realRoot(root),
        options.shell ?? '',
        spec.skipHidden,
        limits.entries,
        limits.millis,
        options.home,
        options.platform,
        options.patterns.join('\n'),
      ].join('\0');
      const hit = cachedWalk(key, () =>
        secretUnder(root, spec.skipHidden, matchSecret, { limits }),
      );
      if (hit) return hit;
    }
  }
  return undefined;
}
