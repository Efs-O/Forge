import { describe, expect, it } from 'vitest';
import { classifyShellCommand } from '../../src/tools/shellPolicy';

const base = {
  home: 'C:/Users/alice smith',
  platform: 'win32' as const,
  cwd: 'N:/vs code apps/Forge',
};
const owner = ['c:/users/alice smith/.forge'];

describe('assignment-only shell statements', () => {
  const allowed = [
    'ls -t "C:/Users/alice smith/.forge/sessions" | head -3; f=$(ls -t "C:/Users/alice smith/.forge/sessions"/*.jsonl | head -1); echo "FILE: $f"; tail -c 1200 "$f"',
    'f=$(ls -t "C:/Users/alice smith/.forge/sessions"/*.jsonl | head -1)',
    'f=$(ls -t "C:/Users/alice smith/.forge/sessions"/*.jsonl | head -1); tail -c 1200 "$f"',
    'n=$(wc -l < "C:/Users/alice smith/.forge/sessions/x.jsonl")',
    'f=`ls "C:/Users/alice smith/.forge/sessions"`',
    'x=1; y=abc',
  ];

  it.each(allowed)('classifies read-only assignment %s with and without ownerOnly', (command) => {
    expect(classifyShellCommand(command, 'bash', base).classification).toBe('read_only');
    expect(
      classifyShellCommand(command, 'bash', { ...base, ownerOnly: owner }).classification,
    ).toBe('read_only');
  });

  it.each([
    'f=$(ls); echo x > "C:/Users/alice smith/.forge/policy.yaml"',
    'f=$(rm -rf "C:/Users/alice smith/.forge/sessions")',
    'f=$(tee "C:/Users/alice smith/.forge/policy.yaml" < /dev/null)',
    'f=x; rm "C:/Users/alice smith/.forge/jobs/a.json"',
    'f=$(cp a.txt "C:/Users/alice smith/.forge/policy.yaml")',
  ])('still refuses owner-only writes in %s', (command) => {
    expect(
      classifyShellCommand(command, 'bash', { ...base, ownerOnly: owner }).classification,
    ).toBe('refused');
  });

  it('classifies a PowerShell variable assigned from a read-only pipeline as read-only', () => {
    const command =
      '$f = Get-ChildItem "C:/Users/alice smith/.forge/sessions" -Filter *.jsonl | Sort-Object LastWriteTime -Descending | Select-Object -First 1';
    expect(classifyShellCommand(command, 'pwsh', base).classification).toBe('read_only');
    expect(
      classifyShellCommand(command, 'pwsh', { ...base, ownerOnly: owner }).classification,
    ).toBe('read_only');
  });
});

/**
 * Session 58dc2ed2 (2026-12-04) could not read `~/.forge/policy.yaml`'s
 * `LastWriteTime`: every PowerShell spelling of that one read came back
 * "refuses to change Forge's own files". Two classifier shapes were the cause —
 * `$f=Get-Item …`, which the tokenizer hands over as ONE token with no `=` in it,
 * and `(Get-Item …).Prop`, where the parentheses stay glued to their neighbours —
 * so both are pinned here, together with the write spellings that must stay
 * refused and the bash line that wrapped the PowerShell read.
 */
describe('PowerShell assignment and group shapes over owner-only paths', () => {
  it.each([
    "$f=Get-Item -LiteralPath 'C:/Users/alice smith/.forge/policy.yaml'",
    '$f= Get-Item -LiteralPath "C:/Users/alice smith/.forge/policy.yaml"',
    "(Get-Item -LiteralPath 'C:/Users/alice smith/.forge/policy.yaml').LastWriteTime",
    "(Get-Item 'C:/Users/alice smith/.forge/policy.yaml').LastWriteTime.Year",
  ])('classes the read %s as read-only', (command) => {
    expect(
      classifyShellCommand(command, 'pwsh', { ...base, ownerOnly: owner }).classification,
    ).toBe('read_only');
  });

  /**
   * The refused call verbatim. It is `normal`, not `read_only`: the PowerShell
   * inside `-Command "…"` also formats the timestamp with `'mtime={0:…}' -f
   * $f.LastWriteTime`, and that statement's program is the format string, which
   * no table knows — so the line runs without a card instead of being classed as
   * a read.
   */
  it('refuses powershell -Command even for a read of policy.yaml and names read_file', () => {
    const command =
      "powershell -NoProfile -Command \"$f=Get-Item -LiteralPath 'C:\\Users\\alice smith\\.forge\\policy.yaml'; 'mtime={0:yyyy-MM-dd HH:mm:ss.fff}  size={1}' -f $f.LastWriteTime,$f.Length\"";
    const result = classifyShellCommand(command, 'bash', { ...base, ownerOnly: owner });
    expect(result.classification).toBe('refused');
    expect(result.rule?.alternative).toContain('read_file');
  });

  it.each([
    "$f=Set-Content -Path 'C:/Users/alice smith/.forge/policy.yaml' -Value x",
    "$f=Remove-Item 'C:/Users/alice smith/.forge/policy.yaml'",
    "(Remove-Item 'C:/Users/alice smith/.forge/policy.yaml')",
    "(Set-Content 'C:/Users/alice smith/.forge/policy.yaml' x).Length",
    // A method call can write, so the group is not taken off around it.
    "(Get-Item 'C:/Users/alice smith/.forge/policy.yaml').Delete()",
  ])('still refuses the write %s', (command) => {
    expect(
      classifyShellCommand(command, 'pwsh', { ...base, ownerOnly: owner }).classification,
    ).toBe('refused');
  });
});
