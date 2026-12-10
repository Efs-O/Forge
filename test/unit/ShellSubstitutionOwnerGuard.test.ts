/**
 * Report §21.1 items 2 and 3.
 *
 * Item 2 is the exact command from `docs/FORGE_TOOL_BUGS.md`: a `for` loop with
 * an assignment whose value is a command substitution over `~/.forge/sessions/`.
 * The tokeniser keeps neither `$( … )` nor the loop as a unit — it splits at
 * `|` too, so the guard saw a statement `do F=$(ls ~/.forge/sessions/` whose
 * program was `do`, and judged the folder as a write destination.
 *
 * Item 3 is the exit-134 note: the captured output must survive and say it is
 * partial.
 */
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { ownerOnlySetFor } from '../../src/tools/ownerPaths';
import {
  closedSubstitutionRemainder,
  judgedBashStatement,
  loopMarkerStatement,
  substitutedPipelineTokens,
} from '../../src/tools/shellCommandSubstitution';
import { classifyShellCommand } from '../../src/tools/shellPolicy';
import type { ShellSecretCheck } from '../../src/tools/shellPolicy';

const HOME = path.join(os.homedir(), 'forge-owner-guard-fixture-home');
const WORKSPACE = 'N:/Apps/Forge';
const set = ownerOnlySetFor({
  configPath: path.join(HOME, '.forge', 'config.yaml'),
  workspaceRoot: WORKSPACE,
  home: HOME,
  platform: 'win32',
});
const check: ShellSecretCheck = {
  ownerOnly: set.roots,
  home: HOME,
  platform: 'win32',
  cwd: WORKSPACE,
  readScript: () => '',
};
const judged = (command: string) => classifyShellCommand(command, 'bash', check);

describe('a for loop over Forge own files', () => {
  it('passes the exact read-only forensic command the guard used to refuse', () => {
    const command =
      'for pair in "1ffa4944:" "65fe80e8:agentReplyBatch"; do ' +
      'F=$(ls ~/.forge/sessions/ | grep -i "^$c"); grep -c -i "$pat" ~/.forge/sessions/$F; done';
    expect(judged(command).classification).not.toBe('refused');
  });

  it('passes the verbatim command from the log, which is longer than that', () => {
    // Taken word for word from `~/.forge/sessions/93df19a9-*.jsonl`: the shape
    // that got refused. The shortened form above is a reproduction, and a fix
    // that only satisfied it would still refuse this one (multi-line body, an
    // `if … then … else … fi`, `2>/dev/null`, a `grep -o` pattern holding
    // braces and escaped quotes).
    const verbatim = `for pair in "1ffa4944:" "65fe80e8:agentReplyBatch" "c0e73c85:CODING_TIPS" "f7fdf4dc:DesktopRefreshWrite"; do
  c=\${pair%%:*}; pat=\${pair#*:}
  F=$(ls ~/.forge/sessions/ | grep -i "^$c")
  echo "=== chat $c pattern '$pat' ==="
  if [ -z "$pat" ]; then
    grep -o '"name":"edit_file","input":{[^}]\\{0,160\\}' ~/.forge/sessions/$F 2>/dev/null | head -3
    grep -o 'call_f642b1d446a0439[^"]*' ~/.forge/sessions/$F | head -2
  else
    grep -c -i "$pat" ~/.forge/sessions/$F
    grep -o -i "\\"name\\":\\"[a-z_]*\\",\\"input\\":{\\"file_path\\":\\"[^\\"]*$pat" ~/.forge/sessions/$F 2>/dev/null | head -4
  fi
done`;
    expect(judged(verbatim).classification).not.toBe('refused');
  });

  it('passes a loop whose body only reads', () => {
    expect(judged('for f in a b; do ls ~/.forge/sessions/; done').classification).not.toBe(
      'refused',
    );
  });

  it('still refuses a loop whose body writes onto Forge own files', () => {
    expect(judged('for f in a; do echo x > ~/.forge/policy.yaml; done').classification).toBe(
      'refused',
    );
  });

  it('still refuses a command after the closing paren, which is not an argument', () => {
    // The tokeniser leaves `touch` after the `)`, so a pass that treated the
    // tail as arguments to the substitution would approve this write.
    expect(
      judged('for f in a; do F=$(ls ~/.forge/sessions/) touch ~/.forge/policy.yaml; done')
        .classification,
    ).toBe('refused');
  });

  it('still refuses a write after a pipeline that closes the substitution', () => {
    // The tokeniser splits at `|`, so the closing stage arrives on its own:
    // `grep x) touch ~/.forge/policy.yaml`. Its program is `grep`, which is
    // read-only, so only a pass that knows the `)` ends the substitution can
    // see that `touch` is a command and not an argument to `grep`.
    expect(
      judged('for f in a; do F=$(ls ~/.forge/sessions/ | grep x) touch ~/.forge/policy.yaml; done')
        .classification,
    ).toBe('refused');
    expect(
      judged('for f in a; do F=$(ls ~/.forge/sessions/ | grep x) rm ~/.forge/policy.yaml; done')
        .classification,
    ).toBe('refused');
    expect(
      judged('F=$(ls ~/.forge/sessions/ | grep x) touch ~/.forge/policy.yaml').classification,
    ).toBe('refused');
  });

  it('still refuses the write that follows a closing stage, outside any loop', () => {
    expect(
      judged('F=$(ls ~/.forge/sessions/ | grep x); touch ~/.forge/policy.yaml').classification,
    ).toBe('refused');
  });

  it('still refuses a substitution that writes, closed or not', () => {
    expect(judged('F=$(touch ~/.forge/sessions/x)').classification).toBe('refused');
    expect(judged('for f in a; do F=$(touch ~/.forge/sessions/x); done').classification).toBe(
      'refused',
    );
  });

  it('still refuses the write that follows the substitution', () => {
    expect(judged('F=$(ls ~/.forge/sessions/) echo x > ~/.forge/policy.yaml').classification).toBe(
      'refused',
    );
  });

  it('leaves a substitution of a read alone', () => {
    expect(judged('F=$(ls ~/.forge/sessions/) echo $F').classification).not.toBe('refused');
  });
});

/** The check the two refused reads arrived on: the owner's real home, spelled
 *  the way Git Bash spells a Windows path. Fixed strings rather than
 *  `os.homedir()`, and `platform: 'win32'` rather than the host's, so Ubuntu and
 *  macOS CI judge the same text this PC judged. */
const msysCheck: ShellSecretCheck = {
  ownerOnly: ['C:/Users/efso office/.forge'],
  home: 'C:/Users/efso office',
  platform: 'win32',
};
const judgedMsys = (command: string) => classifyShellCommand(command, 'bash', msysCheck);

describe('a quoted ")" in a regular expression is not the close of a $( … )', () => {
  // Both reads below are word for word from chat b6a50804 (2026-12-11). The
  // tokeniser keeps no quotes, so `rg`'s pattern reaches this pass as
  // `icacls[^"]{0,120}(deny|DE\))` — a token ending in `)` that is one balanced
  // unit of its own. A check that only asks "does this token end in `)`" reads it
  // as the close of a `$( … )` that was never opened, splits the read in two, and
  // hands the sessions folder over as if it were the program: the refusal then
  // said Forge "refuses to change" a file the command only read.
  it('allows the two reads the guard refused, word for word', () => {
    expect(
      judgedMsys(
        String.raw`cd "/c/Users/efso office/.forge/sessions" && rg -n "icacls[^\"]{0,120}(deny|DE\))" . 2>/dev/null | head -20`,
      ).classification,
    ).not.toBe('refused');
    expect(
      judgedMsys(
        String.raw`rg -n "icacls[^\"]{0,140}(deny|DENY)" "/c/Users/efso office/.forge/sessions" --no-line-number -l 2>/dev/null | head`,
      ).classification,
    ).not.toBe('refused');
  });

  it('allows a pattern whose own parens balance, with nothing else in the line', () => {
    expect(
      judgedMsys(String.raw`rg -o "(a|b)" "/c/Users/efso office/.forge/sessions"`).classification,
    ).not.toBe('refused');
    expect(
      judgedMsys(String.raw`grep -E 'x(y)' "/c/Users/efso office/.forge/sessions/a.jsonl"`)
        .classification,
    ).not.toBe('refused');
  });

  it('allows a balanced pattern inside a substitution, whose | is pattern data too', () => {
    // The same pattern reaching a substitution: `substitutedPipelineTokens` split
    // the body on every `|`, so `(a|b)` cut the stage in half and `b)` became the
    // next stage's program.
    expect(
      judgedMsys('for f in a; do F=$(rg -o "(a|b)" "/c/Users/efso office/.forge/sessions"); done')
        .classification,
    ).not.toBe('refused');
    expect(
      judgedMsys('F=$(rg -o "(a|b)" "/c/Users/efso office/.forge/sessions")').classification,
    ).not.toBe('refused');
  });

  it('still refuses the write a real close lets through', () => {
    expect(
      judgedMsys(
        'for f in a; do F=$(ls "/c/Users/efso office/.forge" | grep x) touch "/c/Users/efso office/.forge/policy.yaml"; done',
      ).classification,
    ).toBe('refused');
  });

  it('still refuses the writes this fix must not open', () => {
    expect(
      judged('F=$(ls ~/.forge/sessions | grep x) touch ~/.forge/policy.yaml').classification,
    ).toBe('refused');
    expect(
      judged('for f in a; do F=$(ls ~/.forge | grep x) touch ~/.forge/policy.yaml; done')
        .classification,
    ).toBe('refused');
    expect(judged('cd ~/.forge && rm x').classification).toBe('refused');
  });
});

describe('the shapes the tokeniser does not keep as units', () => {
  it('splits the stages of a tokenised substitution', () => {
    expect(
      substitutedPipelineTokens(['F=$(ls', '~/.forge/sessions/', '|', 'grep', '-i', 'x)']),
    ).toEqual([
      ['ls', '~/.forge/sessions/'],
      ['grep', '-i', 'x'],
    ]);
  });

  it('judges an unclosed substitution, whose rest is later statements', () => {
    expect(substitutedPipelineTokens(['F=$(ls', '~/.forge/sessions/'])).toEqual([
      ['ls', '~/.forge/sessions/'],
    ]);
  });

  it('separates the stage that closes a substitution from the command after it', () => {
    expect(closedSubstitutionRemainder(['grep', 'x)', 'touch', '~/.forge/policy.yaml'])).toEqual([
      ['grep', 'x'],
      ['touch', '~/.forge/policy.yaml'],
    ]);
    // Nothing followed the close: the statement is the substitution's last stage.
    expect(closedSubstitutionRemainder(['grep', 'x)'])).toEqual([['grep', 'x'], []]);
    // A pattern whose own parens balance is one unit of its own, not a close.
    // This line used to hold the token `'x)'`, which carries quote characters
    // the real tokeniser never emits — it pinned a shape that cannot reach the
    // pass, and hid the one that does.
    expect(closedSubstitutionRemainder(['grep', '-E', 'x(y)', 'file'])).toBeUndefined();
    expect(closedSubstitutionRemainder(['ls', '-la'])).toBeUndefined();
  });

  it('does not take a balanced pattern, or its |, for the close of a substitution', () => {
    expect(substitutedPipelineTokens(['F=$(rg', '-o', '(a|b)', 'dir)'])).toEqual([
      ['rg', '-o', '(a|b)', 'dir'],
    ]);
  });

  it('refuses to judge a nested substitution or a backtick', () => {
    expect(substitutedPipelineTokens(['F=$(ls', '$(pwd)', ')'])).toBeUndefined();
    expect(substitutedPipelineTokens(['F=$(ls', '`pwd`', ')'])).toBeUndefined();
  });

  it('hands a do statement back for judging, and accepts a bare done', () => {
    expect(loopMarkerStatement(['do', 'ls', 'x'], (tokens) => tokens[0] === 'ls')).toBe(true);
    expect(loopMarkerStatement(['do', 'rm', 'x'], () => false)).toBe(false);
    expect(loopMarkerStatement(['done'], () => false)).toBe(true);
    expect(loopMarkerStatement(['ls', '-la'], () => true)).toBeUndefined();
  });

  it('returns undefined for a plain command, so the caller judges it', () => {
    expect(judgedBashStatement(['ls', '-la'], () => true)).toBeUndefined();
  });
});
