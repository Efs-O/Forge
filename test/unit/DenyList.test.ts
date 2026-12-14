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

/** The classification a command earned, and the rule that earned it. */
function matched(command: string, shell: 'bash' | 'pwsh' = 'bash'): [ShellClass, string] {
  const result = classifyShellCommand(command, shell);
  return [result.classification, result.rule?.description ?? ''];
}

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
    // A Clanker chat has nobody at its card, and its alternative is a person's
    // action, so the stop answers itself with a refusal naming the supervisor.
    expect(rule?.clankerRefuse).toBe(true);
    expect(rule?.clankerRedirect).toBeUndefined();
    expect(rule?.alternative).toContain('supervisor');
  });

  it('marks no other deny-list rule as clankerRefuse', () => {
    const refusing = getBuiltinDenyList()
      .filter((rule) => rule.clankerRefuse === true)
      .map((rule) => rule.description);
    expect(refusing).toEqual([PLAIN_PUSH]);
  });
});
