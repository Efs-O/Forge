/** Whole-token destructive and refused shell rules. */

import * as os from 'os';
import {
  baseProgram,
  commandFlags,
  commandIndexes,
  gitCommandTokens,
  isGitRmCachedOnly,
} from './shellCommandTokens';
import { resolvePathForMatch, tokenPathCandidate } from './secretPaths';
import {
  isCatastrophicRecursiveDelete,
  isPowerShellRecurseSwitch,
  movesOrDeletesGitMetadata,
} from './shellCatastrophicRules';

export interface ShellTokenRule {
  match(tokens: readonly string[]): boolean;
  description: string;
  alternative: string;
  class: 'dangerous' | 'refused';
  /** The gate that raised this match. `ownerGate` labels a tool-specific gate;
   *  unattended runs refuse it instead of waiting. `denyList` is a K1 stop for
   *  Clanker and a policy refusal for unattended runs; ordinary attended chats
   *  still get the gate's original card or refusal.
   */
  gateKind?: 'ownerGate' | 'denyList';
  /** In a Clanker chat this stop is answered on the spot instead of waiting on
   *  an owner card: the call is refused, naming this rule and `alternative`.
   *  Set only where the alternative does the same job behind a checkpoint
   *  (`restore_file` snapshots every path it overwrites, so Undo can bring the
   *  content back), which is why it is a field on the rule and not a rule name
   *  matched downstream. Every other deny-list stop stays the owner's to answer.
   *
   *  For a target-dependent rule (`keyKind: 'rdelete'`) this marks a CANDIDATE,
   *  not a decision: the rule reads tokens and cannot see where the targets live,
   *  so `shellToolApproval.ts` arbitrates it after `matchedRuleGate` and clears it
   *  when any target falls outside the workspace and `extra_file_roots` — the
   *  folder `delete_file` would only refuse, which would trade a card for a dead
   *  end. A rule with no `keyKind` decides for itself.
   */
  clankerRedirect?: boolean;
  /** Approval-key category for a rule; explicit metadata prevents wording changes from silently changing which actions an approval covers. */
  keyKind?: 'rdelete';
  /** The whole refusal this rule throws, word for word, instead of the
   *  `"<description> (deny list) — <alternative>"` sentence `shellTool.ts` composes
   *  for every other rule. Set only where the sentence is quoted elsewhere — the
   *  docs, a test that compares it with `toBe` — so rewording it there and here
   *  cannot disagree. `description` and `alternative` stay filled in: they are what
   *  a card's `declineHint` and the gate log show. */
  refusal?: string;
}

const lower = (tokens: readonly string[]) => tokens.map((token) => token.toLowerCase());

function isRecursiveForceDelete(tokens: readonly string[]): boolean {
  return (
    !isGitRmCachedOnly(tokens) &&
    commandIndexes(tokens, ['rm']).some((index) => {
      const switches = commandFlags(tokens.slice(index + 1)).map((token) => token.toLowerCase());
      const recursive = switches.some((flag) => flag === '--recursive' || /^-[^-]*r/u.test(flag));
      const force = switches.some((flag) => flag === '--force' || /^-[^-]*f/u.test(flag));
      return recursive && force;
    })
  );
}

function isRecursiveDelete(tokens: readonly string[]): boolean {
  return (
    !isGitRmCachedOnly(tokens) &&
    commandIndexes(tokens, ['rm']).some((index) =>
      commandFlags(tokens.slice(index + 1)).some((flag) => {
        const value = flag.toLowerCase();
        return value === '--recursive' || /^-[^-]*r/u.test(value);
      }),
    )
  );
}

/** `git rebase` with nothing but one of these options finishes or backs out of a
 *  rebase already in progress: it rewrites no history of its own and starts
 *  nothing, so it is the round that stalled lanes, not the one that needs the
 *  owner. `--skip` is deliberately absent — it drops a commit. */
const REBASE_FINISH_ONLY_OPTIONS = new Set([
  '--continue',
  '--abort',
  '--quit',
  '--edit-todo',
  '--show-current-patch',
]);

/** True only when that option is the sole argument: any other flag or a
 *  <base> ref means git is being told to rewrite something. */
function isRebaseFinishing(tokens: readonly string[]): boolean {
  const index = commandIndexes(tokens, ['git'])[0];
  if (index === undefined) return false;
  const rest = lower(tokens.slice(index + 1));
  if (rest[0] !== 'rebase') return false;
  const args = rest.slice(1);
  return args.length === 1 && REBASE_FINISH_ONLY_OPTIONS.has(args[0] ?? '');
}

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
 * `git checkout -f` and its modern spelling `git switch -f` / `--discard-changes`
 * replace every uncommitted change in the tree, and uncommitted content is in no
 * stash and no reflog. Naming no pathspec is the wider case, so the pathspec test
 * below is not enough on its own: a force switch discards the whole tree.
 */
function isDestructiveGitCheckout(tokens: readonly string[]): boolean {
  const index = commandIndexes(tokens, ['git'])[0];
  if (index === undefined) return false;
  const [subcommand, ...rest] = lower(tokens.slice(index + 1));
  if (subcommand === 'restore')
    return !rest.some((token) => token === '--staged' || token === '--cached');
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

function isDestructiveGitPush(tokens: readonly string[]): boolean {
  const index = commandIndexes(tokens, ['git'])[0];
  if (index === undefined || lower(tokens[index + 1] ? [tokens[index + 1]] : [])[0] !== 'push')
    return false;
  return tokens.slice(index + 2).some((token) => {
    const value = token.toLowerCase();
    return (
      /^--(force|force-with-lease|force-if-includes|delete|mirror|prune)(=|$)/u.test(value) ||
      /^-[a-z]*[fd][a-z]*$/u.test(value) ||
      value.startsWith('+') ||
      (value.startsWith(':') && value.length > 1)
    );
  });
}

/** `forge.sh say … --new`: the bus's way to open a chat, from a shell that has a
 *  better one. Whole-token, so `git commit -m "say --new"` is one token and misses. */
function isForgeBusNewChat(tokens: readonly string[]): boolean {
  return commandIndexes(tokens, ['forge.sh']).some((index) => {
    const rest = tokens.slice(index + 1);
    return (
      rest[0]?.toLowerCase() === 'say' && rest.some((token) => token.toLowerCase() === '--new')
    );
  });
}

/**
 * The two builders every deny-list entry goes through, so a rule cannot be added
 * without its class, its sanctioned alternative and its gate kind. Every entry
 * carries `gateKind: 'denyList'`: Clanker does not answer these calls, and an
 * unattended run refuses them with the sanctioned tool in `alternative`. A
 * dangerous rule with no safe counterpart must say so explicitly.
 */
const dangerous = (
  description: string,
  alternative: string,
  match: ShellTokenRule['match'],
  keyKind?: ShellTokenRule['keyKind'],
  redirect?: boolean,
): ShellTokenRule => ({
  class: 'dangerous',
  description,
  alternative,
  gateKind: 'denyList',
  ...(keyKind ? { keyKind } : {}),
  ...(redirect ? { clankerRedirect: true } : {}),
  match,
});
const refused = (
  description: string,
  alternative: string,
  match: ShellTokenRule['match'],
): ShellTokenRule => ({
  class: 'refused',
  description,
  alternative,
  gateKind: 'denyList',
  match,
});

/** Destructive deletes, and the git commands that rewrite or discard history. */
function destructiveHistoryRules(): ShellTokenRule[] {
  return [
    dangerous(
      'recursive force delete',
      'Use delete_file for a specific path.',
      isRecursiveForceDelete,
      'rdelete',
      true,
    ),
    dangerous(
      'git reset --hard',
      'To put tracked paths back to their committed content, load_tool_group "files" ' +
        'and use restore_file; to undo the edits you made yourself, use edit_file.',
      (t) =>
        commandIndexes(t, ['git']).some(
          (i) => lower(t.slice(i + 1, i + 3)).join(' ') === 'reset --hard',
        ),
    ),
    dangerous(
      'git clean -f',
      'List what would go first with `git clean -nd`, then remove the paths you want ' +
        'with delete_file, which moves each one to the recycle bin.',
      (t) =>
        commandIndexes(t, ['git']).some((i) => {
          const rest = lower(t.slice(i + 1));
          if (rest[0] !== 'clean') return false;
          let force = false;
          let dry = false;
          for (const arg of rest.slice(1)) {
            if (arg === '--force') force = true;
            else if (arg === '--dry-run') dry = true;
            else if (arg.startsWith('-') && !arg.startsWith('--')) {
              // A short cluster, read letter by letter and stopping at `e`: what
              // follows it is `-e`'s pattern value, not more flags. `n` makes the
              // whole call a dry run, so a later `-f` in it stays safe.
              for (const letter of arg.slice(1)) {
                if (letter === 'e') break;
                if (letter === 'f') force = true;
                else if (letter === 'n') dry = true;
              }
            }
          }
          return force && !dry;
        }),
      undefined,
      // Untracked files have no committed copy to restore, so the only safe route is
      // the Recycle Bin. `git clean` only ever works inside the repository the
      // command runs in, so this one needs no containment arbitration.
      true,
    ),
    {
      ...dangerous(
        'git checkout/restore discarding work',
        'To undo edits you made yourself, use edit_file; to put tracked paths back the ' +
          'way git has them, load_tool_group "files" and use restore_file, which takes a ' +
          'list of files or folders in one call.',
        isDestructiveGitCheckout,
      ),
      // Redirect destructive checkout to `restore_file`, which already handles tracked-path restoration under Clanker.
      clankerRedirect: true,
    },
    dangerous(
      'destructive git push',
      'Push without force; remote history changes need explicit user intent.',
      isDestructiveGitPush,
    ),
    dangerous(
      'git rebase rewrites history',
      'Use merge when preserving history is required.',
      // Both timeouts in the evidence table were `git rebase --continue`: the round
      // that finishes a rebase already in progress, which starts nothing and
      // rewrites nothing of its own.
      (t) =>
        commandIndexes(t, ['git']).some((i) => lower(t[i + 1] ? [t[i + 1]] : [])[0] === 'rebase') &&
        !isRebaseFinishing(t),
    ),
    dangerous(
      'git branch -d/-D deletes a branch',
      'Use branch with action "switch" and confirm the intended branch first.',
      (t) =>
        commandIndexes(t, ['git']).some((i) => {
          const rest = lower(t.slice(i + 1));
          return (
            rest[0] === 'branch' &&
            rest.slice(1).some((flag) => flag === '--delete' || /^-[^-]*d/u.test(flag))
          );
        }),
    ),
    dangerous('git stash drop/clear', 'Inspect the stash before removing it.', (t) =>
      commandIndexes(t, ['git']).some((i) => {
        const [subcommand, action] = lower(t.slice(i + 1, i + 3));
        return subcommand === 'stash' && ['drop', 'clear'].includes(action ?? '');
      }),
    ),
    dangerous('git filter-branch rewrites history', 'Use a reviewed git history migration.', (t) =>
      commandIndexes(t, ['git']).some((i) => t[i + 1]?.toLowerCase() === 'filter-branch'),
    ),
    dangerous(
      'git reflog expire removes recovery history',
      'Keep the reflog unless the user explicitly requests cleanup.',
      (t) =>
        commandIndexes(t, ['git']).some(
          (i) => lower(t.slice(i + 1, i + 3)).join(' ') === 'reflog expire',
        ),
    ),
  ];
}

/** SQL DDL, and the Windows and PowerShell commands that delete or evaluate. */
function sqlAndWindowsRules(): ShellTokenRule[] {
  return [
    dangerous('SQL DROP', 'Use a reviewed migration with a backup.', (t) => {
      // Anywhere in the argument: a client is often handed several statements (`BEGIN; DROP ...`).
      const sqlStart = /\bdrop\s+(?:table|database|schema)\b/iu;
      const objectTypes = ['table', 'database', 'schema'];
      const isSplitStatement = (words: readonly string[], index: number): boolean =>
        words[index]?.toLowerCase() === 'drop' &&
        objectTypes.includes(words[index + 1]?.toLowerCase() ?? '');
      if (isSplitStatement(t, 0)) return true;
      const clients = ['psql', 'sqlite3', 'mysql', 'sqlcmd', 'invoke-sqlcmd'];
      return commandIndexes(t, clients).some((index) =>
        t
          .slice(index + 1)
          .some((arg, offset) => sqlStart.test(arg) || isSplitStatement(t, index + 1 + offset)),
      );
    }),
    dangerous(
      'recursive Remove-Item',
      'Use delete_file for a specific path.',
      (t) =>
        !isGitRmCachedOnly(t) &&
        commandIndexes(t, ['remove-item', 'ri', 'rm']).some((i) =>
          lower(t.slice(i + 1)).some((token) => isPowerShellRecurseSwitch(token)),
        ),
      'rdelete',
      true,
    ),
    dangerous(
      'git worktree remove --force',
      'Remove it without --force, or use delete_file for a folder you mean to lose. ' +
        'Uncommitted work in a work folder has no stash and no reflog, so it is gone.',
      // Only the `remove` subcommand discards work: `git worktree add -f` and
      // `git worktree prune` force their own way through a different check.
      // `-ff` is git's double force for a locked or dirty worktree.
      (t) =>
        commandIndexes(t, ['git']).some((i) => {
          const rest = lower(t.slice(i + 1));
          return (
            rest[0] === 'worktree' &&
            rest[1] === 'remove' &&
            rest.slice(2).some((token) => token === '--force' || /^-f+$/u.test(token))
          );
        }),
    ),
    dangerous(
      'robocopy mirror delete',
      'Copy without /MIR or /PURGE, or use delete_file for the destination content you mean to lose.',
      // `/MIR` is `/E /PURGE`, and `/PURGE` on its own is the switch that deletes
      // everything at the destination the source does not have. Without either,
      // robocopy only copies.
      (t) =>
        commandIndexes(t, ['robocopy']).some((i) =>
          t.slice(i + 1).some((token) => /^\/(?:mir|purge)(:|$)/iu.test(token)),
        ),
    ),
    dangerous(
      'PowerShell expression evaluation',
      'Use a reviewed local script file.',
      (t) => commandIndexes(t, ['invoke-expression', 'iex']).length > 0,
    ),
    dangerous(
      'recursive delete',
      'Use delete_file for a specific path.',
      (t) =>
        commandIndexes(t, ['rd', 'rmdir', 'del']).some((i) =>
          lower(t.slice(i + 1)).some((v) => ['/s', '-s', '-r'].includes(v)),
        ) ||
        commandIndexes(t, ['remove-item']).some((i) => lower(t.slice(i + 1)).includes('-recurse')),
      'rdelete',
      true,
    ),
    dangerous(
      'recursive rm delete',
      'Use delete_file for a specific path.',
      isRecursiveDelete,
      'rdelete',
      true,
    ),
  ];
}

/** The commands refused outright rather than asked about. */
function outrightRefusals(): ShellTokenRule[] {
  return [
    refused(
      'disk format',
      'Use the operating system disk management UI after confirming the target.',
      (t) => commandIndexes(t, ['format', 'diskpart']).length > 0,
    ),
    refused(
      'system power command',
      'Use sleep_computer for a supported sleep request.',
      (t) =>
        commandIndexes(t, [
          'shutdown',
          'reboot',
          'halt',
          'poweroff',
          'restart-computer',
          'stop-computer',
        ]).length > 0,
    ),
    refused('encoded PowerShell command', 'Pass a readable command or script instead.', (t) =>
      commandIndexes(t, ['pwsh', 'powershell']).some((i) =>
        lower(t.slice(i + 1)).some((v) => ['-encodedcommand', '-enc', '-ec'].includes(v)),
      ),
    ),
    refused(
      'download piped to a shell',
      'Download and inspect the script before running it.',
      (t) =>
        lower(t).some(
          (v, i) =>
            v === '|' && ['sh', 'bash', 'iex', 'invoke-expression'].includes(lower(t)[i + 1] ?? ''),
        ),
    ),
    {
      // C4 (`AGENT_HANDOFF_SIMPLIFY_PLAN.md`): the bus path arms Clanker for every
      // chat it opens (`agentBusSubmission.ts:272`), and the bus cannot tell whose
      // shell it is, so the refusal is made where `message_chat action:new` exists.
      ...refused(
        'forge.sh say --new opens a chat',
        'Use message_chat action: "new".',
        isForgeBusNewChat,
      ),
      refusal:
        'A Forge chat opens a new chat with message_chat (action: "new"), which keeps this ' +
        "chat's Clanker setting. forge.sh say --new is for agents outside Forge.",
    },
  ];
}

/**
 * The two deletes that are refused outright, whatever the mode. Their matching
 * lives in `shellCatastrophicRules.ts`; the wording is here with every other rule.
 *
 * They come first because the classifier takes the first match: `rm -rf .git` and
 * `rm -rf .` are both recursive deletes, and behind `recursive force delete` they
 * would only ever reach a card — which is exactly the card the owner clicked before
 * `rm -rf .git` ran in the live repository and took its metadata with it.
 */
function catastrophicDeleteRules(): ShellTokenRule[] {
  return [
    refused(
      'git metadata delete/move',
      'Never delete or move a .git directory in the shell; for a fresh test repository, ' +
        'create a new temporary subfolder instead.',
      movesOrDeletesGitMetadata,
    ),
    refused(
      'catastrophic recursive delete',
      'Pass a specific named subdirectory instead of a root, home, wildcard, or ' +
        'current-directory target, or use delete_file.',
      isCatastrophicRecursiveDelete,
    ),
  ];
}

/**
 * The built-in deny list. The families above are separate so a reader can find a
 * rule by what it guards, but the order is the classifier's answer:
 * `shellPolicy.ts` takes the FIRST rule whose `match` answers, so the families
 * concatenate in the order the single list was written in, and no family may be
 * reordered or moved past another. The catastrophic deletes lead because they are
 * refusals, not cards. Every rule then gets the git-token normalisation the single
 * list always gave it.
 */
export function getBuiltinDenyList(): ShellTokenRule[] {
  return [
    ...catastrophicDeleteRules(),
    ...destructiveHistoryRules(),
    ...sqlAndWindowsRules(),
    ...outrightRefusals(),
  ].map((rule) => ({
    ...rule,
    match: (tokens: readonly string[]) => rule.match(gitCommandTokens(tokens)),
  }));
}

// ── the recursive-delete key ──────────────────────────────────────────────────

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
