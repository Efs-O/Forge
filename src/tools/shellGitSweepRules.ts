/** Whole-tree `git add` / `git commit` sweep detection, split out of `DenyList.ts`
 *  so the rule catalog there reads as rules and not as token classifiers. Both
 *  predicates are consumed by the one sweep rule in `DenyList.ts`. */

import { commandIndexes } from './shellCommandTokens';

/** `git add` with a whole-tree pathspec or sweep flag: `-A`/`--all`, `-u`/`--update`,
 *  `.`/`./`, `*`, or the repo-root magic pathspec `:/`. Whole-token, so a folder
 *  named `all` is not one, and a cluster like `-Av` is. A dry run (`-n`) stages
 *  nothing, so the sweep this rule guards against cannot happen and that call is
 *  left to run. */
export function isBulkGitAdd(tokens: readonly string[]): boolean {
  return commandIndexes(tokens, ['git']).some((index) => {
    const rest = tokens.slice(index + 1);
    if (rest[0]?.toLowerCase() !== 'add') return false;
    const args = rest.slice(1);
    if (args.some((token) => token === '-n' || token === '--dry-run')) return false;
    return args.some((token) => {
      const folded = token.toLowerCase();
      return (
        token === '.' ||
        token === './' ||
        token === '*' ||
        token === ':/' ||
        folded === '--all' ||
        folded === '--update' ||
        /^-[a-z]*[au][a-z]*$/u.test(folded)
      );
    });
  });
}

/** The long `git commit` options that swallow the token after them, so their value is
 *  text and not a flag. */
const COMMIT_VALUE_FLAGS = new Set(['-m', '--message', '-f', '--file', '-c', '--config']);

/** `git commit -a`, `--all`, or a short cluster carrying `a`: the same sweep as
 *  `git add -A`, done inside the commit, so every tracked modification another
 *  agent left behind rides along. `--amend` is not it, so long flags are matched
 *  by name and short clusters letter by letter; `-m` and `-F` swallow the value
 *  that follows, so a commit message cannot trip the rule by quoting a flag. */
export function isCommitAllTheTree(tokens: readonly string[]): boolean {
  return commandIndexes(tokens, ['git']).some((index) => {
    const rest = tokens.slice(index + 1);
    if (rest[0]?.toLowerCase() !== 'commit') return false;
    const args = rest.slice(1);
    for (let position = 0; position < args.length; position++) {
      const token = args[position] ?? '';
      const folded = token.toLowerCase();
      if (COMMIT_VALUE_FLAGS.has(folded)) {
        // Its value is the next token: text, not a flag.
        position += 1;
        continue;
      }
      if (folded === '--all') return true;
      if (!token.startsWith('-') || token.startsWith('--')) continue;
      // Read letter by letter and stop at a letter that carries its value INSIDE
      // the cluster: `git commit -m"add x"` arrives as the single token
      // `-madd x`, and the message is not a flag. The same shape as
      // `isDestructiveGitClean` stopping at `-e`.
      for (const letter of token.slice(1).toLowerCase()) {
        if (letter === 'm' || letter === 'f' || letter === 'c') break;
        if (letter === 'a') return true;
      }
    }
    return false;
  });
}
