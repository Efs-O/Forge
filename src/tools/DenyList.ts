/** Whole-token destructive and refused shell rules. The folder an `rdelete:` rule may
 *  name lives beside them in `shellRdeleteKey.ts`, not here. */

import {
  commandFlags,
  commandIndexes,
  gitCommandTokens,
  isGitRmCachedOnly,
} from './shellCommandTokens';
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
  /** In a Clanker chat this deny-list stop is answered on the spot with a refusal
   *  naming this rule and `alternative`, and no card is raised — but only when no
   *  card timeout is configured (`permissions.approval_timeout_minutes`): with one,
   *  the owner can answer the card the call then reaches, so the refusal stands
   *  down and the push card is the owner's. The shape of `clankerRedirect`, for the
   *  stops whose alternative is a PERSON's action rather than a tool the agent can
   *  call. `git push` is the case: its answer is a click, so the rule is
   *  `dangerous`, but a lane has nobody at its card when no timeout leaves one
   *  waiting forever, and that card is the hang `UnattendedDenyListRefusal.test.ts`
   *  exists to prevent. The refusal tells the lane to report the result and that
   *  its supervisor pushes; an attended chat with Clanker off still gets the card.
   *  Kept apart from `clankerRedirect` because that refusal promises the file was
   *  snapshotted and Undo can bring it back — true of a redirected delete, false of
   *  a push that never happened.
   */
  clankerRefuse?: boolean;
  /** With `clankerRefuse`, this rule refuses on the spot in a Clanker chat
   *  WHATEVER `permissions.approval_timeout_minutes` is: no card is raised at any
   *  timeout. `clankerRefuse` alone stands down once a timeout is configured,
   *  because a push's answer is a person's click and the owner can give it. This
   *  flag is for the stops whose alternative is an action the chat itself takes
   *  next (`git stash` taking the tree off disk: commit your own files instead), so
   *  a card here would only stall the lane's turn — and a card that times out ends
   *  it. Set it only beside `clankerRefuse`; an attended chat with Clanker off still
   *  gets the ordinary deny-list card either way.
   */
  clankerRefuseAlways?: boolean;
  /** Approval-key category for a rule; explicit metadata prevents wording changes
   *  from silently changing which actions an approval covers. The targets behind an
   *  `rdelete:` key are read out of the command in `shellRdeleteKey.ts`, and the
   *  remote refs behind a `gitpush:` key in `shellGitPushKey.ts`. */
  keyKind?: 'rdelete' | 'gitpush';
  /** The whole refusal this rule throws, word for word, instead of the
   *  `"<description> (deny list) — <alternative>"` sentence `shellTool.ts` composes
   *  for every other rule. Set only where the sentence is quoted elsewhere — the
   *  docs, a test that compares it with `toBe` — so rewording it there and here
   *  cannot disagree. `description` and `alternative` stay filled in: they are what
   *  a card's `declineHint` and the gate log show. */
  refusal?: string;
}

const lower = (tokens: readonly string[]) => tokens.map((token) => token.toLowerCase());

/** The switch tokens of every `rm` in the line, folded to lower case, with the
 *  `--cached` exclusion both recursive-delete rules share. One reader, so the two
 *  rules cannot drift apart about which command their switches came from. */
function rmSwitchSets(tokens: readonly string[]): string[][] {
  if (isGitRmCachedOnly(tokens)) return [];
  return commandIndexes(tokens, ['rm']).map((index) =>
    commandFlags(tokens.slice(index + 1)).map((token) => token.toLowerCase()),
  );
}
const isRecursiveSwitch = (flag: string) => flag === '--recursive' || /^-[^-]*r/u.test(flag);
const isForceSwitch = (flag: string) => flag === '--force' || /^-[^-]*f/u.test(flag);

/** Recursive and force on the SAME `rm`: `-r` alone leaves the tree, `-rf` takes it. */
function isRecursiveForceDelete(tokens: readonly string[]): boolean {
  return rmSwitchSets(tokens).some((f) => f.some(isRecursiveSwitch) && f.some(isForceSwitch));
}

function isRecursiveDelete(tokens: readonly string[]): boolean {
  return rmSwitchSets(tokens).some((f) => f.some(isRecursiveSwitch));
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

/** The tokens after `git push`, or undefined when this statement is not a push.
 *  Both push rules read through this, and so does `shellGitPushKey.ts`, so they
 *  cannot disagree about what a push is: the classifier takes the FIRST match, so
 *  a plain-push rule that also matched `--force` would quietly swallow force's card. */
export function gitPushArgs(tokens: readonly string[]): readonly string[] | undefined {
  const index = commandIndexes(tokens, ['git'])[0];
  if (index === undefined || tokens[index + 1]?.toLowerCase() !== 'push') return undefined;
  return tokens.slice(index + 2);
}

function isDestructiveGitPush(tokens: readonly string[]): boolean {
  return (
    gitPushArgs(tokens)?.some((token) => {
      const value = token.toLowerCase();
      return (
        /^--(force|force-with-lease|force-if-includes|delete|mirror|prune)(=|$)/u.test(value) ||
        /^-[a-z]*[fd][a-z]*$/u.test(value) ||
        value.startsWith('+') ||
        (value.startsWith(':') && value.length > 1)
      );
    }) ?? false
  );
}

/** A `git push` with nothing force-like in it. Every plain push now costs the owner
 *  one click: pushing is the one command that takes work this chat did out to a
 *  branch other people read, and the repo rule is that a push needs the owner's own
 *  words, so the gate is code rather than a prompt a lane can talk itself past.
 *  Exported for `shellGitPushKey.ts`, the same predicate the `keyKind: 'gitpush'`
 *  rule matches, so what gets gated and what a key may cover cannot disagree. */
export function isPlainGitPush(tokens: readonly string[]): boolean {
  return gitPushArgs(tokens) !== undefined && !isDestructiveGitPush(tokens);
}

/** `git add` with a whole-tree pathspec or sweep flag: `-A`/`--all`, `-u`/`--update`,
 *  `.`/`./`, `*`, or the repo-root magic pathspec `:/`. Whole-token, so a folder
 *  named `all` is not one, and a cluster like `-Av` is. A dry run (`-n`) stages
 *  nothing, so the sweep this rule guards against cannot happen and that call is
 *  left to run. */
function isBulkGitAdd(tokens: readonly string[]): boolean {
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
function isCommitAllTheTree(tokens: readonly string[]): boolean {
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

/** `git clean` with force and without a dry run: it throws away every untracked file,
 *  which is in no stash and no reflog. Read letter by letter, stopping at `e`: what
 *  follows it is `-e`'s pattern value, not more flags, and `n` makes the whole call a
 *  dry run, so a later `-f` in the same cluster stays safe. */
function isDestructiveGitClean(tokens: readonly string[]): boolean {
  return commandIndexes(tokens, ['git']).some((index) => {
    const rest = lower(tokens.slice(index + 1));
    if (rest[0] !== 'clean') return false;
    let force = false;
    let dry = false;
    for (const arg of rest.slice(1)) {
      if (arg === '--force') force = true;
      else if (arg === '--dry-run') dry = true;
      else if (arg.startsWith('-') && !arg.startsWith('--')) {
        for (const letter of arg.slice(1)) {
          if (letter === 'e') break;
          if (letter === 'f') force = true;
          else if (letter === 'n') dry = true;
        }
      }
    }
    return force && !dry;
  });
}

/** A `git rebase` that is not just finishing one already in progress. Both timeouts
 *  in the evidence table were `git rebase --continue`: the round that finishes a
 *  rebase starts nothing and rewrites nothing of its own. */
function isHistoryRewritingRebase(tokens: readonly string[]): boolean {
  return (
    commandIndexes(tokens, ['git']).some(
      (index) => tokens[index + 1]?.toLowerCase() === 'rebase',
    ) && !isRebaseFinishing(tokens)
  );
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
 * The two builders most deny-list entries go through, so a rule cannot be added
 * without its class, its sanctioned alternative and its gate kind. Every entry
 * they build carries `gateKind: 'denyList'`: Clanker does not answer these calls,
 * and an unattended run refuses them with the sanctioned tool in `alternative`. A
 * dangerous rule with no safe counterpart must say so explicitly. The third
 * builder below is the one named exception that leaves `gateKind` off.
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

/**
 * A dangerous entry a Clanker chat may answer itself: the only builder that
 * leaves `gateKind` off, so the deny-list K1 stop (`isClankerStopped`,
 * `canClankerAnswer`) does not fire on it. An attended Clanker chat answers the
 * card; an attended chat without Clanker still gets the card, keyless — the same
 * as any dangerous command whose key rules cannot name a target; an unattended
 * run still refuses it, because `answerUnattendedCall` refuses every dangerous
 * call whatever its gate kind. `git rebase` is the one entry here
 * (`docs/plans/APPROVAL_EASE_PLAN.md` item 3): a rebase is undoable through the
 * reflog and lanes rebase their own branch onto main routinely, so its card
 * stalled lanes for nothing. A rule built this way must be named in
 * `UnattendedDenyListRefusal.test.ts` as the exception to "every dangerous entry
 * carries `gateKind: 'denyList'`".
 */
const dangerousClankerMayAnswer = (
  description: string,
  alternative: string,
  match: ShellTokenRule['match'],
): ShellTokenRule => ({
  class: 'dangerous',
  description,
  alternative,
  match,
});

/**
 * `git stash` in the spellings that MOVE uncommitted work into the stash and take
 * it off the working tree: the bare form, the same form with options
 * (`-u`, `-m x`, `--keep-index`, `-p`, `-- <path>`), and `push`/`save`. In a shared
 * folder this is the move that reverts another chat's file under it, which is why
 * the rule refuses every one of them: a lane has no good reason to stash here, and
 * committing its own files is the sanctioned way to set work aside.
 *
 * `list`, `show`, `pop`, `apply`, `branch`, `create` and `store` write nothing off
 * disk (`drop`/`clear` keep their own rule), and `-h`/`--help`/`--version` print.
 * Whole tokens, read through `commandIndexes` over the statement tokens the shell
 * classifier already splits, so `git stash` inside a quoted argument or a path named
 * `stash` is not matched; nested forms are covered the same way `git stash drop/clear`
 * is.
 */
function isStashTakingWorkOffDisk(tokens: readonly string[]): boolean {
  return commandIndexes(tokens, ['git']).some((index) => {
    const [subcommand, action] = lower(tokens.slice(index + 1, index + 3));
    if (subcommand !== 'stash') return false;
    if (action === undefined) return true;
    if (action === '-h' || /^--(?:help|version)$/u.test(action)) return false;
    return action.startsWith('-') || action === 'push' || action === 'save';
  });
}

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
      isDestructiveGitClean,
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
    {
      // Plain `git push` goes on the deny list rather than getting a `net:prog:git-push`
      // exemption, because it reads the compound and nested forms (`git fetch && git
      // push`, `bash -c "git push"`) that carry no `net:prog:` key at all. Placed
      // after the force rule, and matching only non-force pushes, so the first-match
      // order cannot turn force's card into this one. Its `gitpush` key (read in
      // `shellGitPushKey.ts`) lets a stored chat rule or project policy answer the
      // exact remote refs the push names, in any attended chat; a Clanker chat with
      // no card timeout refuses on the spot (`clankerRefuse`) instead of waiting on
      // a card nobody answers.
      // What it cannot see, and nothing here can: a push behind an alias
      // (`git -c alias.p=push p`) or inside a script (`npm run release`,
      // `sh push.sh`). Those are the owner's to gate in their own scripts.
      ...dangerous(
        'git push sends commits to the remote',
        'Ask the owner in your final reply and let them push; a lane or a Clanker chat ' +
          'never pushes for itself, its supervisor pushes. To show what would go: ' +
          'git log --oneline @{u}..HEAD.',
        isPlainGitPush,
        'gitpush',
      ),
      clankerRefuse: true,
    },
    // The one deny-list stop Clanker may answer: no `gateKind`, so the K1 stop
    // does not fire. `--continue`/`--abort` stay uncarded (`isRebaseFinishing`)
    // and `--skip` follows this rule, because it drops a commit.
    dangerousClankerMayAnswer(
      'git rebase rewrites history',
      'Use merge when preserving history is required.',
      isHistoryRewritingRebase,
    ),
    dangerous(
      'git branch -D force-deletes a branch',
      'Use branch with action "switch" and confirm the intended branch first.',
      // Case matters: `-D` forces the delete past git's unmerged-branch guard,
      // while plain `-d` / `--delete` refuses an unmerged branch by itself and is
      // not destructive. So the flags are read in their original case, a cluster
      // is dangerous only when it carries `D` or both `d` and `f`, and `--delete`
      // needs `--force` beside it. The walk stops at `--`, where a branch name
      // may begin with a dash.
      (t) =>
        commandIndexes(t, ['git']).some((i) => {
          const rest = t.slice(i + 1);
          if (rest[0]?.toLowerCase() !== 'branch') return false;
          let deleteFlag = false;
          let forceFlag = false;
          for (const arg of rest.slice(1)) {
            if (arg === '--') break;
            if (arg === '--delete') deleteFlag = true;
            else if (arg === '--force') forceFlag = true;
            else if (/^-[^-]/u.test(arg)) {
              if (arg.includes('D')) return true;
              for (const letter of arg.slice(1)) {
                if (letter === 'd') deleteFlag = true;
                else if (letter === 'f') forceFlag = true;
              }
            }
          }
          return deleteFlag && forceFlag;
        }),
    ),
  ];
}

/** The stash and history-metadata rules, split out of `destructiveHistoryRules`
 *  (which sits at the 100-line function cap) and concatenated right after it, so the
 *  classifier's first-match order is the one it always was. */
function gitStashAndMetadataRules(): ShellTokenRule[] {
  return [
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
    refused(
      'git add -A/--all/. or git commit -a stages the whole tree',
      'Stage files by name (`git add <path> <path>`) and commit the names you staged. ' +
        'A bulk add stages every change another agent, a build or a formatter left in ' +
        'the tree beside yours, which is how one chat commits the work of another.',
      (tokens) => isBulkGitAdd(tokens) || isCommitAllTheTree(tokens),
    ),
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
 * The take-off-disk stash rule, appended last so it is the family a reader finds
 * after every rule it can sit beside.
 *
 * KNOWN LIMITATION, and it stays: the classifier reads one statement at a time
 * (`scanStatements` in `shellPolicyVerdict.ts`). A refusal in any statement still wins,
 * but among `dangerous` rules a compound line reports the rule of its FIRST matching
 * statement, whatever order the families sit in. `git stash && rm -rf build` therefore
 * reports the stash rule and carries no approval key, so a stored `rdelete:` rule for
 * the delete does not answer it. That is the safer answer: the line always gets a card,
 * and in a Clanker chat it is refused — which is what any line that stashes in a shared
 * folder should get, since a stored answer for the other half would otherwise run the
 * stash half with no card and no refusal.
 *
 * The rule that stalled a lane on 2026-12-16: a stash push over another chat's file
 * raised no card at all, reverted it, and the pop conflicted. The answer is an action
 * the chat takes itself (commit its own files), so a Clanker chat refuses on the spot
 * whatever the card timeout is — a card there would only stall the turn, and a card
 * that times out ends it.
 */
const gitStashTakeOffDiskRules: ShellTokenRule[] = [
  {
    ...dangerous(
      'git stash takes uncommitted work off disk',
      "If a check is red on a file you did not change, it is another chat's work: name it in your report and leave it. To set your own work aside, commit it (git commit -m <msg> -- <your files>).",
      isStashTakingWorkOffDisk,
    ),
    clankerRefuse: true,
    clankerRefuseAlways: true,
  },
];

/**
 * The built-in deny list. The families above are separate so a reader can find a
 * rule by what it guards, but the order is the classifier's answer:
 * `shellPolicy.ts` takes the FIRST rule whose `match` answers, so the families
 * concatenate in the order the single list was written in, and no family may be
 * reordered or moved past another. The catastrophic deletes lead because they are
 * refusals, not cards. The take-off-disk stash rule follows them; its position decides
 * nothing about a compound line, which the note on that family records. Every rule then
 * gets the git-token normalisation the single list always gave it.
 */
export function getBuiltinDenyList(): ShellTokenRule[] {
  return [
    ...catastrophicDeleteRules(),
    ...destructiveHistoryRules(),
    ...gitStashAndMetadataRules(),
    ...sqlAndWindowsRules(),
    ...outrightRefusals(),
    ...gitStashTakeOffDiskRules,
  ].map((rule) => ({
    ...rule,
    match: (tokens: readonly string[]) => rule.match(gitCommandTokens(tokens)),
  }));
}
