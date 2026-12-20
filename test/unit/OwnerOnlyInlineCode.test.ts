import { describe, expect, it } from 'vitest';
import { ownerOnlySetFor, type OwnerOnlySet } from '../../src/tools/ownerPaths';
import { classifyShellCommand } from '../../src/tools/shellPolicy';

/**
 * Lane B of `docs/plans/2026-12-16-surrogate-and-inline-code-guard.md`: the code
 * argument after an interpreter's `-c` (python) or node's code flags is no longer
 * silently skipped — path candidates are extracted from it and judged with the
 * same root check every path token gets, so the live `python -c` one-liner that
 * rewrote `~/.forge/policy.yaml` with no card is refused.
 *
 * The fixture home holds a space, because the live bug's path did
 * (`C:/Users/alice smith/.forge/policy.yaml`): a quoted span must stay ONE
 * candidate and keep its internal spaces. `platform` is passed in rather than
 * read, so these expectations hold on the Linux and macOS runners too.
 */
const HOME = 'C:/Users/alice smith';
const WORKSPACE = 'N:/Apps/Forge';
const set: OwnerOnlySet = ownerOnlySetFor({
  configPath: `${HOME}/AppData/Roaming/Code/User/globalStorage/forge-llm/config.yaml`,
  workspaceRoot: WORKSPACE,
  home: HOME,
  platform: 'win32',
});
const check = {
  ownerOnly: set.roots,
  home: HOME,
  platform: 'win32' as const,
  cwd: WORKSPACE,
};
const judged = (command: string, shell: 'bash' | 'pwsh') =>
  classifyShellCommand(command, shell, check).classification;

/** The exact command from the plan's Background: it rewrote the owner's policy
 *  file with no card and no refusal before Lane B. */
const VERBATIM = `python -c "import io; p=r'C:/Users/alice smith/.forge/policy.yaml'; s=open(p,encoding='utf-8').read(); assert s.count('port: 8093')==1; s=s.replace('port: 8093','port: 8095'); open(p,'w',encoding='utf-8',newline='').write(s); print('patched')"`;

describe('inline interpreter code is judged for Forge own files', () => {
  it('refuses the exact live command, with the edit_file route named', () => {
    const result = classifyShellCommand(VERBATIM, 'bash', check);
    expect(result.classification).toBe('refused');
    expect(result.rule?.gateKind).toBe('ownerGate');
    // The home path holds a space and stays one candidate: the refusal quotes
    // the whole quoted span, not a fragment of it.
    expect(result.rule?.description).toBe(
      "refuses to change Forge's own files (C:/Users/alice smith/.forge/policy.yaml)",
    );
    // `policy.yaml` is the one hit with a sanctioned change route, so the
    // pinned policy rule rides along and names `edit_file`.
    expect(result.rule?.alternative).toContain('edit_file');
    expect(result.rule?.alternative).toContain('read_file');
  });

  it('refuses every home spelling the plan lists', () => {
    for (const [command, supplied] of [
      [`python -c "open('~/.forge/policy.yaml').read()"`, '~/.forge/policy.yaml'],
      [`python -c "open(os.path.expanduser('~/.forge/x')).write('a')"`, '~/.forge/x'],
      [
        `node -e "require('fs').writeFileSync('$HOME/.forge/policy.yaml','x')"`,
        '$HOME/.forge/policy.yaml',
      ],
      [
        `python -c "open(r'C:\\Users\\alice smith\\.forge\\policy.yaml').read()"`,
        'C:\\Users\\alice smith\\.forge\\policy.yaml',
      ],
      [
        `python -c "open('/c/Users/alice smith/.forge/policy.yaml').read()"`,
        '/c/Users/alice smith/.forge/policy.yaml',
      ],
    ] as const) {
      const result = classifyShellCommand(command, 'bash', check);
      expect(result.classification, command).toBe('refused');
      expect(result.rule?.gateKind, command).toBe('ownerGate');
      expect(result.rule?.description, command).toBe(
        `refuses to change Forge's own files (${supplied})`,
      );
    }
  });

  it('refuses attached -c and -e inline code flags', () => {
    for (const command of [
      `python -c"open('~/.forge/policy.yaml','w').write('x')"`,
      `node -e"require('fs').writeFileSync('~/.forge/policy.yaml','x')"`,
      `node --eval="require('fs').writeFileSync('~/.forge/policy.yaml','x')"`,
    ]) {
      const result = classifyShellCommand(command, 'bash', check);
      expect(result.classification, command).toBe('refused');
      expect(result.rule?.gateKind, command).toBe('ownerGate');
    }
  });

  it('refuses a .forge folder spelled as quoted pieces (component fallback)', () => {
    const result = classifyShellCommand(
      `python -c "from pathlib import Path; p=Path.home() / '.forge' / 'policy.yaml'; open(p,'w').write('x')"`,
      'bash',
      check,
    );
    expect(result.classification).toBe('refused');
    expect(result.rule?.gateKind).toBe('ownerGate');
    expect(result.rule?.description).toBe(
      "refuses to change Forge's own files (.forge/policy.yaml)",
    );
    // The pieces are still the policy file, so the edit_file route is named.
    expect(result.rule?.alternative).toContain('edit_file');
  });

  it('keeps every workspace-relative and lookalike path allowed', () => {
    for (const command of [
      // A longer name that merely CONTAINS `.forge` has no `.forge` component.
      `python -c "print(open('notes.forge/policy.yaml').read())"`,
      `python -c "print(open('my.forge.yaml').read())"`,
      `python -c "print(open('C:/data/project.forge/x.txt').read())"`,
      // A workspace path with no `.forge` at all.
      `python -c "open('notes.txt','w').write('x')"`,
      // Workspace-relative `.forge`: resolved against the cwd, judged by the
      // normal root check, so a workspace `.forge/tmp/...` write is not refused.
      `python -c "open('.forge/tmp/x.txt','w').write('x')"`,
    ]) {
      expect(judged(command, 'bash'), command).not.toBe('refused');
    }
  });

  it('refuses a workspace-relative run too, because the pieces fail closed', () => {
    // `Path('.forge') / 'tmp/x.txt'` and `Path.home() / '.forge' / 'policy.yaml'`
    // join to the same shape of text, and the run pass cannot tell a
    // workspace-relative run from a home-anchored one, so it fails closed: this
    // IS refused, while the single bare `'.forge/tmp/x.txt'` string above is not.
    const result = classifyShellCommand(
      `python -c "from pathlib import Path; Path('.forge') / 'tmp/x.txt'"`,
      'bash',
      check,
    );
    expect(result.classification).toBe('refused');
    expect(result.rule?.gateKind).toBe('ownerGate');
    expect(result.rule?.description).toBe("refuses to change Forge's own files (.forge/tmp/x.txt)");
  });

  it('keeps `-m` skipped, so the module position and the path argument behave as today', () => {
    const result = classifyShellCommand('python -m json.tool ~/.forge/policy.yaml', 'bash', check);
    expect(result.classification).toBe('refused');
    expect(result.rule?.description).toBe(
      "refuses to change Forge's own files (~/.forge/policy.yaml)",
    );
    expect(judged('python -m json.tool notes.txt', 'bash')).not.toBe('refused');
  });
});

describe('the nested shells reach inline code through the existing walk', () => {
  it('refuses the nested bash form once, not twice', () => {
    // Written as the tokenizer receives it: the outer `-c` value double-quoted,
    // the inner double quotes backslash-escaped, the inner code single-quoted.
    const command = `bash -c "python -c \\"open(r'~/.forge/policy.yaml','w')\\""`;
    const result = classifyShellCommand(command, 'bash', check);
    expect(result.classification).toBe('refused');
    expect(result.rule?.gateKind).toBe('ownerGate');
    // Pinned to the exact wording: if the refusal fired twice the rule would be
    // a different sentence (the outer `bash` line), and the path would appear
    // twice in it.
    expect(result.rule?.description).toBe(
      "refuses to change Forge's own files (~/.forge/policy.yaml)",
    );
    expect(result.rule?.description.match(/policy\.yaml/gu)).toHaveLength(1);
    expect(result.rule?.alternative).toContain('edit_file');
  });

  it('refuses the nested pwsh form once, not twice', () => {
    const command = `pwsh -Command "python -c \\"open(r'~/.forge/policy.yaml','w')\\""`;
    const result = classifyShellCommand(command, 'pwsh', check);
    expect(result.classification).toBe('refused');
    expect(result.rule?.gateKind).toBe('ownerGate');
    expect(result.rule?.description).toBe(
      "refuses to change Forge's own files (~/.forge/policy.yaml)",
    );
    expect(result.rule?.description.match(/policy\.yaml/gu)).toHaveLength(1);
    expect(result.rule?.alternative).toContain('edit_file');
  });
});
