/**
 * The plain-push approval keys.
 *
 * Split out of `DenyList.ts` the way `shellRdeleteKey.ts` is: the deny list decides
 * whether a push is a stop, and this decides which remote refs an owner may allow
 * once for it. Both read the same predicate (`isPlainGitPush`) from `DenyList.ts`,
 * so what gets gated and what a key may cover cannot disagree about what a push is.
 *
 * One key per target: `gitpush:branch:<remote>/<branch>` for a branch push
 * (`git push origin main`, `HEAD:main`) and `gitpush:tag:<remote>/<tag>` for a tag
 * push (`git push origin v0.17.277`, `refs/tags/x`). A multi-refspec push yields
 * one key per refspec and the card asks for all of them. No key — plain card: no
 * explicit remote, no refspec, `--tags`, `--follow-tags`, `--all`, a bare `HEAD`
 * or `@` destination, compound or nested commands, more than one push statement,
 * aliases.
 */
import { gitPushArgs, isPlainGitPush } from './DenyList';
import { gitCommandTokens } from './shellCommandTokens';
import { GITPUSH_BRANCH_KEY, GITPUSH_TAG_KEY } from '../approval/approvalKeyGrammar';

/** Flags whose pushes do not name their targets one refspec at a time. */
const TARGETLESS_FLAGS = ['--all', '--follow-tags', '--tags'];

const REFS_TAGS_PREFIX = 'refs/tags/';
const REFS_HEADS_PREFIX = 'refs/heads/';

/**
 * The ref a refspec pushes, and whether it reads as a tag. A refspec's destination
 * is what lands on the remote (`HEAD:main` pushes `main`), so the destination is
 * what the key names. A bare name starting `v` + a digit is read as a version tag:
 * that is the shape `v0.17.277` has, and the tag/branch split decides whether the
 * card may offer the standing project rule. The heuristic is enough because
 * `publish.yml` triggers on tags matching `v*.*.*`, so a bare `v<digit>` name is
 * exactly the shape that publishes; every other bare name reads as a branch, which
 * is safe because a stored branch key never matches a `refs/tags/` push or a
 * `v<digit>` name. A destination that is bare `HEAD` or `@` names no fixed ref —
 * it pushes whatever branch HEAD points at — so it gets no key, and the whole push
 * stays a plain card. `HEAD:main` names `main` and stays keyed; the explicit
 * `refs/heads/HEAD` is a real branch named HEAD, not the symbol.
 */
function refTarget(refspec: string): { kind: 'branch' | 'tag'; name: string } | undefined {
  const colon = refspec.indexOf(':');
  const destination = colon < 0 ? refspec : refspec.slice(colon + 1);
  if (destination.length === 0 || /\s/u.test(destination)) return undefined;
  if (destination.startsWith(REFS_TAGS_PREFIX))
    return { kind: 'tag', name: destination.slice(REFS_TAGS_PREFIX.length) };
  if (destination.startsWith(REFS_HEADS_PREFIX))
    return { kind: 'branch', name: destination.slice(REFS_HEADS_PREFIX.length) };
  // Case-sensitive, as git is: `head` and `HEAD~1` are ordinary names, not the symbol.
  if (destination === 'HEAD' || destination === '@') return undefined;
  if (/^v\d/u.test(destination)) return { kind: 'tag', name: destination };
  return { kind: 'branch', name: destination };
}

/**
 * Reads the remote and refspecs of ONE plain push statement and returns one key per
 * target; `undefined` when the command names no keyable target, so the card stays
 * plain. The scanner counts keyed statements itself: more than one push statement,
 * or a compound or nested command, never reaches this with two pushes in it.
 */
export function gitPushKeysFor(statement: readonly string[]): readonly string[] | undefined {
  // The same predicate the `keyKind: 'gitpush'` rule uses, on the same normalized
  // tokens: the rule matches through `gitCommandTokens`, which strips the git global
  // options (`git -C repo push ...`), so `git -C repo push origin main` is keyed
  // exactly as the rule gates it. A compound token list (`git fetch && git push
  // origin main`) fails here too: the first `git` is not a push, and nothing past it
  // is read.
  const normalized = gitCommandTokens(statement);
  if (!isPlainGitPush(normalized)) return undefined;
  const args = gitPushArgs(normalized);
  if (args === undefined) return undefined;
  if (args.some((token) => TARGETLESS_FLAGS.includes(token.toLowerCase()))) return undefined;
  const positionals = args.filter((token) => !token.startsWith('-'));
  // No explicit remote, or no refspec (`git push`, `git push origin`): there is no
  // target to name, so the card cannot offer a key for it.
  if (positionals.length < 2) return undefined;
  const remote = positionals[0] ?? '';
  if (remote.length === 0 || /\s/u.test(remote)) return undefined;
  const keys: string[] = [];
  for (const refspec of positionals.slice(1)) {
    const target = refTarget(refspec);
    if (target === undefined || target.name.length === 0) return undefined;
    const prefix = target.kind === 'tag' ? GITPUSH_TAG_KEY : GITPUSH_BRANCH_KEY;
    const key = `${prefix}${remote}/${target.name}`;
    if (!keys.includes(key)) keys.push(key);
  }
  return keys.length > 0 ? keys : undefined;
}
