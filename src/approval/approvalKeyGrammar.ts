/** Validates approval-key syntax, protected paths, and whether a rule covers a call's requirements. */
import * as path from 'path';
import { expandUserTokens } from '../tools/secretPaths';
import { foldDrivePath, pathApiFor } from '../util/drivePath';

/** One key a call needs. `targets` is set only for `write:` and `rdelete:`: every
 *  target must lie inside the rule's folder for the rule to cover it. */
export interface ApprovalRequirement {
  key: string;
  targets?: readonly string[];
}

/** The environment the key rules need, injected so this file can answer for any
 *  window, any owner and any platform without reading a store or a config. */
export interface ApprovalKeyContext {
  platform: NodeJS.Platform;
  home: string;
  workspaceRoot: string | undefined;
  /** Owner-only roots (`ownerPaths.ts`), normalised absolute. */
  ownerOnly: readonly string[];
  /** `extra_file_roots`, absolute: the only outside folders the owner sanctioned. */
  extraFileRoots: readonly string[];
}

/** The prefixes a rule may use. `cross_chat` is a whole key, not a prefix. */
const APPROVAL_KEY_PREFIXES = [
  'secret-net:',
  'net:',
  'net:prog:',
  'cross_chat',
  'delegate:',
  'write:',
  'secret:',
  'tool:',
  'rdelete:',
  'job-delete:',
  'gitpush:',
] as const;

export const NET_KEY = 'net:';
export const SECRET_NET_KEY = 'secret-net:';
export const NET_PROG_KEY = 'net:prog:';
export const DELEGATE_KEY = 'delegate:';
export const WRITE_KEY = 'write:';
export const SECRET_KEY = 'secret:';
export const TOOL_KEY = 'tool:';
export const RDELETE_KEY = 'rdelete:';
export const JOB_DELETE_KEY = 'job-delete:';
/** A plain push's key, one per remote ref it names: `branch:` or `tag:` then
 *  `<remote>/<ref>`. Built in `shellGitPushKey.ts`; the gate joins several of them
 *  with `,` into one `approvalKey`, and each part is validated on its own. */
export const GITPUSH_KEY = 'gitpush:';
export const GITPUSH_BRANCH_KEY = 'gitpush:branch:';
export const GITPUSH_TAG_KEY = 'gitpush:tag:';

/** `.forge` is Forge's own folder name; `~/.forge/` is the owner's folder, and a
 *  rule that reaches into it would let a chat approve a change to the guards the
 *  owner keeps there (`ownerPaths.ts` refuses the same write outright). */
const FORGE_DIR = '.forge';

// ── paths ─────────────────────────────────────────────────────────────────────

/** The path API of the OS being judged, so a Windows-shaped path is judged the way
 *  Windows judged it (`ownerPaths.ts` and `secretPaths.ts` apply the same rule). */
function apiFor(platform: NodeJS.Platform): path.PlatformPath {
  return pathApiFor(platform);
}

/**
 * Absolute, `~`/`$HOME`/`%USERPROFILE%` expanded, `..` collapsed, forward slashes,
 * no trailing separator except on a drive or OS root.
 *
 * Case is KEPT, because the key is the string the owner reads and the `gate` row
 * records; every comparison folds it where the file system does (`foldCase`).
 * `normalize` rather than `resolve`: `resolve` consults the process's current
 * folder and, on Windows, prepends the current drive to a drive-less path, so a
 * path written for another OS would come back wearing a drive it never had.
 */
export function keyPathOf(value: string, ctx: ApprovalKeyContext): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  const api = apiFor(ctx.platform);
  const expanded = expandUserTokens(value, ctx.home);
  if (!api.isAbsolute(expanded)) return undefined;
  try {
    let out = api.normalize(expanded).replace(/\\/gu, '/');
    // Git Bash and MSYS spell a Windows drive as `/n/x`; the same file must be one
    // folder to this matcher and to the tool that opened it (`util/drivePath.ts`).
    out = foldDrivePath(out, ctx.platform)
      .replace(/\/{2,}/gu, '/')
      .replace(/\/+$/u, '');
    if (out.length === 0) return '/';
    return /^[a-z]:$/iu.test(out) ? `${out}/` : out;
  } catch {
    return undefined;
  }
}

/** Case-folded where the OS is case-insensitive, so a rule typed with a different
 *  case still names the folder the owner meant. */
export function foldCase(value: string, ctx: ApprovalKeyContext): string {
  return ctx.platform === 'win32' ? value.toLowerCase() : value;
}

/**
 * Is `child` equal to, or strictly inside, `folder`? The separator boundary is the
 * whole point: `D:/Down` does NOT cover `D:/Downloads`, and a prefix test without
 * one would let a rule for a short folder answer a delete in a longer folder next
 * to it.
 */
export function pathInsideFolder(child: string, folder: string, ctx: ApprovalKeyContext): boolean {
  const childPath = keyPathOf(child, ctx);
  const folderPath = keyPathOf(folder, ctx);
  if (!childPath || !folderPath) return false;
  const childFolded = foldCase(childPath, ctx);
  const folderFolded = foldCase(folderPath, ctx);
  return (
    childFolded === folderFolded ||
    childFolded.startsWith(folderFolded.endsWith('/') ? folderFolded : `${folderFolded}/`)
  );
}

/**
 * Is `child` STRICTLY inside `folder` — inside it, and not the folder itself?
 *
 * A `rdelete:` rule names the folder a chat may delete INSIDE, so the folder the
 * owner typed is the boundary and never another victim: a rule for `D:/build`
 * answers `rm -rf D:/build/cache` and not `rm -rf D:/build` itself. `write:`
 * keeps the equal case, because a write to the root the owner listed in
 * `extra_file_roots` is exactly what listing it meant.
 */
export function pathStrictlyInsideFolder(
  child: string,
  folder: string,
  ctx: ApprovalKeyContext,
): boolean {
  const childPath = keyPathOf(child, ctx);
  const folderPath = keyPathOf(folder, ctx);
  if (!childPath || !folderPath) return false;
  return (
    foldCase(childPath, ctx) !== foldCase(folderPath, ctx) && pathInsideFolder(child, folder, ctx)
  );
}

/** The folder that holds `normalizedPath`, cut at the last separator. A bare
 *  drive (`d:`) is its own holder, and `/a` lives in `/`. */
function parentFolderOf(normalizedPath: string): string {
  const at = normalizedPath.lastIndexOf('/');
  if (at < 0) return normalizedPath;
  if (at === 0) return '/';
  return normalizedPath.slice(0, at);
}

/** The folder that holds both `left` and `right`, compared segment by segment so
 *  a shared run of characters is never mistaken for a shared folder. `undefined`
 *  when they sit on different drives. */
function commonAncestorOfFolders(left: string, right: string): string | undefined {
  const leftSegments = left.split('/');
  const rightSegments = right.split('/');
  if (leftSegments[0] !== rightSegments[0]) return undefined;
  const shared: string[] = [];
  const limit = Math.min(leftSegments.length, rightSegments.length);
  for (let index = 0; index < limit; index += 1) {
    const segment = leftSegments[index];
    if (segment !== rightSegments[index]) break;
    shared.push(segment);
  }
  const joined = shared.join('/');
  return joined.length === 0 ? '/' : joined;
}

/**
 * The narrowest folder that contains every path, which is the folder the card
 * names: for one target its parent, for several the folder they all sit inside.
 *
 * Every path is reduced to the folder that holds it first, and those folders are
 * then compared segment by segment. Reducing first is what makes one target and
 * several agree: the earlier version compared the paths and then cut one segment
 * off the common prefix, which was right for a single target and one level too
 * wide for several in one folder — `['D:/a/b/c1', 'D:/a/b/c2']` answered `D:/a`,
 * so an always-click on a two-target delete stored consent for the whole of
 * `D:/a` and every later delete under it ran with no card (BL-081).
 *
 * Comparing segments, not characters, is what keeps two siblings under different
 * folders from sharing the characters `D:/Down`: they have no folder in common,
 * so this answers nothing and the card keeps asking. The same happens when the
 * only folder several targets share is a whole disk: `rdelete:` refuses a root
 * key, but `write:` and `secret:` do not, so naming `D:/` would store consent for
 * the entire drive from one click.
 */
export function commonFolderOf(
  paths: readonly string[],
  ctx: ApprovalKeyContext,
): string | undefined {
  const holders: string[] = [];
  for (const value of paths) {
    const resolved = keyPathOf(value, ctx);
    if (!resolved) return undefined;
    holders.push(parentFolderOf(resolved));
  }
  if (holders.length === 0) return undefined;
  let folder = holders[0];
  for (const other of holders.slice(1)) {
    const next = commonAncestorOfFolders(folder, other);
    if (next === undefined) return undefined;
    folder = next;
  }
  const answer = /^[a-z]:$/iu.test(folder) ? `${folder}/` : folder;
  // One target may name a disk root (its parent is genuinely `D:/`), but for two
  // or more the only thing shared is the whole disk: consent nobody typed.
  if (holders.length > 1 && isDriveOrOsRoot(answer)) return undefined;
  return answer;
}

/** The narrowest `extra_file_roots` entry that holds every path: the owner
 *  sanctioned that folder, so it is the folder the key should name. Narrowest,
 *  because a key wider than the folder the owner listed would let a chat rule
 *  reach past what the owner put in the config. */
export function sanctionedRootFor(
  paths: readonly string[],
  ctx: ApprovalKeyContext,
): string | undefined {
  let best: string | undefined;
  for (const raw of ctx.extraFileRoots) {
    const root = keyPathOf(raw, ctx);
    if (!root) continue;
    if (!paths.every((value) => pathInsideFolder(value, root, ctx))) continue;
    if (best === undefined || root.length < best.length) best = root;
  }
  return best;
}

/** A host, or a program name: no separators, no spaces, no wildcards. A key built
 *  from a run-time value is checked here too, so `net:` can never become a glob. */
function hostOrProgramProblem(value: string, label: string): string | undefined {
  if (value.length === 0) return `${label} names nothing`;
  if (!/^[a-z0-9._-]+$/iu.test(value)) return `${label} must be one name without a separator`;
  return undefined;
}

/** `C:/` and `D:/` on any platform, `/` on a POSIX one: a folder rule this wide
 *  would approve deleting a whole disk. */
function isDriveOrOsRoot(value: string): boolean {
  return value === '/' || /^[a-z]:\/$/iu.test(value);
}

/** Protected folders recursive-delete rules may neither name nor contain: profile, Forge state,
 * owner-only roots, workspace, and Windows system/app folders. Check both containment directions.
 * Shared by rule and requirement validation; ignore Windows-shaped paths on POSIX.
 */
function protectedFolders(ctx: ApprovalKeyContext): readonly string[] {
  const names = [
    ctx.home,
    `${ctx.home}/${FORGE_DIR}`,
    ...ctx.ownerOnly,
    ...(ctx.workspaceRoot === undefined ? [] : [ctx.workspaceRoot]),
    'C:/Windows',
    'C:/Program Files',
    'C:/Program Files (x86)',
  ];
  const out: string[] = [];
  for (const name of names) {
    const resolved = keyPathOf(name, ctx);
    if (!resolved) continue;
    if (out.some((seen) => foldCase(seen, ctx) === foldCase(resolved, ctx))) continue;
    out.push(resolved);
  }
  return out;
}

/** Is `folder` one of those protected folders, or a folder that CONTAINS one of
 *  them? Returns the protected folder it holds — the name to put in the reason a
 *  call has no key — or undefined. Equal-to counts, so `rdelete:C:/Users/someone`
 *  is refused as the profile itself and `rdelete:C:/Users` is refused for holding
 *  it. A folder strictly inside one of them is the other direction, and stays fine:
 *  `rdelete:<workspace>/build` is exactly what a chat should be allowed to say. */
export function holdsProtectedFolder(folder: string, ctx: ApprovalKeyContext): string | undefined {
  const resolved = keyPathOf(folder, ctx);
  if (!resolved) return undefined;
  for (const guarded of protectedFolders(ctx)) {
    if (pathInsideFolder(guarded, resolved, ctx)) return guarded;
  }
  return undefined;
}

/** A rule whose target is a name, not a path: the empty case and the
 *  un-nameable case keep their own wording so the card reads correctly. */
function nameProblem(
  rest: string,
  pattern: RegExp,
  empty: string,
  mismatched: string,
): string | undefined {
  if (rest.length === 0) return empty;
  return pattern.test(rest) ? undefined : mismatched;
}

/** The extra walls a `rdelete:` folder rule has: a disk root is not a folder to
 *  delete inside, a Windows system folder is not something a chat may delete
 *  under, and neither is a protected folder. */
function deleteFolderProblem(
  value: string,
  folder: string,
  ctx: ApprovalKeyContext,
): string | undefined {
  if (isDriveOrOsRoot(folder)) {
    return `${value} is a disk root, not a folder to delete inside`;
  }
  for (const forbidden of ['C:/Windows', 'C:/Program Files', 'C:/Program Files (x86)']) {
    if (pathInsideFolder(folder, forbidden, ctx)) {
      return `${value} is inside ${forbidden}, which a chat rule may not delete under`;
    }
  }
  // The other direction, and the one that was missing: a rule that IS a
  // protected folder, or sits above one, deletes the guards along with it.
  const guarded = holdsProtectedFolder(folder, ctx);
  if (guarded) {
    return foldCase(folder, ctx) === foldCase(guarded, ctx)
      ? `${value} is ${guarded} itself, which a chat rule must not delete`
      : `${value} contains ${guarded}, which a chat rule must not delete`;
  }
  return undefined;
}

/** `write:`, `secret:` and `rdelete:` all name a folder: it must resolve to an
 *  absolute path, stay out of Forge's own files, and — for `rdelete:` — clear the
 *  delete walls too. */
function folderRuleProblem(
  head: string,
  value: string,
  rest: string,
  ctx: ApprovalKeyContext,
): string | undefined {
  const folder = keyPathOf(rest, ctx);
  if (!folder) return `${value} needs an absolute path`;
  if (ctx.ownerOnly.some((root) => pathInsideFolder(folder, root, ctx))) {
    return `${value} reaches inside Forge's own files, which only the owner may change`;
  }
  const forgeFolder = keyPathOf(`${ctx.home}/${FORGE_DIR}`, ctx);
  if (forgeFolder && pathInsideFolder(folder, forgeFolder, ctx)) {
    return `${value} reaches inside ~/.forge/, which only the owner may change`;
  }
  if (head !== RDELETE_KEY) return undefined;
  return deleteFolderProblem(value, folder, ctx);
}

/** `gitpush:` names one remote ref: `branch:<remote>/<ref>` or `tag:<remote>/<ref>`.
 *  The remote may be a URL, so only a missing kind or a name without a separator is
 *  refused here; `shellGitPushKey.ts` is what builds these keys. */
function gitPushRuleProblem(rest: string): string | undefined {
  if (!/^(branch|tag):\S*\/\S+$/u.test(rest)) {
    return rest.length === 0
      ? 'a gitpush: rule names no remote ref'
      : `a gitpush: rule must be branch:<remote>/<ref> or tag:<remote>/<ref>, not ${rest}`;
  }
  return undefined;
}

/** Validate a chat-held key and return the refusal reason, if any.
 * Refuse drive/profile roots, Windows system/app folders, workspace root, Forge state, and owner-only roots.
 * `rdelete:` also refuses ancestors of protected folders; `write:` and `secret:` use the same walls.
 */
export function validateRuleKey(key: string, ctx: ApprovalKeyContext): string | undefined {
  const value = key.trim();
  if (value.length === 0) return 'an approval rule must name something';
  if (value === 'cross_chat') return undefined;

  const colon = value.indexOf(':');
  if (colon < 0) {
    return `${value} is not an approval key (expected one of ${APPROVAL_KEY_PREFIXES.join(', ')})`;
  }
  const head = value.slice(0, colon + 1);
  const rest = value.slice(colon + 1);

  switch (head) {
    case SECRET_NET_KEY:
      return hostOrProgramProblem(rest, 'a secret-net: rule');
    case NET_KEY:
      if (rest.startsWith('prog:')) return hostOrProgramProblem(rest.slice(5), 'a net:prog: rule');
      return hostOrProgramProblem(rest, 'a net: rule');
    case DELEGATE_KEY:
      return hostOrProgramProblem(rest, 'a delegate: rule');
    case TOOL_KEY:
      return nameProblem(
        rest,
        /^[a-z0-9_]+$/u,
        'a tool: rule names no tool',
        `a tool: rule must name a tool, not ${rest}`,
      );
    case JOB_DELETE_KEY:
      return nameProblem(
        rest,
        /^[A-Za-z0-9._-]+$/u,
        'a job-delete: rule names no job',
        `a job-delete: rule must name a job id, not ${rest}`,
      );
    case GITPUSH_KEY:
      return gitPushRuleProblem(rest);
    case WRITE_KEY:
    case SECRET_KEY:
    case RDELETE_KEY:
      return folderRuleProblem(head, value, rest, ctx);
    default:
      return `unknown approval key prefix (${head}) in ${value}; expected one of ${APPROVAL_KEY_PREFIXES.join(', ')}`;
  }
}

/** Exact string match for every key shape that is not a folder. Hosts, program
 *  names and delegation targets are compared case-insensitively (DNS and Windows
 *  both are); tool names and `cross_chat` exactly. */
function sameExactKey(rule: string, need: string, ctx: ApprovalKeyContext): boolean {
  const foldable =
    need.startsWith(NET_KEY) || need.startsWith(SECRET_NET_KEY) || need.startsWith(DELEGATE_KEY);
  const a = foldable ? rule.toLowerCase() : rule;
  const b = foldable ? need.toLowerCase() : need;
  return foldCase(a, ctx) === foldCase(b, ctx);
}

/** Match `write:` and `rdelete:` targets only inside the rule folder; `rdelete:` is strictly inside.
 * Match other keys exactly. Invalid rules cover nothing.
 */
export function ruleCovers(
  rule: string,
  req: ApprovalRequirement,
  ctx: ApprovalKeyContext,
): boolean {
  if (validateRuleKey(rule, ctx) !== undefined) return false;
  const need = req.key;
  const folderPrefix = need.startsWith(WRITE_KEY)
    ? WRITE_KEY
    : need.startsWith(RDELETE_KEY)
      ? RDELETE_KEY
      : undefined;
  if (folderPrefix === undefined) {
    // A requirement that carries targets is a folder statement, and a rule that is
    // not a folder key cannot be checked against them: it does not cover it.
    if (req.targets !== undefined && req.targets.length > 0) return false;
    return sameExactKey(rule.trim(), need, ctx);
  }
  const targets = req.targets ?? [];
  if (targets.length === 0) return false;
  const ruleFolder = keyPathOf(rule.trim().slice(folderPrefix.length), ctx);
  if (!ruleFolder) return false;
  return targets.every((target) =>
    folderPrefix === RDELETE_KEY
      ? pathStrictlyInsideFolder(target, ruleFolder, ctx)
      : pathInsideFolder(target, ruleFolder, ctx),
  );
}
