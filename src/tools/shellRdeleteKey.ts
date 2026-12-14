/**
 * The recursive-delete approval key.
 *
 * Split out of `DenyList.ts` for that file's line cap: the deny list decides whether
 * a delete is a stop, and this decides which folder an owner may allow once for it.
 * Both read the same token predicates from `shellCommandTokens.ts`, so what gets
 * gated and what a key may cover cannot disagree about where the command starts.
 */
import * as os from 'os';
import { baseProgram, commandIndexes, isGitRmCachedOnly } from './shellCommandTokens';
import { resolvePathForMatch, tokenPathCandidate } from './secretPaths';

/** The programs the four `keyKind: 'rdelete'` rules match. */
const RDELETE_PROGRAMS = ['rm', 'rd', 'rmdir', 'del', 'remove-item', 'ri'];

/** Switches this matcher recognizes; abbreviations remain unknown so a future parameter cannot silently broaden an approval. */
const REMOVE_ITEM_SWITCHES: ReadonlyMap<string, 'flag' | 'value'> = new Map([
  ['-recurse', 'flag'],
  ['-force', 'flag'],
  ['-path', 'value'],
  ['-literalpath', 'value'],
]);

/** `cmd`'s switches for `rd`, `rmdir` and `del`: `/s` recurses, `/q` is quiet. */
const CMD_SWITCHES = new Set(['/s', '-s', '-r', '/q', '-q']);

/** Accepts only statically resolvable paths: no runtime expansion or glob, and `~` is expanded only at the start. */
function targetIsLiteral(token: string): boolean {
  if (token.length === 0) return false;
  for (const char of ['$', '%', '`', '(', '*', '?', '[']) {
    if (token.includes(char)) return false;
  }
  const firstTilde = token.indexOf('~');
  return firstTilde < 0 || firstTilde === 0;
}

function resolveRdeleteTarget(
  raw: string,
  check: { home?: string; platform?: NodeJS.Platform; cwd?: string },
): string | undefined {
  const candidate = tokenPathCandidate(raw);
  if (!targetIsLiteral(candidate)) return undefined;
  return resolvePathForMatch(
    candidate,
    check.home ?? os.homedir(),
    check.platform ?? process.platform,
    check.cwd,
  );
}

function consumeRemoveItemSwitch(
  folded: string,
  rest: readonly string[],
  position: number,
  check: { home?: string; platform?: NodeJS.Platform; cwd?: string },
  targets: string[],
): number | undefined {
  const shape = REMOVE_ITEM_SWITCHES.get(folded);
  if (shape === undefined) return undefined;
  if (shape === 'flag') return position;
  const next = rest[position + 1];
  if (next === undefined) return undefined;
  const resolved = resolveRdeleteTarget(next, check);
  if (!resolved) return undefined;
  targets.push(resolved);
  return position + 1;
}

function consumeRdeleteDashToken(
  token: string,
  folded: string,
  rest: readonly string[],
  position: number,
  check: { home?: string; platform?: NodeJS.Platform; cwd?: string },
  targets: string[],
  flags: { isRemoveItem: boolean; isCmdBuiltin: boolean },
): { nextPosition: number; pathsOnly?: boolean } | undefined {
  if (flags.isRemoveItem) {
    const nextPos = consumeRemoveItemSwitch(folded, rest, position, check, targets);
    return nextPos === undefined ? undefined : { nextPosition: nextPos };
  }
  if (token === '--') return { nextPosition: position, pathsOnly: true };
  if (flags.isCmdBuiltin) {
    return CMD_SWITCHES.has(folded) ? { nextPosition: position } : undefined;
  }
  // `rm`'s switches are letters, so `-$path` or `--$(flag)` is not one this
  // matcher can read, and treating it as a path would put a stray word in the
  // target list and widen the folder the key names.
  return /^--?[a-z]+$/iu.test(token) ? { nextPosition: position } : undefined;
}

/** Resolves recursive-delete targets only when every token is statically readable in the command's execution environment; otherwise returns `undefined` so approval is required. */
export function rdeleteTargetsFor(
  statement: readonly string[],
  check: { home?: string; platform?: NodeJS.Platform; cwd?: string },
): string[] | undefined {
  // The same predicate the four `keyKind: 'rdelete'` rules use, so a command that
  // deletes nothing on disk can neither be gated as a delete nor be covered by a
  // `rdelete:` approval key.
  if (isGitRmCachedOnly(statement)) return undefined;
  const index = commandIndexes(statement, RDELETE_PROGRAMS)[0];
  if (index === undefined) return undefined;
  const program = baseProgram(statement[index] ?? '');
  const isRemoveItem = program === 'remove-item' || program === 'ri';
  const isCmdBuiltin = program === 'rd' || program === 'rmdir' || program === 'del';
  const rest = statement.slice(index + 1);
  const targets: string[] = [];
  /** `rm --`: after the separator every token is a path, not a switch. */
  let pathsOnly = false;

  for (let position = 0; position < rest.length; position += 1) {
    const raw = rest[position] ?? '';
    const token = tokenPathCandidate(raw);
    if (token.length === 0) return undefined;
    const folded = token.toLowerCase();
    if (!pathsOnly && token.startsWith('-')) {
      const consumed = consumeRdeleteDashToken(token, folded, rest, position, check, targets, {
        isRemoveItem,
        isCmdBuiltin,
      });
      if (!consumed) return undefined;
      position = consumed.nextPosition;
      if (consumed.pathsOnly) pathsOnly = true;
      continue;
    }
    if (!pathsOnly && isCmdBuiltin && token.startsWith('/')) {
      if (!CMD_SWITCHES.has(folded)) return undefined;
      continue;
    }
    const resolved = resolveRdeleteTarget(raw, check);
    if (!resolved) return undefined;
    targets.push(resolved);
  }
  return targets.length > 0 ? targets : undefined;
}
