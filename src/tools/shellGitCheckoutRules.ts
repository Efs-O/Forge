/**
 * The `git checkout` / `restore` / `switch` predicates the deny list reads: which
 * shapes discard uncommitted work and must raise the owner's card. Split out of
 * `DenyList.ts` when the case-sensitive restore parser landed (that file sits at
 * its 500-line max-lines cap).
 */

import { commandIndexes, lower } from './shellCommandTokens';

/**
 * Does this short-option cluster carry git's force switch? Walked letter by letter,
 * because `-b` (checkout) and `-c` (switch) take the rest of the cluster as the
 * branch name: `git checkout -bfix` creates a branch called `fix`, it does not
 * force anything, so the walk stops at those letters.
 */
function clusterCarriesForce(token: string, branchLetters: string): boolean {
  if (!/^-[^-]/u.test(token)) return false;
  for (const letter of token.slice(1)) {
    if (branchLetters.includes(letter)) return false;
    if (letter === 'f') return true;
  }
  return false;
}

/**
 * Is `git restore` discarding working-tree changes? Restore's default mode is the
 * working tree, so a bare `git restore f` overwrites uncommitted edits and needs a
 * card. It is index-only — and therefore safe — only when told to restore just the
 * index: `--staged` (or an abbreviation such as `--st`) without `--worktree`. Every
 * other shape touches the working tree: `-W`, `-SW`, `--staged --worktree`, or a
 * source-only `-s HEAD`.
 *
 * Short options are read case-sensitively: `-S` is staged, but lowercase `-s` is
 * `--source <tree>`, which does not make the command index-only. Inside a cluster,
 * `s` takes the rest of the token as its value, or the next token when it is last.
 * Long options may be abbreviated, so any `--st…` prefix counts as staged and any
 * `--w…` prefix as worktree. `--no-worktree` and other `--no-*` flags are ignored:
 * at worst they add one extra card, and a missed card is the only real error.
 */
function restoreIsDestructive(args: readonly string[]): boolean {
  let staged = false;
  let worktree = false;
  let skipNext = false;
  for (const token of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (token === '--') break; // everything after the separator is a pathspec
    if (token.startsWith('--')) {
      if (token.startsWith('--st')) staged = true;
      else if (token.startsWith('--w')) worktree = true;
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      for (let i = 1; i < token.length; i++) {
        const letter = token[i];
        if (letter === 'S') staged = true;
        else if (letter === 'W') worktree = true;
        else if (letter === 's') {
          // `s` takes the rest of this token as its value; when it is the last
          // letter the next token is its value, so neither is a flag or pathspec.
          if (i === token.length - 1) skipNext = true;
          break;
        }
      }
    }
  }
  return !(staged && !worktree);
}

/**
 * `git checkout -f` and its modern spelling `git switch -f` / `--discard-changes`
 * replace every uncommitted change in the tree, and uncommitted content is in no
 * stash and no reflog. Naming no pathspec is the wider case, so the pathspec test
 * below is not enough on its own: a force switch discards the whole tree.
 */
export function isDestructiveGitCheckout(tokens: readonly string[]): boolean {
  const index = commandIndexes(tokens, ['git'])[0];
  if (index === undefined) return false;
  const [subcommand, ...rest] = lower(tokens.slice(index + 1));
  if (subcommand === 'restore') return restoreIsDestructive(tokens.slice(index + 2));
  if (subcommand !== 'checkout' && subcommand !== 'switch') return false;
  // Tokens are already folded to lower case, so only the lower-case letters can appear.
  const branchLetters = subcommand === 'switch' ? 'c' : 'b';
  if (
    rest.some(
      (token) =>
        token === '--force' ||
        token === '--discard-changes' ||
        clusterCarriesForce(token, branchLetters),
    )
  )
    return true;
  if (subcommand === 'switch') return false;
  const separator = rest.indexOf('--');
  if (separator >= 0) return rest.length > separator + 1;
  return rest.some((token) => token === '.' || token.endsWith('/'));
}
