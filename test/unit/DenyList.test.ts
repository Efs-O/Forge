import { describe, expect, it } from 'vitest';
import { getBuiltinDenyList } from '../../src/tools/DenyList';
import { classifyShellCommand, type ShellClass } from '../../src/tools/shellPolicy';

/**
 * The two rules `docs/plans/HOOKS_AND_AUTO_CI_HOLD_PLAN.md` Part 1A/1B put on the
 * deny list, pinned where they are written: what each one matches, what it must not
 * match, and which Clanker answer the rule carries.
 *
 * The classifier is the real one, so a rule that loses its `gateKind`, or a matcher
 * that outranks the force-push rule it sits beside, fails here rather than quietly
 * changing which card an owner sees.
 */
const BULK_ADD = 'git add -A/--all/. or git commit -a stages the whole tree';
const PLAIN_PUSH = 'git push sends commits to the remote';
const FORCE_PUSH = 'destructive git push';
const STASH = 'git stash takes uncommitted work off disk';

/** The classification a command earned, and the rule that earned it. */
function matched(command: string, shell: 'bash' | 'pwsh' = 'bash'): [ShellClass, string] {
  const result = classifyShellCommand(command, shell);
  return [result.classification, result.rule?.description ?? ''];
}

describe('git restore is carded only when it discards working-tree changes', () => {
  const CHECKOUT = 'git checkout/restore discarding work';
  it.each([
    // Default mode restores the working tree, so these overwrite uncommitted edits.
    'git restore src/a.ts',
    'git restore -W src/a.ts',
    'git restore -SW src/a.ts',
    'git restore -WS src/a.ts',
    'git restore -S -W src/a.ts',
    // `-s` is --source, not staged: a source-only restore still writes the tree,
    // and `-s` consumes the next token (`-S`) as its source.
    'git restore -s HEAD src/a.ts',
    'git restore -sW src/a.ts',
    'git restore -s -S src/a.ts',
    // Long flags and their git abbreviations.
    'git restore --staged --worktree src/a.ts',
    'git restore --w --staged src/a.ts',
  ])('%s discards work → the checkout rule', (command) => {
    const [classification, description] = matched(command);
    expect(classification, command).toBe('dangerous');
    expect(description, command).toBe(CHECKOUT);
  });

  it.each([
    // Index-only restore: `--staged` (and abbreviations) without `--worktree`.
    'git restore --staged src/a.ts',
    'git restore -S src/a.ts',
    'git restore --st src/a.ts',
    'git restore --stag src/a.ts',
    // `s` consumes the rest of its cluster or the next token, so neither counts
    // as a flag; `--` stops the scan before pathspecs.
    'git restore -Ss HEAD src/a.ts',
    'git restore --source HEAD --staged src/a.ts',
    'git restore --staged -- src/a.ts',
  ])('%s is index-only, not the checkout rule', (command) => {
    const [classification, description] = matched(command);
    expect(description, command).not.toBe(CHECKOUT);
    expect(classification, command).not.toBe('dangerous');
  });
});

describe('git add -A, git add --all and git add . are refused, not carded', () => {
  it.each([
    'git add -A',
    'git add --all',
    'git add .',
    'git add ./',
    'git add -- .',
    'git add -A .',
    'git add -Av',
    'git add -A src/a.ts',
    'sudo git add -A',
    'git -C repo add -A',
    // Compound and nested: the same sweep, hidden in a second statement or a shell.
    'git add . && git commit -m "x"',
    'git status && git add -A',
    'bash -c "git add -A"',
    // `-u` and the magic pathspecs sweep every TRACKED modification, which is the
    // same collision with another agent's work; `git commit -a` does it in one step.
    'git add -u',
    'git add --update',
    "git add '*'",
    'git add :/',
    'git commit -a',
    'git commit -am "msg"',
    'git commit --all -m "msg"',
    'git commit -a -m "msg"',
  ])('%s → refused, naming the alternative', (command) => {
    const [classification, description] = matched(command);
    expect(classification, command).toBe('refused');
    expect(description, command).toBe(BULK_ADD);
    const rule = getBuiltinDenyList().find((candidate) => candidate.description === BULK_ADD);
    expect(rule?.alternative, command).toContain('Stage files by name');
  });

  it('refuses it in PowerShell too, where the flags are the same', () => {
    expect(matched('git add -A', 'pwsh')).toEqual(['refused', BULK_ADD]);
  });

  it.each([
    // A named path is the sanctioned shape, and the rule must not reach past it.
    'git add file.ts',
    'git add src/a.ts test/unit/a.test.ts',
    'git add drop',
    'git add all',
    'git add src/.',
    'git add --all.ts',
    // A dry run stages nothing, so the sweep this rule guards against cannot happen.
    'git add -n .',
    'git add --dry-run -A',
    // `--amend` is not `-a`, and a commit message quoting a flag is not one.
    'git commit --amend -m x',
    'git commit -m "add -A"',
    'git commit -m "stage all the tree"',
    // A value glued INSIDE the cluster: `-m"add x"` arrives as one token, and
    // the message is not a flag. Same for `-C<sha>` and `-c<key=value>`.
    'git commit -m"add x"',
    'git commit -Cabc123',
    'git commit -cuser.name=x',
    'git add',
  ])('%s is not bulk staging', (command) => {
    const [classification, description] = matched(command);
    expect(description, command).not.toBe(BULK_ADD);
    expect(classification, command).not.toBe('refused');
  });

  it('carries no Clanker answer: a refusal needs none', () => {
    const rule = getBuiltinDenyList().find((candidate) => candidate.description === BULK_ADD);
    expect(rule?.class).toBe('refused');
    expect(rule?.gateKind).toBe('denyList');
    // `clankerRedirect` is for a dangerous rule whose alternative does the same job
    // behind a checkpoint; a refusal has no card to redirect away from.
    expect(rule?.clankerRedirect).toBeUndefined();
    expect(rule?.clankerRefuse).toBeUndefined();
  });
});

describe('a plain git push is a deny-list card, and force keeps its own rule', () => {
  it.each([
    'git push',
    'git push origin main',
    'git push -u origin main',
    'git push --tags',
    // Compound and nested: neither carries a `net:prog:` key, so a key-based
    // exemption would have missed both.
    'git fetch && git push',
    'git add src/a.ts && git commit -m x && git push',
    'bash -c "git push"',
    'sudo git push',
    'git -C repo push origin main',
  ])('%s → dangerous, matched by the push rule', (command) => {
    const [classification, description] = matched(command);
    expect(classification, command).toBe('dangerous');
    expect(description, command).toBe(PLAIN_PUSH);
  });

  it.each([
    'git push --force',
    'git push -f',
    'git push --force-with-lease',
    'git push origin +main',
    'git push --delete origin old-branch',
    'bash -c "git push --force"',
  ])('%s keeps the destructive rule, not the plain one', (command) => {
    // The classifier takes the FIRST match, so the plain rule sitting beside this
    // one must not be able to swallow it.
    const [classification, description] = matched(command);
    expect(classification, command).toBe('dangerous');
    expect(description, command).toBe(FORCE_PUSH);
  });

  it.each([
    'git log --oneline @{u}..HEAD',
    'git pushy --version',
    'echo git push',
    'git remote -v',
  ])('%s is not a push', (command) => {
    const [, description] = matched(command);
    expect(description).not.toBe(PLAIN_PUSH);
    expect(description).not.toBe(FORCE_PUSH);
  });

  it('marks the plain push as refused-on-the-spot in a Clanker chat', () => {
    const rule = getBuiltinDenyList().find((candidate) => candidate.description === PLAIN_PUSH);
    // A card, not a refusal: the owner's answer is a click, not another tool.
    expect(rule?.class).toBe('dangerous');
    expect(rule?.gateKind).toBe('denyList');
    // With no card timeout configured a Clanker chat has nobody at its card, and
    // the alternative is a person's action, so the stop answers itself with a
    // refusal naming the supervisor. With one, the call reaches the owner's card.
    expect(rule?.clankerRefuse).toBe(true);
    expect(rule?.clankerRedirect).toBeUndefined();
    expect(rule?.alternative).toContain('supervisor');
  });

  it('marks no other deny-list rule as clankerRefuse', () => {
    const refusing = getBuiltinDenyList()
      .filter((rule) => rule.clankerRefuse === true)
      .map((rule) => rule.description);
    // The push refuses only with no card timeout; the stash refuses at any timeout
    // (`clankerRefuseAlways`), because its alternative is the chat's own next move.
    expect(refusing.sort()).toEqual([PLAIN_PUSH, STASH].sort());
  });

  it('marks the always-refuse flag on the stash rule only', () => {
    const always = getBuiltinDenyList()
      .filter((rule) => rule.clankerRefuseAlways === true)
      .map((rule) => rule.description);
    expect(always).toEqual([STASH]);
    const rule = getBuiltinDenyList().find((candidate) => candidate.description === STASH);
    expect(rule?.class).toBe('dangerous');
    expect(rule?.gateKind).toBe('denyList');
    expect(rule?.clankerRedirect).toBeUndefined();
    expect(rule?.alternative).toContain('git commit -m <msg>');
  });

  it('keys the plain push rule `gitpush`, and no other push rule', () => {
    const rules = getBuiltinDenyList();
    expect(rules.find((candidate) => candidate.description === PLAIN_PUSH)?.keyKind).toBe(
      'gitpush',
    );
    expect(
      rules.find((candidate) => candidate.description === FORCE_PUSH)?.keyKind,
    ).toBeUndefined();
  });

  it('keys only the refspecs a plain push names, so force/--all/--mirror/--delete stay plain cards', () => {
    // Acceptance criterion 7: the force family keeps its own rule and no key, and
    // the targetless plain shapes (`--all`) keep the plain rule but read no key.
    expect(classifyShellCommand('git push origin main', 'bash').approvalKey).toBe(
      'gitpush:branch:origin/main',
    );
    expect(classifyShellCommand('git push origin main v0.17.277', 'bash').approvalKey).toBe(
      'gitpush:branch:origin/main,gitpush:tag:origin/v0.17.277',
    );
    for (const command of [
      'git push --force',
      'git push -f',
      'git push --force-with-lease',
      'git push origin +main',
      'git push --delete origin old-branch',
      'git push --mirror',
      'git push --all origin',
      'git push --tags',
    ]) {
      expect(classifyShellCommand(command, 'bash').approvalKey, command).toBeUndefined();
    }
  });

  it('keys a push only when the keyed statement is the whole deny-list stop in the line', () => {
    // Fix round 1, finding 1: a stored rule for the key answers the WHOLE line, so
    // the key may exist only when the keyed push is the one statement in the
    // command that matched a deny-list rule — another stop (a reset, a force
    // push, a delete, or a dangerous rule folded out of `$(…)`) voids it.
    const check = { cwd: 'N:/ws/project', platform: 'win32' as const, home: 'C:/Users/tester' };
    for (const command of [
      'git push origin main && git reset --hard HEAD~1',
      'git push origin main; git push --force origin dev',
      'git push origin main && rm -rf build',
      'git push origin main && echo $(git push origin dev)',
    ]) {
      expect(classifyShellCommand(command, 'bash', check).approvalKey, command).toBeUndefined();
    }
    // Benign siblings add no deny-list stop, so the key stays.
    for (const command of [
      'git fetch && git push origin main',
      'npm run check:push && git push origin main',
    ]) {
      expect(classifyShellCommand(command, 'bash', check).approvalKey, command).toBe(
        'gitpush:branch:origin/main',
      );
    }
  });
});

/**
 * `docs/plans/2026-12-17-git-stash-guard.md`: a stash that takes the working tree off
 * disk is a deny-list card, in every spelling that moves work into the stash, and a
 * lane never has a good reason to run one in a shared folder. `drop`/`clear` keep
 * their own rule, and the read-back forms (`list`, `show`, `pop`, `apply`, `branch`)
 * write nothing off disk.
 */
describe('git stash taking work off disk is dangerous', () => {
  it.each([
    'git stash',
    'git stash push',
    'git stash push -m x -- a.ts',
    'git stash save wip',
    'git stash -u',
    'git stash -m x',
    'git stash --keep-index',
    'git stash -p',
    'git stash -- src/a.ts',
    'sudo git stash',
    // Compound and nested: the same move inside another statement or a shell.
    'a && git stash',
    'git status && git stash',
    'bash -c "git stash"',
  ])('%s → dangerous, matched by the stash rule', (command) => {
    const [classification, description] = matched(command);
    expect(classification, command).toBe('dangerous');
    expect(description, command).toBe(STASH);
  });

  it.each([
    'git stash list',
    'git stash show -p',
    'git stash pop',
    'git stash apply',
    'git stash branch b',
    'git stash create',
    'git stash store -m x abc123',
    // Help and version print, and remove nothing.
    'git stash -h',
    'git stash --help',
    'git stash --version',
    // `git stash` inside an argument or a path named `stash` is not the subcommand.
    'echo "git stash"',
    'cat stash',
    'git add stash',
  ])('%s is not a take-off-disk stash', (command) => {
    const [, description] = matched(command);
    expect(description, command).not.toBe(STASH);
  });

  it.each(['git stash drop', 'git stash clear'])(
    '%s keeps its own rule, not the take-off-disk one',
    (command) => {
      const [classification, description] = matched(command);
      expect(classification, command).toBe('dangerous');
      expect(description, command).toBe('git stash drop/clear');
    },
  );

  // The stash half must never be answered by a stored rule for the other half: the
  // classifier reports its FIRST matching statement, so a compound line that stashes is
  // still `dangerous` and still refused in a Clanker chat. Pinned as a limitation, not
  // a target — see the note on `gitStashTakeOffDiskRules` in DenyList.ts.
  it.each([
    'git stash && rm -rf build',
    'git stash && psql -c "DROP TABLE users"',
    'git stash && git reset --hard HEAD~1',
    'git stash && git filter-branch --x',
    'git stash && git stash drop',
  ])('%s reports the stash rule', (command) => {
    const [classification, description] = matched(command);
    expect(classification, command).toBe('dangerous');
    expect(description, command).toBe(STASH);
  });

  it('still reports the stash rule when no other rule matches the line', () => {
    const [classification, description] = matched('git stash && echo x');
    expect(classification).toBe('dangerous');
    expect(description).toBe(STASH);
  });
});

/**
 * The `--cached` exclusion (`isGitRmCachedOnly` in `shellCommandTokens.ts`) keeps a
 * staged removal off both recursive-delete rules: the path stays on disk, so there is
 * nothing for `delete_file` to save. Pinned here at the rule level; the full verdict for
 * these lines is `normal`.
 */
describe('git rm --cached is not a recursive delete', () => {
  it.each(['git rm --cached -r x', 'git rm -r --cached x', 'git rm -rf --cached x'])(
    '%s unstages the path and leaves it on disk',
    (command) => {
      const [classification, description] = matched(command);
      expect(classification, command).toBe('normal');
      expect(description, command).not.toBe('recursive force delete');
      expect(description, command).not.toBe('recursive rm delete');
      expect(description, command).not.toBe('recursive Remove-Item');
    },
  );

  it('git rm -r x is still a recursive delete', () => {
    const [classification, description] = matched('git rm -r x');
    expect(classification).toBe('dangerous');
    // `git rm` reaches the PowerShell-alias rule first (`rm` is one of its names), and
    // `isGitRmCachedOnly` is what keeps the --cached forms out of all three rules.
    expect(description).toBe('recursive Remove-Item');
  });
});

/**
 * `docs/plans/APPROVAL_EASE_PLAN.md` items 2-4: plain `git branch -d` is no
 * longer dangerous (git's own unmerged-branch guard refuses it), and `git rebase`
 * is a dangerous rule Clanker may answer — dangerous WITHOUT `gateKind`, the one
 * deny-list entry built that way.
 */
describe('git branch deletes: only the force spellings are dangerous', () => {
  const BRANCH_FORCE = 'git branch -D force-deletes a branch';

  it.each([
    'git branch -d topic',
    'git branch --delete topic',
    'git -C repo branch --delete topic',
    // `--` ends the flags, so a branch name that begins with a dash is a name,
    // not a flag: this is still the plain, git-guarded delete.
    'git branch -d -- -topic',
  ])('%s is not destructive: git refuses an unmerged branch by itself', (command) => {
    const [classification, description] = matched(command);
    expect(classification, command).not.toBe('dangerous');
    expect(description, command).not.toBe(BRANCH_FORCE);
  });

  it.each([
    'git branch -D topic',
    'git branch --delete --force topic',
    'git branch --force --delete topic',
    'git branch -d -f topic',
    'git branch -f -d topic',
    'git branch -df topic',
    'git branch -fd topic',
    // A cluster carrying `D` in any position forces the delete.
    'git branch -qD topic',
    'git branch -Dq topic',
  ])('%s stays dangerous', (command) => {
    const [classification, description] = matched(command);
    expect(classification, command).toBe('dangerous');
    expect(description, command).toBe(BRANCH_FORCE);
  });

  it('carries the deny-list stop like every other carded rule', () => {
    const rule = getBuiltinDenyList().find((candidate) => candidate.description === BRANCH_FORCE);
    expect(rule?.class).toBe('dangerous');
    expect(rule?.gateKind).toBe('denyList');
  });
});

describe('git rebase is dangerous without the deny-list stop', () => {
  const REBASE = 'git rebase rewrites history';

  it('is the one dangerous entry that carries no `gateKind`', () => {
    const rule = getBuiltinDenyList().find((candidate) => candidate.description === REBASE);
    expect(rule?.class).toBe('dangerous');
    expect(rule?.gateKind).toBeUndefined();
    expect(rule?.clankerRedirect).toBeUndefined();
    expect(rule?.clankerRefuse).toBeUndefined();
  });

  it.each(['git rebase main', 'git rebase --skip', 'git -C x rebase main', 'git rebase -i'])(
    '%s still matches it as dangerous',
    (command) => {
      const [classification, description] = matched(command);
      expect(classification, command).toBe('dangerous');
      expect(description, command).toBe(REBASE);
    },
  );

  it.each(['git rebase --continue', 'git rebase --abort'])(
    '%s keeps finishing behaviour: no rule at all',
    (command) => {
      const [classification, description] = matched(command);
      expect(classification, command).toBe('normal');
      expect(description, command).not.toBe(REBASE);
    },
  );
});

describe('a compound rebase keeps the deny-list verdict in both orders (AC4b)', () => {
  const check = { cwd: 'N:/ws/project', platform: 'win32' as const, home: 'C:/Users/tester' };

  it.each([
    'git rebase main && git push origin main',
    'git push origin main && git rebase main',
    'git rebase main && git reset --hard HEAD~1',
  ])('%s keeps the deny-list verdict and reads no key', (command) => {
    const result = classifyShellCommand(command, 'bash', check);
    expect(result.classification, command).toBe('dangerous');
    // The equal-precedence tie breaks in favour of the rule with a `gateKind`, so
    // Clanker does not answer the pair and the push half cannot sneak past it.
    expect(result.rule?.gateKind, command).toBe('denyList');
    expect(result.rule?.description, command).not.toBe('git rebase rewrites history');
    // Every dangerous rule counts as a stop, so the stored `gitpush:` key a lone
    // push would read is void here: a rule for it would answer stops it never
    // named (the rebase).
    expect(result.approvalKey, command).toBeUndefined();
  });

  it('keeps the `gitpush:` key when the push is the only deny-list stop', () => {
    expect(classifyShellCommand('git push origin main', 'bash', check).approvalKey).toBe(
      'gitpush:branch:origin/main',
    );
  });
});
