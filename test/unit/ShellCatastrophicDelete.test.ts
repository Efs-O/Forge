import { describe, expect, it } from 'vitest';
import { getBuiltinDenyList } from '../../src/tools/DenyList';
import { classifyShellCommand } from '../../src/tools/shellPolicy';
import {
  isCatastrophicRecursiveDelete,
  movesOrDeletesGitMetadata,
} from '../../src/tools/shellCatastrophicRules';

/**
 * The two outright refusals of `src/tools/shellCatastrophicRules.ts`.
 *
 * The 2026-12-11 incident they exist for: `cd .forge/tmp/missing; rm -rf .git`
 * with no `set -e`. The `cd` failed, so the `rm` ran in the live repository and
 * deleted its `.git` — after the owner had clicked the card for a command whose
 * working folder they could not see. Both shapes are therefore refused with no
 * card in any mode, and both run ahead of the dangerous recursive-delete rules,
 * which is what they would otherwise stop at.
 *
 * Every case below is asserted through `classifyShellCommand`, the route the gate
 * actually takes, and the "must still allow" half of each rule is asserted at the
 * class the call has to keep: a read stays a read, a named subfolder stays a
 * dangerous rule with its card, and only the two shapes above come back refused.
 */

const GIT_METADATA = 'git metadata delete/move';
const CATASTROPHIC = 'catastrophic recursive delete';

function refusedBy(command: string, shell: 'bash' | 'pwsh', rule: string): void {
  const result = classifyShellCommand(command, shell);
  expect(result.classification, command).toBe('refused');
  expect(result.rule?.description, command).toBe(rule);
  expect(result.rule?.gateKind, command).toBe('denyList');
}

describe('a delete or move aimed at a .git directory is refused', () => {
  const refusedCases: Array<[string, 'bash' | 'pwsh']> = [
    ['rm -rf .git', 'bash'],
    ['rm -rf ./.git', 'bash'],
    ['rm -rf foo/.git', 'bash'],
    ['rm -rf .git/HEAD', 'bash'],
    ['rm -rf .git/objects/pack', 'bash'],
    // The segment still names the folder even when the rest of the path walks away
    // from it: this deletes a tree whose path runs through a `.git`.
    ['rm -rf .git/../../build', 'bash'],
    ['rm -rf .GIT', 'bash'],
    ['rm -rf .Git', 'bash'],
    ['rm -rf ".git"', 'bash'],
    ["rm -rf '.git'", 'bash'],
    ['rm -rf /c/repo/.git', 'bash'],
    ['rm -rf "$PWD/.git"', 'bash'],
    ['sudo rm -rf .git', 'bash'],
    ['cd .forge/tmp/missing; rm -rf .git', 'bash'],
    ['mv .git /tmp/backup', 'bash'],
    ['mv .git .git-old', 'bash'],
    ['mv ./foo/.git ./backup/.git', 'bash'],
    // The same shape in PowerShell and cmd, where the separator is a backslash.
    ['Remove-Item -Recurse .git', 'pwsh'],
    ['ri -r .git', 'pwsh'],
    ['del /s /q .git', 'pwsh'],
    ['rd /s /q .git', 'pwsh'],
    ['rmdir /s .git', 'pwsh'],
    ['move .git \\tmp\\backup', 'pwsh'],
    ['Remove-Item -Recurse D:\\REPO\\.GIT', 'pwsh'],
    ['Remove-Item -Recurse "D:\\repo\\.git\\index"', 'pwsh'],
  ];

  it.each(refusedCases)('%s → refused (%s)', (command, shell) => {
    refusedBy(command, shell, GIT_METADATA);
  });

  it('reads of .git, and every ordinary git subcommand, stay allowed', () => {
    const stillAllowed: Array<[string, 'bash', string]> = [
      ['cat .git/HEAD', 'bash', 'read_only'],
      ['ls .git', 'bash', 'read_only'],
      ['ls -la ./.git', 'bash', 'read_only'],
      ['rg pattern .git', 'bash', 'read_only'],
      ['grep -r ref .git/refs', 'bash', 'read_only'],
      ['git status', 'bash', 'read_only'],
      ['git diff --stat', 'bash', 'read_only'],
      ['git --git-dir=.git status', 'bash', 'read_only'],
      ['git add src/a.ts', 'bash', 'normal'],
      ['git mv a.ts b.ts', 'bash', 'normal'],
      ['git rm --cached scripts/lab', 'bash', 'normal'],
      ['git rm -rf --cached scripts/lab', 'bash', 'normal'],
    ];
    for (const [command, shell, expected] of stillAllowed)
      expect(classifyShellCommand(command, shell).classification, command).toBe(expected);
    // `git add .` left this table when `HOOKS_AND_AUTO_CI_HOLD_PLAN.md` §1B made bulk
    // staging a refusal of its own. It is refused, and still not by this rule.
    const bulkAdd = classifyShellCommand('git add .', 'bash');
    expect(bulkAdd.classification).toBe('refused');
    expect(bulkAdd.rule?.description).not.toBe(GIT_METADATA);
  });

  it('does not read .gitignore, .gitattributes, .githooks, .github or my.git.bak as one', () => {
    const notTheFolder: Array<[string, string]> = [
      ['rm -rf .gitignore', 'dangerous'],
      ['rm -rf .gitattributes', 'dangerous'],
      ['rm -rf .githooks', 'dangerous'],
      ['rm -rf .github', 'dangerous'],
      ['rm -rf my.git.bak', 'dangerous'],
      ['rm -rf src/.github/workflows', 'dangerous'],
    ];
    for (const [command, expected] of notTheFolder) {
      const result = classifyShellCommand(command, 'bash');
      expect(result.classification, command).toBe(expected);
      // The five dotfile names are the ordinary recursive delete, not this rule.
      if (expected === 'dangerous')
        expect(result.rule?.description, command).not.toBe(GIT_METADATA);
    }
  });

  it('moves a named file that merely mentions .git in its content', () => {
    expect(classifyShellCommand('mv notes.txt .git-notes.txt', 'bash').classification).toBe(
      'normal',
    );
  });
});

describe('a recursive delete aimed at a root, home, wildcard or current dir is refused', () => {
  const refusedCases: Array<[string, 'bash' | 'pwsh']> = [
    // The folder the command runs in, and the one above it.
    ['rm -rf .', 'bash'],
    ['rm -rf ./', 'bash'],
    ['rm -rf .\\', 'bash'],
    ['rm -rf ..', 'bash'],
    ['rm -rf ../', 'bash'],
    ['rm -rf ..\\', 'bash'],
    // A chain of parents is wider than the parent, so it is refused with it
    // (BL-084): it takes the workspace's parent and every sibling under it.
    ['rm -rf ../..', 'bash'],
    ['rm -rf ../../', 'bash'],
    ['rm -rf ../../*', 'bash'],
    ['rm -rf ../../..', 'bash'],
    // The backslash spelling is PowerShell's: bash would eat the escapes and see a
    // folder literally named `...`.
    ['Remove-Item -Recurse ..\\..', 'pwsh'],
    ['Remove-Item -Recurse ..\\..\\*', 'pwsh'],
    ['rm -r .', 'bash'],
    ['rm --recursive .', 'bash'],
    ['rm -f -r .', 'bash'],
    ['rm -rf -- .', 'bash'],
    // A filesystem root or a drive root, in every spelling the shell takes.
    ['rm -rf /', 'bash'],
    // A lone `\` only reaches the program quoted in bash: unquoted it is a line
    // continuation. PowerShell keeps it literal.
    ["rm -rf '\\'", 'bash'],
    ['rm -rf \\', 'pwsh'],
    ['rm -rf C:', 'bash'],
    ['rm -rf C:\\', 'bash'],
    ['rm -rf C:/', 'bash'],
    ['rm -rf d:/', 'bash'],
    ['rm -rf /c', 'bash'],
    ['rm -rf /c/', 'bash'],
    ['rm -rf /n', 'bash'],
    ['rm -rf /n/', 'bash'],
    ['rm -rf /cygdrive/c', 'bash'],
    ['rm -rf /cygdrive/c/', 'bash'],
    // The home folder.
    ['rm -rf ~', 'bash'],
    ['rm -rf ~/', 'bash'],
    ['rm -rf ~\\', 'bash'],
    ['rm -rf $HOME', 'bash'],
    ['rm -rf ${HOME}', 'bash'],
    ['rm -rf %USERPROFILE%', 'bash'],
    ['rm -rf $env:USERPROFILE', 'pwsh'],
    ['rm -rf $env:HOME', 'pwsh'],
    ['Remove-Item -Recurse $env:USERPROFILE', 'pwsh'],
    // Everything in the folder the command runs in.
    ['rm -rf *', 'bash'],
    ['rm -rf ./*', 'bash'],
    ['rm -rf .\\*', 'bash'],
    ['rm -rf /*', 'bash'],
    ['rm -rf \\*', 'bash'],
    // A wildcard one level up, or under the home folder or a drive root: the same
    // folder as `..`, `~` or `C:`, so the same refusal (BL-082).
    ['rm -rf ../*', 'bash'],
    ['rm -rf ../*/*', 'bash'],
    // Walking back through two wildcards reaches the root, not a named folder.
    ['rm -rf /*/*', 'bash'],
    ['rm -rf ~/*', 'bash'],
    ['rm -rf $HOME/*', 'bash'],
    ['rm -rf ${HOME}/*', 'bash'],
    ['rm -rf C:/*', 'bash'],
    ['rm -rf /c/*', 'bash'],
    ['Remove-Item -Recurse ..\\*', 'pwsh'],
    ['ri -r "$env:USERPROFILE\\*"', 'pwsh'],
    // PowerShell resolves any unambiguous prefix of a parameter name, and
    // `-Recurse` is the only Remove-Item parameter starting with `r`, so the
    // abbreviations reach the same refusal (BL-086).
    ['ri -rec -Force ..\\', 'pwsh'],
    ['ri -re -Force ..\\', 'pwsh'],
    ['ri -recur -Force ..\\', 'pwsh'],
    ['Remove-Item -rec -Force ..\\', 'pwsh'],
    ['Remove-Item -Recurse:$true ..\\', 'pwsh'],
    ['rd /s /q ..\\*', 'pwsh'],
    ['del /s /q ..\\*', 'pwsh'],
    // The same shape under the other shells and behind a wrapper.
    ['Remove-Item -Recurse .', 'pwsh'],
    ['Remove-Item -Recurse ~', 'pwsh'],
    ['ri -r .', 'pwsh'],
    ['rd /s .', 'pwsh'],
    ['rd /s /q .', 'pwsh'],
    ['rmdir /s *', 'pwsh'],
    ['del /s *', 'pwsh'],
    ['sudo rm -rf .', 'bash'],
    ['bash -c "rm -rf ."', 'bash'],
    ['echo $(rm -rf ~)', 'bash'],
  ];

  it.each(refusedCases)('%s → refused (%s)', (command, shell) => {
    refusedBy(command, shell, CATASTROPHIC);
  });

  it('keeps a named subdirectory on the ordinary recursive-delete gate', () => {
    const stillDangerous = [
      'rm -rf build',
      'rm -rf dist',
      'rm -rf ./tmp-fmt',
      'rm -rf .forge/tmp/probe',
      'rm -rf .forge/tmp/*',
      'rm -rf node_modules',
      'rm -rf ~/x',
      'rm -rf ~/.cache/build',
      'rm -rf /c/x',
      'rm -rf D:/build',
      'rm -rf /forge-shape-probe',
      'rm -rf x',
      'rm -r build',
      // A wildcard under a folder the command named stays a card: stripping it
      // leaves `build`, `D:/a` or `../build`, none of which is wide (BL-082).
      'rm -rf build/*',
      'rm -rf D:/a/*',
      'rm -rf ../build/*',
      'rm -rf ..hidden/*',
      'rm -rf ~/Downloads/*',
    ];
    for (const command of stillDangerous) {
      const result = classifyShellCommand(command, 'bash');
      expect(result.classification, command).toBe('dangerous');
      expect(result.rule?.description, command).not.toBe(CATASTROPHIC);
    }
    for (const command of [
      'rd /s /q build',
      'Remove-Item -Recurse build',
      'del /s notes.txt',
      'rd /s /q build\\*',
      'Remove-Item -Recurse build\\*',
      // The abbreviations on a named folder reach the ordinary card, not a refusal.
      'ri -rec -Force build',
      'Remove-Item -rec -Force .forge/tmp/x',
    ]) {
      const result = classifyShellCommand(command, 'pwsh');
      expect(result.classification, command).toBe('dangerous');
      expect(result.rule?.description, command).not.toBe(CATASTROPHIC);
    }
  });

  it('does not read a -Recurse whose value says false as recursion', () => {
    // `-recurse:$false` is PowerShell for "do not recurse", so the same target the
    // abbreviations above reach the refusal for stays out of it.
    expect(
      classifyShellCommand('Remove-Item -Recurse:$false ..\\', 'pwsh').classification,
    ).not.toBe('refused');
  });

  it('reads nothing of a target that merely sits under a root', () => {
    // `rm` with no recursive switch is not this rule at all.
    expect(classifyShellCommand('rm -f .', 'bash').classification).not.toBe('refused');
    expect(classifyShellCommand('rm build', 'bash').classification).not.toBe('refused');
  });
});

describe('the two refusals run ahead of every dangerous delete rule', () => {
  it('classifies the incident command and its two shapes by the new rules', () => {
    expect(
      classifyShellCommand('cd .forge/tmp/missing; rm -rf .git', 'bash').rule?.description,
    ).toBe(GIT_METADATA);
    expect(classifyShellCommand('rm -rf .git', 'bash').rule?.description).toBe(GIT_METADATA);
    expect(classifyShellCommand('rm -rf .', 'bash').rule?.description).toBe(CATASTROPHIC);
  });

  it('carries the deny-list shape a refused rule must have, and no approval key', () => {
    const rules = getBuiltinDenyList().filter(
      (rule) => rule.description === GIT_METADATA || rule.description === CATASTROPHIC,
    );
    expect(rules.map((rule) => rule.description).sort()).toEqual(
      [CATASTROPHIC, GIT_METADATA].sort(),
    );
    for (const rule of rules) {
      expect(rule.class, rule.description).toBe('refused');
      expect(rule.gateKind, rule.description).toBe('denyList');
      // No card in any mode, so nothing for Clanker to redirect and no key for a
      // later call to be covered by.
      expect(rule.clankerRedirect, rule.description).toBeUndefined();
      expect(rule.keyKind, rule.description).toBeUndefined();
      // Sentence-shaped, so `PolicyRefusalWording`'s "…Use this instead:" seam holds.
      expect(rule.alternative, rule.description).toMatch(/^[A-Z].*\.$/u);
    }
  });

  it('comes before the dangerous recursive-delete rules in the list the scan reads', () => {
    const descriptions = getBuiltinDenyList().map((rule) => rule.description);
    const firstDangerousDelete = descriptions.findIndex(
      (description) => description === 'recursive force delete',
    );
    for (const description of [GIT_METADATA, CATASTROPHIC]) {
      const index = descriptions.indexOf(description);
      expect(index, description).toBeGreaterThan(-1);
      expect(index, description).toBeLessThan(firstDangerousDelete);
    }
  });
});

describe('the predicates themselves, on the tokens the parser hands them', () => {
  it('sees .git only as a whole segment', () => {
    expect(movesOrDeletesGitMetadata(['rm', '-rf', '.git'])).toBe(true);
    expect(movesOrDeletesGitMetadata(['rm', '-rf', 'foo/.git'])).toBe(true);
    expect(movesOrDeletesGitMetadata(['mv', '.git', '/tmp/b'])).toBe(true);
    expect(movesOrDeletesGitMetadata(['rm', '-rf', '.gitignore'])).toBe(false);
    expect(movesOrDeletesGitMetadata(['rm', '-rf', 'my.git.bak'])).toBe(false);
    expect(movesOrDeletesGitMetadata(['cat', '.git/HEAD'])).toBe(false);
    expect(movesOrDeletesGitMetadata(['git', 'rm', '--cached', '.git/x'])).toBe(false);
  });

  it('sees a root target only when the target is the root', () => {
    expect(isCatastrophicRecursiveDelete(['rm', '-rf', '/'])).toBe(true);
    expect(isCatastrophicRecursiveDelete(['rm', '-rf', 'C:\\'])).toBe(true);
    expect(isCatastrophicRecursiveDelete(['rm', '-rf', '~'])).toBe(true);
    expect(isCatastrophicRecursiveDelete(['rm', '-rf', '*'])).toBe(true);
    expect(isCatastrophicRecursiveDelete(['rm', '-rf', 'build'])).toBe(false);
    expect(isCatastrophicRecursiveDelete(['rm', '-rf', '/c/x'])).toBe(false);
    expect(isCatastrophicRecursiveDelete(['rm', '-rf'])).toBe(false);
    expect(isCatastrophicRecursiveDelete(['rm', 'build'])).toBe(false);
  });
});
