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
  commandOpensSubstitution,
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

  it('reads a quoted pattern that ends in a paren, with no substitution in the command (BL-073)', () => {
    // Three reads the guard refused as writes to Forge's own files. The
    // tokeniser strips quotes before this pass runs, so `"(a-b)"` arrives as
    // `(a-b)` and looked like the close of a `$( … )`, which turned the rest of
    // the statement into a command.
    expect(judged('rg -o "(a-b)" ~/.forge/sessions').classification).toBe('read_only');
    expect(judged('grep -c "foo(bar)" ~/.forge/policy.yaml').classification).toBe('read_only');
    // With a real substitution in the command the close pass still runs, so the
    // write after it stays refused — the case `da2d28bc` reverted a fix for.
    expect(
      judged(
        'for f in a; do F=$(ls ~/.forge/sessions/ | grep "(") touch ~/.forge/policy.yaml; done',
      ).classification,
    ).toBe('refused');
  });

  it('still refuses the write when bash joins the $ across a line continuation (BL-073)', () => {
    // Bash strips `\<newline>` before it parses, so this opens a substitution the
    // command text never contains. A check that looked only for the two
    // characters side by side would read the command's `)` as an ordinary paren
    // and let the write to the policy file through as a read.
    const command = 'F=$\\\n(ls ~/.forge/sessions/ | grep "(") touch ~/.forge/policy.yaml';
    expect(judged(command).classification).toBe('refused');
  });

  it('still refuses a write that follows a process substitution (BL-073)', () => {
    // `< <( … )` and `> >( … )` are process substitutions: bash runs the command
    // after them. The tokeniser splits at `|`, so the stage arrives as
    // `grep y) touch …` and needs the same close pass as `$( … )` — a check that
    // looked only for `$(` would read the write as part of a read-only grep.
    expect(
      judged('< <(ls ~/.forge/sessions/ | grep y) touch ~/.forge/policy.yaml').classification,
    ).toBe('refused');
    expect(
      judged('> >(ls ~/.forge/sessions/ | grep y) touch ~/.forge/policy.yaml').classification,
    ).toBe('refused');
  });

  it('still refuses a write that follows a case pattern (BL-073)', () => {
    // `case ls in a | ls ) touch …;; esac` matches and runs the write. Split at
    // `|`, the statement is `ls ) touch …`: the `)` closes the case pattern, not
    // a substitution, and only the close pass judges what follows it.
    expect(judged('case ls in a | ls ) touch ~/.forge/policy.yaml;; esac').classification).toBe(
      'refused',
    );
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
    expect(
      closedSubstitutionRemainder(['grep', 'x)', 'touch', '~/.forge/policy.yaml'], true),
    ).toEqual([
      ['grep', 'x'],
      ['touch', '~/.forge/policy.yaml'],
    ]);
    // Nothing followed the close: the statement is the substitution's last stage.
    expect(closedSubstitutionRemainder(['grep', 'x)'], true)).toEqual([['grep', 'x'], []]);
    // A pattern that merely ends in a quote is an argument, not a close.
    expect(closedSubstitutionRemainder(['grep', '-i', "'x)'", 'file'], true)).toBeUndefined();
    expect(closedSubstitutionRemainder(['ls', '-la'], true)).toBeUndefined();
  });

  it('never reads a close when the command opened no substitution (BL-073)', () => {
    // `rg -o "(a-b)" ~/.forge/sessions` reaches this pass as
    // `rg -o (a-b) ~/.forge/sessions`: the tokeniser stripped the quotes, so the
    // token looks exactly like the close of a `$( … )`, and the read was refused
    // as a write to Forge's own files. Only the raw command knows that no `$( `
    // was ever opened, and `shellPolicy.ts` is the one place that has it.
    expect(
      closedSubstitutionRemainder(['rg', '-o', '(a-b)', '~/.forge/sessions'], false),
    ).toBeUndefined();
    // The same tokens with the fact that a substitution WAS opened are split, so
    // a command after the close is still judged as a command.
    expect(closedSubstitutionRemainder(['rg', '-o', '(a-b)', '~/.forge/sessions'], true)).toEqual([
      ['rg', '-o', '(a-b'],
      ['~/.forge/sessions'],
    ]);
  });

  it('answers whether the command opened a substitution at all (BL-073)', () => {
    expect(commandOpensSubstitution('rg -o "(a-b)" ~/.forge/sessions')).toBe(false);
    expect(commandOpensSubstitution('F=$(ls ~/.forge/sessions/)')).toBe(true);
    // Bash strips `\<newline>` before it parses, so the `$` and the `(` of a real
    // substitution are not adjacent in the text.
    expect(commandOpensSubstitution('F=$\\\n(ls x) touch y')).toBe(true);
    // A backtick closes with a backtick, never a `)`, so it is not this question.
    expect(commandOpensSubstitution('rg -o "`b`(c)" ~/.forge/sessions')).toBe(false);
    // A process substitution and a case pattern both leave an unquoted `)` that
    // closes a grammar unit, so the close pass must still run on them.
    expect(commandOpensSubstitution('< <(ls x | grep y) touch y')).toBe(true);
    expect(commandOpensSubstitution('case ls in a | ls ) touch y;; esac')).toBe(true);
    // A `)` inside quotes, or escaped by a backslash, is data and never a closer.
    expect(commandOpensSubstitution("rg -o '\\)(a' file")).toBe(false);
    expect(commandOpensSubstitution("rg -o $'(a-b)' ~/.forge/sessions")).toBe(false);
    // A quote that never closes hides everything after it, so the answer is the
    // fail-closed side: the close pass runs.
    expect(commandOpensSubstitution('rg -o "(a-b)" ~/.forge/sessions # don\'t')).toBe(true);
    expect(commandOpensSubstitution("echo 'unclosed ) tail")).toBe(true);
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
    expect(judgedBashStatement(['ls', '-la'], () => true, true)).toBeUndefined();
  });
});
