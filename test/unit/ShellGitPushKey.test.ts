import { describe, expect, it } from 'vitest';
import { gitPushKeysFor } from '../../src/tools/shellGitPushKey';

/**
 * The plain-push key reader (`docs/plans/CLANKER_PUSH_CARD_PLAN.md` Phase 2,
 * acceptance criterion 4): one key per remote ref a plain push names, and no key
 * — plain card — for every shape whose targets cannot be read out of the command.
 *
 * The rows are handed to the reader as the whole command in one token array. The
 * production scanner splits a line into statements first (`parseCommand`), so a
 * compound line never arrives whole; a whole-array row still pins the reader's own
 * contract, because the first `git` decides what a push is and nothing past it is
 * read.
 */
function tokens(command: string): readonly string[] {
  return (command.match(/"[^"]*"|'[^']*'|\S+/gu) ?? []).map((token) =>
    token.replace(/^["']|["']$/gu, ''),
  );
}

describe('the push key names one target per refspec', () => {
  it.each([
    ['git push origin main', ['gitpush:branch:origin/main']],
    // `HEAD:main` names the destination `main`, so the symbol on the left is fine.
    ['git push origin HEAD:main', ['gitpush:branch:origin/main']],
    ['git push origin main:refs/heads/main', ['gitpush:branch:origin/main']],
    ['git push -u origin main', ['gitpush:branch:origin/main']],
    ['git -C repo push origin main', ['gitpush:branch:origin/main']],
    ['git push origin v0.17.277', ['gitpush:tag:origin/v0.17.277']],
    ['git push origin refs/tags/v1', ['gitpush:tag:origin/v1']],
    // Fix round 2, Low 2: the bare-name heuristic is deliberate. `v2` reads as a
    // tag — if it is really a branch named v2, it gets the chat-only button, the
    // safe direction. `release-1` reads as a branch; it does not match
    // publish.yml's `v*.*.*`, and the key still matches that exact ref only.
    ['git push origin v2', ['gitpush:tag:origin/v2']],
    ['git push origin release-1', ['gitpush:branch:origin/release-1']],
    [
      'git push origin main v0.17.277',
      ['gitpush:branch:origin/main', 'gitpush:tag:origin/v0.17.277'],
    ],
  ])('%s → %j', (command, expected) => {
    expect(gitPushKeysFor(tokens(command)), command).toEqual(expected);
  });
});

describe('the shapes with no keyable target get no key', () => {
  it.each([
    // No explicit remote, or no refspec: there is no target to name.
    'git push',
    'git push origin',
    // Flags whose pushes do not go one refspec at a time.
    'git push --tags',
    'git push --follow-tags origin main',
    'git push --all origin',
    // The force family keeps its own rule and no key.
    'git push --force origin main',
    'git push -f origin main',
    'git push origin +main',
    'git push --mirror',
    'git push --delete origin old-branch',
    // Fix round 2, Low 1: a bare `HEAD` or `@` destination names no fixed ref —
    // it pushes whatever branch HEAD points at — so the whole push stays plain.
    // Case-sensitive as git is: `refs/heads/HEAD` above the check is a real branch.
    'git push origin HEAD',
    'git push origin @',
    'git push origin main:HEAD',
    // Compound and nested: the first `git` is not a push, and a nested shell is
    // folded elsewhere, so the scan never counts these as a keyed statement.
    'git fetch && git push origin main',
    'bash -c "git push origin main"',
    // An alias hides the subcommand from both the rule and the reader.
    'git -c alias.p=push p',
  ])('%s → no key', (command) => {
    expect(gitPushKeysFor(tokens(command)), command).toBeUndefined();
  });
});
