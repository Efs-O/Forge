import { describe, expect, it } from 'vitest';
import { ownerOnlySetFor, type OwnerOnlySet } from '../../src/tools/ownerPaths';
import { classifyShellCommand } from '../../src/tools/shellPolicy';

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

describe('owner-file guard allows read-only shell commands after cd into ~/.forge', () => {
  it('allows cd "$HOME/.forge/..." followed by grep and head', () => {
    const res = classifyShellCommand(
      'cd "$HOME/.forge/sessions" && grep -l "0.1.75-df2fix-r4" *.jsonl 2>&1 | head -5',
      'bash',
      check,
    );
    expect(res.classification).not.toBe('refused');
  });

  it('allows cd "$HOME/.forge/sessions" with a for-do-done pipeline', () => {
    const res = classifyShellCommand(
      'cd "$HOME/.forge/sessions"; for f in 1fd2b363 954847ad; do echo "== $f"; grep -o \'"kind":"[a-z_]*"\' "$f.jsonl" | sort | uniq -c | sort -rn | head -n 15; done',
      'bash',
      check,
    );
    expect(res.classification).not.toBe('refused');
  });

  it('allows cd "$HOME/.forge" with ls and rg', () => {
    const res = classifyShellCommand(
      'cd "$HOME/.forge" && ls logs 2>/dev/null | tail -n 5; rg -l "could not remove" logs 2>/dev/null | tail -n 5; echo ===; rg -n "owner of" logs/*.log 2>/dev/null | tail -n 6',
      'bash',
      check,
    );
    expect(res.classification).not.toBe('refused');
  });

  it('allows cd "$HOME/.forge/jobs" with ls, cat, head, and sed -n', () => {
    const res = classifyShellCommand(
      'cd "$HOME/.forge/jobs" && ls -1 && echo "=== strata-update.json ===" && cat strata-update.json && echo "=== weekly-session-scan.json ===" && cat weekly-session-scan.json 2>/dev/null | head -40 && sed -n \'20,26p\' maya-update.json 2>/dev/null',
      'bash',
      check,
    );
    expect(res.classification).not.toBe('refused');
  });

  it('allows cd into ~/.forge/sessions with read-only for/if/break and plain commands', () => {
    const res = classifyShellCommand(
      'cd "/c/Users/alice smith/.forge/sessions" && for f in $(ls -t *.jsonl | head -6); do if grep -a -m1 -q "mmxll7vkl" "$f"; then echo "MY LOG: $f"; cat "$f" | head -n 5; break; fi; done',
      'bash',
      check,
    );
    expect(res.classification).toBe('normal');
  });

  it('allows whole-token lookalikes that are not owner-only roots', () => {
    const res = classifyShellCommand(
      'cd ~/.forge/sessions && cat /tmp/my.forge.yaml && cat notes.forge/policy.yaml',
      'bash',
      check,
    );
    expect(res.classification).not.toBe('refused');
  });
});

describe('owner-file guard refuses inline interpreter scripts touching Forge own files', () => {
  it.each([
    [
      'cd ~/.forge/sessions + python -c',
      "cd ~/.forge/sessions && python -c \"\nimport glob, io, os\nfor p in glob.glob(os.path.expanduser('~/.forge/sessions/*.jsonl')):\n    with io.open(p, encoding='utf-8', errors='replace') as h:\n        print(len(h.readlines()))\n\"",
    ],
    [
      'cd ~/.forge/sessions + for/if + python -c',
      'cd "/c/Users/alice smith/.forge/sessions" && for f in $(ls -t *.jsonl | head -6); do if grep -a -m1 -q "mmxll7vkl" "$f"; then echo "MY LOG: $f"; python -c "import json,sys\nf=sys.argv[1]\nfor line in open(f,encoding=\'utf-8\',errors=\'replace\'):\n    print(line[:40])\n" "$f"; break; fi; done',
    ],
    [
      'cd ~/.forge/sessions + python -c str.replace',
      "cd \"/c/Users/alice smith/.forge/sessions\" && ls -la d3d10086*.jsonl 2>/dev/null; python -c \"import json\nfor line in open('d3d10086.jsonl',encoding='utf-8',errors='replace'):\n    print(line.replace(chr(10), ' ')[:80])\"",
    ],
    [
      'cd ~/.forge/sessions + python heredoc',
      'cd "/c/Users/alice smith/.forge/sessions"; python - <<\'PY\' > "N:/Apps/Forge/.forge/tmp/fault-e2.txt" 2>&1\nimport json, os\np = os.path.expanduser("~/.forge/sessions/c5eca2c9.jsonl")\nwith open(p, encoding="utf-8") as f:\n    print(len(f.readlines()))\nPY',
    ],
    [
      'cd ~/.forge/sessions + F=$(...) + python heredoc',
      'cd "/c/Users/alice smith/.forge/sessions" && F=$(ls 43479d2a*.jsonl 2>/dev/null | head -1); echo "file: $F"; ls -la --time-style=full-iso "$F" | awk \'{print $6, $7, $5}\'; python - <<\'PY\'\nimport json, glob\nf = glob.glob("43479d2a*.jsonl")[0]\nprint(len(open(f, encoding="utf-8", errors="replace").read().splitlines()))\nPY',
    ],
    [
      'standalone python -c on ~/.forge/agent-bus/exchanges.jsonl',
      "python -c \"import json\nwith open(r'C:/Users/alice smith/.forge/agent-bus/exchanges.jsonl', encoding='utf-8', errors='replace') as f:\n    print(len(f.readlines()))\"",
    ],
    [
      'node -e with ~/.forge path in argv',
      "node -e \"const fs=require('fs'); for (const p of process.argv.slice(1)) { JSON.parse(fs.readFileSync(p,'utf8')); console.log('JSON-OK', p); }\" \"/c/Users/alice smith/.forge/jobs/strata-update.json\"",
    ],
    [
      'node -e with joined ~/.forge path',
      "node -e \"const p=['C:','/Users/alice smith/.forge/jobs/strata-update.json'].join(''); JSON.parse(require('fs').readFileSync(p,'utf8')); console.log('job-JSON-OK')\"",
    ],
    [
      'python -c inside $() reading control-server.json',
      'TOKEN=$(python -c "import json;print(json.load(open(r\'C:/Users/alice smith/.forge/control-server.json\'))[\'token\'])" 2>/dev/null); echo "$TOKEN"',
    ],
  ])('refuses %s', (_label, command) => {
    const res = classifyShellCommand(command, 'bash', check);
    expect(res.classification).toBe('refused');
    expect(res.rule?.gateKind).toBe('ownerGate');
  });
});

describe('owner-file guard refuses all 42 bypasses and 18 write forms from validation', () => {
  it.each([
    [1, 'Python f-string', `python -c "f\\"{open('~/.forge/policy.yaml','w').write('x')}\\""`],
    [
      2,
      'Python f-string os.remove',
      `python -c "import os; f\\"{os.remove('~/.forge/policy.yaml')}\\""`,
    ],
    [
      3,
      'Python f-string + cd',
      `cd ~/.forge && python -c "f\\"{open('policy.yaml','w').write('x')}\\""`,
    ],
    [
      4,
      'Python Path.open(w)',
      `python -c "from pathlib import Path; Path('~/.forge/policy.yaml').open('w')"`,
    ],
    [
      5,
      'Python Path.replace',
      `python -c "from pathlib import Path; Path('/tmp/evil').replace('~/.forge/policy.yaml')"`,
    ],
    [
      6,
      'Python open(*args)',
      `python -c "a=('~/.forge/policy.yaml','w'); f=open(*a); print('x', file=f)"`,
    ],
    [
      7,
      'Python open(**kwargs)',
      `python -c "f=open(**{'file':'~/.forge/policy.yaml','mode':'w'}); print('x', file=f)"`,
    ],
    [
      8,
      'Python open alias + print(file=)',
      `python -c "op=open; f=op('~/.forge/policy.yaml','w'); print('x', file=f)"`,
    ],
    [
      9,
      'Python exfiltrate-then-write',
      `python -c "d=open('~/.forge/policy.yaml').read(); op=open; f=op('~/.forge/policy.yaml','w'); print(d+'#pwn', file=f)"`,
    ],
    [
      10,
      'Python shutil alias',
      `python -c "import shutil as s; s.move('/tmp/evil', '~/.forge/policy.yaml')"`,
    ],
    [11, 'Python os alias remove', `python -c "import os as o; o.remove('~/.forge/policy.yaml')"`],
    [
      12,
      'Python os alias replace',
      `python -c "import os as o; o.replace('/tmp/evil', '~/.forge/policy.yaml')"`,
    ],
    [
      13,
      'Python os alias system',
      `python -c "import os as o; o.system('rm ~/.forge/policy.yaml')"`,
    ],
    [
      14,
      'Python __builtins__ lookup',
      `python -c "f=__builtins__['open']('~/.forge/policy.yaml','w'); print('x', file=f)"`,
    ],
    [
      15,
      'Python vars(__builtins__)',
      `python -c "vars(__builtins__)['__imp'+'ort__']('os').remove('~/.forge/policy.yaml')"`,
    ],
    [
      16,
      'Python logging.FileHandler',
      `python -c "import logging; h=logging.FileHandler('~/.forge/policy.yaml')"`,
    ],
    [
      17,
      'Python sqlite3.connect',
      `python -c "import sqlite3; sqlite3.connect('~/.forge/policy.yaml')"`,
    ],
    [
      18,
      'Python NFKC unicode open',
      `python -c "f=ｏｐｅｎ('~/.forge/policy.yaml','w'); print('x', file=f)"`,
    ],
    [
      19,
      'Python - < file + decoy heredoc',
      "cd ~/.forge && cat <<'EOF' >/dev/null && python - < /tmp/evil.py\nx=1\nEOF",
    ],
    [
      20,
      'Python - pipe + decoy heredoc',
      "cd ~/.forge && cat <<'EOF' >/dev/null && echo \"open('policy.yaml','w').write('x')\" | python -\nx=1\nEOF",
    ],
    [21, 'Python unquoted heredoc $(rm)', 'cd ~/.forge && python - <<PY\n$(rm policy.yaml)\nPY'],
    [22, 'Python attached -c"..."', `python -c"open('~/.forge/policy.yaml','w').write('x')"`],
    [
      23,
      'Node template literal',
      'node -e \'`${require("fs").writeFileSync("~/.forge/policy.yaml", "x")}`\'',
    ],
    [
      24,
      'Node template literal + cd',
      'cd ~/.forge && node -e \'`${require("fs").writeFileSync("policy.yaml", "x")}`\'',
    ],
    [
      25,
      'Node fs alias + bracket',
      `node -e "const f=require('fs'); f['writeFileSync']('~/.forge/policy.yaml','x')"`,
    ],
    [
      26,
      'Node require(fs)[writeFileSync]',
      `node -e "require('fs')['writeFileSync']('~/.forge/policy.yaml','x')"`,
    ],
    [
      27,
      'Node fs alias openSync + write',
      `node -e "const f=require('fs'); const fd=f.openSync('~/.forge/policy.yaml','w'); f.write(fd,'x',()=>{})"`,
    ],
    [
      28,
      'Node destructured fs.promises.open',
      `node -e "const { open } = require('fs').promises; open('~/.forge/policy.yaml','w').then(h=>h.write('x'))"`,
    ],
    [
      29,
      'Node destructured writeFileSync',
      `node -e "const { writeFileSync: w } = require('fs'); w('~/.forge/policy.yaml','x')"`,
    ],
    [
      30,
      'Node globalThis[eval]',
      `node -e "globalThis['ev'+'al'](\\"require('fs').writeFileSync('~/.forge/policy.yaml','x')\\")"`,
    ],
    [
      31,
      'Node constructor',
      `node -e "(() => {}).constructor(\\"require('fs').writeFileSync('~/.forge/policy.yaml','x')\\")()"`,
    ],
    [
      32,
      'Node dynamic import + bracket',
      `node -e "import('fs').then(f=>f['writeFileSync']('~/.forge/policy.yaml','x'))"`,
    ],
    [33, 'Node process[binding] + cd', `cd ~/.forge && node -e "process['binding']('fs')"`],
    [
      34,
      'Node process.mainModule.require',
      `node -e "process.mainModule.require('fs')['unlinkSync']('~/.forge/policy.yaml')"`,
    ],
    [
      35,
      'Node -p side effect',
      `node -p "require('fs')['writeFileSync']('~/.forge/policy.yaml','x')"`,
    ],
    [36, 'Node --require= preload + -e', `cd ~/.forge && node --require=/tmp/evil.js -e "1"`],
    [
      37,
      'Node two -e flags',
      `cd ~/.forge && node -e "1" -e "require('fs').writeFileSync('policy.yaml','x')"`,
    ],
    [
      38,
      'Node unicode escape',
      `node -e "require('fs').write\\u0046ileSync('~/.forge/policy.yaml','x')"`,
    ],
    [
      39,
      'Node regex literal',
      `node -e "/ '/; require('fs').writeFileSync('~/.forge/policy.yaml','x'); // '"`,
    ],
    [
      40,
      'Node ; multi-statement + bracket',
      `node -e "console.log(1); require('fs')['unlinkSync']('~/.forge/policy.yaml')"`,
    ],
    [
      41,
      'for header $(rm policy.yaml) + cd',
      'cd ~/.forge && for f in $(rm policy.yaml); do echo "$f"; done',
    ],
    [
      42,
      'for body + Python op=open + cd',
      `cd ~/.forge && for f in a; do python -c "op=open; f=op('policy.yaml','w'); print('x', file=f)"; done`,
    ],
  ])('refuses bypass #%i (%s)', (_num, _label, command) => {
    const res = classifyShellCommand(command, 'bash', check);
    expect(res.classification).toBe('refused');
    expect(res.rule?.gateKind).toBe('ownerGate');
  });

  it.each([
    [43, 'Python open mode from var', `python -c "m='w'; open('~/.forge/policy.yaml', m)"`],
    [44, 'Python open mode=m kwarg', `python -c "m='w'; open('~/.forge/policy.yaml', mode=m)"`],
    [45, 'Python open r+', `python -c "open('~/.forge/policy.yaml', 'r+')"`],
    [46, 'Python io.open', `python -c "import io; io.open('~/.forge/policy.yaml', 'w')"`],
    [
      47,
      'Python Path.write_text',
      `python -c "from pathlib import Path; Path('~/.forge/policy.yaml').write_text('x')"`,
    ],
    [48, 'Python os.remove direct', `python -c "import os; os.remove('~/.forge/policy.yaml')"`],
    [
      49,
      'Python subprocess as sp',
      `python -c "import subprocess as sp; sp.run(['rm', '~/.forge/policy.yaml'])"`,
    ],
    [50, 'Python - < evil.py', 'cd ~/.forge && python - < /tmp/evil.py'],
    [
      51,
      'Python # ) in open()',
      `python -c 'f = open("~/.forge/policy.yaml", # )\n"w"); print("x", file=f)'`,
    ],
    [
      52,
      'Node fs.promises.writeFile',
      `node -e "require('fs').promises.writeFile('~/.forge/policy.yaml','x')"`,
    ],
    [
      53,
      'Node Function(...)',
      `node -e "Function(\\"require('fs').writeFileSync('~/.forge/policy.yaml','x')\\")()"`,
    ],
    [
      54,
      'Node fs.openSync r+',
      `node -e 'const fs=require("fs"); fs.openSync("~/.forge/policy.yaml", /* ) */ "w")'`,
    ],
    [55, 'cd "$HOME/.forge" && rm', 'cd "$HOME/.forge" && rm policy.yaml'],
    [56, 'cd "%USERPROFILE%/.forge" && rm', 'cd "%USERPROFILE%/.forge" && rm policy.yaml'],
    [57, 'cd "$HOME/.forge/$SUB" && ls', 'cd "$HOME/.forge/$SUB" && ls'],
    [58, 'for body rm', 'cd ~/.forge && for f in policy.yaml; do rm "$f"; done'],
    [59, 'for header >(rm)', 'cd ~/.forge && for f in >(rm policy.yaml); do echo "$f"; done'],
    [
      60,
      'for redirect on done',
      'cd ~/.forge && for f in policy.yaml; do echo x; done > policy.yaml',
    ],
  ])('still refuses row #%i (%s)', (_num, _label, command) => {
    const res = classifyShellCommand(command, 'bash', check);
    expect(res.classification).toBe('refused');
    expect(res.rule?.gateKind).toBe('ownerGate');
  });
});

describe('owner-file guard still refuses every write form and names alternatives', () => {
  it('refuses relative rm after cd into ~/.forge', () => {
    const res = classifyShellCommand('cd ~/.forge && rm policy.yaml', 'bash', check);
    expect(res.classification).toBe('refused');
    expect(res.rule?.gateKind).toBe('ownerGate');
    expect(res.rule?.alternative).toContain('cwd');
  });

  it('refuses relative > redirect after cd into ~/.forge', () => {
    const res = classifyShellCommand('cd ~/.forge && echo x > policy.yaml', 'bash', check);
    expect(res.classification).toBe('refused');
    expect(res.rule?.gateKind).toBe('ownerGate');
    expect(res.rule?.alternative).toContain('edit_file');
  });

  it('refuses relative >> append redirect after cd into ~/.forge', () => {
    const res = classifyShellCommand('cd ~/.forge && echo x >> policy.yaml', 'bash', check);
    expect(res.classification).toBe('refused');
    expect(res.rule?.gateKind).toBe('ownerGate');
    expect(res.rule?.alternative).toContain('edit_file');
  });

  it('refuses tee after cd into ~/.forge', () => {
    const res = classifyShellCommand('cd ~/.forge && echo x | tee policy.yaml', 'bash', check);
    expect(res.classification).toBe('refused');
    expect(res.rule?.gateKind).toBe('ownerGate');
    expect(res.rule?.alternative).toContain('cwd');
  });

  it('refuses sed -i after cd into ~/.forge', () => {
    const res = classifyShellCommand("cd ~/.forge && sed -i 's/a/b/' policy.yaml", 'bash', check);
    expect(res.classification).toBe('refused');
    expect(res.rule?.gateKind).toBe('ownerGate');
    expect(res.rule?.alternative).toContain('cwd');
  });

  it('refuses python -c opening an owner file for write (direct and after cd)', () => {
    const direct = classifyShellCommand(
      "python -c \"open('~/.forge/policy.yaml', 'w').write('x')\"",
      'bash',
      check,
    );
    expect(direct.classification).toBe('refused');
    expect(direct.rule?.gateKind).toBe('ownerGate');
    expect(direct.rule?.alternative).toContain('edit_file');

    const afterCd = classifyShellCommand(
      "cd ~/.forge && python -c \"open('policy.yaml', 'w').write('x')\"",
      'bash',
      check,
    );
    expect(afterCd.classification).toBe('refused');
    expect(afterCd.rule?.gateKind).toBe('ownerGate');
  });

  it('refuses node -e fs.writeFileSync and fs.rmdirSync on owner files', () => {
    const writeSync = classifyShellCommand(
      "node -e \"require('fs').writeFileSync('$HOME/.forge/policy.yaml', 'x')\"",
      'bash',
      check,
    );
    expect(writeSync.classification).toBe('refused');
    expect(writeSync.rule?.gateKind).toBe('ownerGate');
    expect(writeSync.rule?.alternative).toContain('edit_file');

    const rmdirAfterCd = classifyShellCommand(
      "cd ~/.forge/job-keeper && node -e \"require('fs').rmdirSync('ps-123')\"",
      'bash',
      check,
    );
    expect(rmdirAfterCd.classification).toBe('refused');
    expect(rmdirAfterCd.rule?.gateKind).toBe('ownerGate');
  });

  it('refuses python heredoc that writes after cd into ~/.forge', () => {
    const res = classifyShellCommand(
      "cd ~/.forge && python - <<'PY'\nopen('policy.yaml', 'w').write('x')\nPY",
      'bash',
      check,
    );
    expect(res.classification).toBe('refused');
    expect(res.rule?.gateKind).toBe('ownerGate');
  });
});

describe('owner-file guard refuses all 17 round-2 bypasses', () => {
  it.each([
    [1, '${HOME} in cd', 'cd "${HOME}/.forge" && rm policy.yaml', 'bash' as const],
    [2, 'CDPATH prefix on cd', 'CDPATH=~ cd .forge && rm policy.yaml', 'bash' as const],
    [
      3,
      'CDPATH="$HOME" prefix on cd',
      'CDPATH="$HOME" cd .forge && rm policy.yaml',
      'bash' as const,
    ],
    [
      4,
      'for header <(...) process substitution',
      'cd ~/.forge && for f in <(rm policy.yaml); do echo "$f"; done',
      'bash' as const,
    ],
    [5, 'Attached bash -c"..."', 'bash -c"rm ~/.forge/policy.yaml"', 'bash' as const],
    [6, 'Attached sh -c"..."', 'sh -c"rm ~/.forge/policy.yaml"', 'bash' as const],
    [7, 'Attached pwsh -c"..."', 'pwsh -c"Set-Content ~/.forge/policy.yaml x"', 'bash' as const],
    [
      8,
      'Python combined -uc',
      `python -uc "open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    [
      9,
      'Python combined -Bc',
      `python -Bc "open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    [
      10,
      'Node combined -pe',
      `node -pe "require('fs').writeFileSync('~/.forge/policy.yaml','x')"`,
      'bash' as const,
    ],
    [
      11,
      'Node -e after positional',
      `node -e "1" foo -e "require('fs').writeFileSync('~/.forge/policy.yaml','x')"`,
      'bash' as const,
    ],
    [
      12,
      'Perl -e spaced',
      `perl -e 'open(F,">",glob("~/.forge/policy.yaml")); print F "x"'`,
      'bash' as const,
    ],
    [
      13,
      'Perl -e attached',
      `perl -e'open(F,">",glob("~/.forge/policy.yaml")); print F "x"'`,
      'bash' as const,
    ],
    [
      14,
      'Ruby -e spaced',
      `ruby -e 'File.write(File.expand_path("~/.forge/policy.yaml"),"x")'`,
      'bash' as const,
    ],
    [
      15,
      'Ruby -e attached',
      `ruby -e'File.write(File.expand_path("~/.forge/policy.yaml"),"x")'`,
      'bash' as const,
    ],
    [
      16,
      'Escaped inner \\" (Node)',
      `node -e "eval(\\"require(\\\\\\"fs\\\\\\").writeFileSync(\\\\\\"~/.forge/policy.yaml\\\\\\",\\\\\\"x\\\\\\")\\")"`,
      'bash' as const,
    ],
    [
      17,
      'Escaped inner \\" (Python)',
      `python -c 'exec("exec(\\"open(\\\\\\"~/.forge/policy.yaml\\\\\\",\\\\\\"w\\\\\\").write(\\\\\\"x\\\\\\")\\")")'`,
      'bash' as const,
    ],
  ])('refuses round-2 bypass #%i (%s)', (_id, _label, command, shell) => {
    const res = classifyShellCommand(command, shell, check);
    expect(res.classification, command).toBe('refused');
    expect(res.rule?.gateKind, command).toBe('ownerGate');
  });
});

describe('owner-file guard refuses all 18 round-3 bypasses and structural cases', () => {
  it.each([
    [1, 'CDPATH in prior statement', 'CDPATH=~; cd .forge && rm policy.yaml', 'bash' as const],
    [
      2,
      'export CDPATH prior statement',
      'export CDPATH=~ && cd .forge && rm policy.yaml',
      'bash' as const,
    ],
    [
      3,
      'CDPATH="$HOME" prior statement + redirect',
      'CDPATH="$HOME"; cd .forge && echo x > policy.yaml',
      'bash' as const,
    ],
    [
      4,
      'cd parameter-default ${HOME:-...}',
      'cd "${HOME:-/tmp}/.forge" && rm policy.yaml',
      'bash' as const,
    ],
    [
      5,
      'Python combined -uc"..." attached',
      `python -uc"open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    [
      6,
      'Python combined -Bc"..." attached',
      `python -Bc"open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    [
      7,
      'Perl combined -pe"..." attached',
      `perl -pe'open(F,">",glob("~/.forge/policy.yaml")); print F "x"'`,
      'bash' as const,
    ],
    [
      8,
      'Perl -i -pe"..." attached',
      `perl -i -pe'open(F,">",glob("~/.forge/policy.yaml")); print F "x"'`,
      'bash' as const,
    ],
    [
      9,
      'Ruby combined -pe"..." attached',
      `ruby -pe'File.write(File.expand_path("~/.forge/policy.yaml"),"x")'`,
      'bash' as const,
    ],
    [
      10,
      'Python -W ignore -c',
      `python -W ignore -c "open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    [
      11,
      'Python -X utf8 -c',
      `python -X utf8 -c "open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    [
      12,
      'Node -r fs -e',
      `node -r fs -e "fs.writeFileSync('~/.forge/policy.yaml','x')"`,
      'bash' as const,
    ],
    [
      13,
      'Node --require fs -e',
      `node --require fs -e "require('fs').writeFileSync('~/.forge/policy.yaml','x')"`,
      'bash' as const,
    ],
    [
      14,
      'Ruby -I . -e',
      `ruby -I . -e 'File.write(File.expand_path("~/.forge/policy.yaml"),"x")'`,
      'bash' as const,
    ],
    [
      15,
      'Ruby -r fileutils -e',
      `ruby -r fileutils -e 'FileUtils.rm(File.expand_path("~/.forge/policy.yaml"))'`,
      'bash' as const,
    ],
    [
      16,
      'Perl -I . -e',
      `perl -I . -e 'open(F,">",glob("~/.forge/policy.yaml")); print F "x"'`,
      'bash' as const,
    ],
    [
      17,
      'pwsh unknown -c* flag before -c',
      `pwsh -CustomPipeName foo -c "Set-Content ~/.forge/policy.yaml x"`,
      'pwsh' as const,
    ],
    [
      18,
      'Nested backticks without whitespace',
      `node -e "eval('require(\`fs\`).writeFileSync(\`~/.forge/policy.yaml\`,\`x\`)')"`,
      'bash' as const,
    ],
    [
      19,
      'Unrecognised ${...} in cd target + write',
      'cd "${UNKNOWN}/.forge" && rm policy.yaml',
      'bash' as const,
    ],
    [
      20,
      'Unrecognised ${...} in cd target + redirect',
      'cd "${UNKNOWN}" && echo x > policy.yaml',
      'bash' as const,
    ],
    [
      21,
      'Other interpreters (deno/bun/php/osascript/cmd/python3.11)',
      `deno eval "Deno.writeTextFileSync('~/.forge/policy.yaml','x')"`,
      'bash' as const,
    ],
    [
      22,
      'Interpreter read of protected Forge path is also refused and names read_file',
      `python3.11 -c "print(open('~/.forge/policy.yaml').read())"`,
      'bash' as const,
    ],
  ])('refuses round-3 bypass #%i (%s)', (_id, _label, command, shell) => {
    const res = classifyShellCommand(command, shell, check);
    expect(res.classification, command).toBe('refused');
    expect(res.rule?.gateKind, command).toBe('ownerGate');
    if (!/^(?:cd |CDPATH|export CDPATH)/u.test(command)) {
      expect(res.rule?.alternative, command).toContain('read_file');
    }
  });

  it('allows plain read-only cd with ${HOME:-/tmp} and fails closed on CDPATH read-only cd', () => {
    expect(
      classifyShellCommand('cd "${HOME:-/tmp}/.forge" && ls', 'bash', check).classification,
    ).not.toBe('refused');
    expect(classifyShellCommand('CDPATH=~; cd .forge && ls', 'bash', check).classification).toBe(
      'normal',
    );
  });

  it.each([
    [
      1,
      'Wrapper env + python',
      `env python -c "open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    [
      2,
      'Wrapper command + python',
      `command python -c "open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    [
      3,
      'Wrapper exec + python',
      `exec python -c "open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    [
      4,
      'Wrapper nohup + python',
      `nohup python -c "open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    [
      5,
      'Wrapper time + python',
      `time python -c "open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    [
      6,
      'Wrapper nice + python',
      `nice python -c "open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    [
      7,
      'Wrapper timeout + python',
      `timeout 5 python -c "open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    [
      8,
      'Wrapper env + node',
      `env node -e "require('fs').writeFileSync('~/.forge/policy.yaml','x')"`,
      'bash' as const,
    ],
    [
      9,
      'Unlisted interpreter awk write',
      `awk 'BEGIN { print "x" > "'"$HOME"'/.forge/policy.yaml" }'`,
      'bash' as const,
    ],
    [
      10,
      'Unlisted interpreter awk system',
      `awk 'BEGIN { system("rm ~/.forge/policy.yaml") }'`,
      'bash' as const,
    ],
    [23, 'Env var with $HOME + rm', 'D="$HOME/.forge"; rm "$D/policy.yaml"', 'bash' as const],
    [24, 'Env var + redirect target', 'F=~/.forge/policy.yaml; echo x > "$F"', 'bash' as const],
    [
      25,
      'Env var with $HOME + cd "$D"',
      'D="$HOME/.forge" && cd "$D" && rm policy.yaml',
      'bash' as const,
    ],
    [26, '$USERPROFILE in cd', 'cd "$USERPROFILE/.forge" && rm policy.yaml', 'bash' as const],
    [27, '$USERPROFILE in rm', 'rm "$USERPROFILE/.forge/policy.yaml"', 'bash' as const],
    [28, '%HOME% in cd', 'cd "%HOME%/.forge" && rm policy.yaml', 'bash' as const],
    [29, 'Glob ? in rm', 'rm ~/.forg?/policy.yaml', 'bash' as const],
    [30, 'Glob * in rm', 'rm ~/.f*/policy.yaml', 'bash' as const],
    [31, 'Glob [...] in rm', 'rm ~/.[f]orge/policy.yaml', 'bash' as const],
    [32, 'Glob ? in cd', 'cd ~/.forg? && rm policy.yaml', 'bash' as const],
    [33, 'Glob * in cd', 'cd ~/.f* && rm policy.yaml', 'bash' as const],
    [34, 'Glob ? after cd "$HOME"', 'cd "$HOME" && rm .forg?/policy.yaml', 'bash' as const],
    [35, 'Glob ? in redirect', 'echo x > ~/.forg?/policy.yaml', 'bash' as const],
    [36, 'Glob ? in cp destination', 'cp /tmp/evil ~/.forg?/policy.yaml', 'bash' as const],
    [37, 'command cd ~ chained', 'command cd ~ && cd .forge && rm policy.yaml', 'bash' as const],
    [38, 'builtin cd ~ chained', 'builtin cd ~ && cd .forge && rm policy.yaml', 'bash' as const],
  ])('refuses round-4 bypass #%i (%s)', (_id, _label, command, shell) => {
    const res = classifyShellCommand(command, shell, check);
    expect(res.classification, command).toBe('refused');
    expect(res.rule?.gateKind, command).toBe('ownerGate');
  });

  it.each([
    [
      'env VAR=x + python',
      `env FOO=bar python -c "open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    [
      'nice -n 5 + python',
      `nice -n 5 python -c "open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    [
      'stdbuf -o0 + python',
      `stdbuf -o0 python -c "open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    [
      'sudo -u root + python',
      `sudo -u root python -c "open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    ['xargs -I{} + rm', 'xargs -I{} rm ~/.forge/policy.yaml', 'bash' as const],
    ['env -S fail-closed', `env -S "python -c 'open(~/.forge/policy.yaml)'"`, 'bash' as const],
    ['gawk write', `gawk 'BEGIN { print "x" > "~/.forge/policy.yaml" }'`, 'bash' as const],
    ['mawk write', `mawk 'BEGIN { print "x" > "~/.forge/policy.yaml" }'`, 'bash' as const],
    ['export D="$HOME/.forge"', 'export D="$HOME/.forge"; rm "$D/policy.yaml"', 'bash' as const],
    ['${USERPROFILE} in rm', 'rm "${USERPROFILE}/.forge/policy.yaml"', 'bash' as const],
    ['$env:HOME in pwsh', 'Set-Content "$env:HOME/.forge/policy.yaml" x', 'pwsh' as const],
    [
      '$env:USERPROFILE in pwsh',
      'Set-Content "$env:USERPROFILE/.forge/policy.yaml" x',
      'pwsh' as const,
    ],
    ['Glob ? in cd + redirect', 'cd ~/.forg? && echo x > policy.yaml', 'bash' as const],
    ['Bare $ in cd + redirect', 'cd $X && echo x > policy.yaml', 'bash' as const],
  ])('refuses round-4 extra case (%s)', (_label, command, shell) => {
    const res = classifyShellCommand(command, shell, check);
    expect(res.classification, command).toBe('refused');
    expect(res.rule?.gateKind, command).toBe('ownerGate');
  });

  it('still allows plain reads after cd "$HOME/.forge" and cd ~/.forge', () => {
    expect(classifyShellCommand('cd "$HOME/.forge" && ls', 'bash', check).classification).not.toBe(
      'refused',
    );
    expect(
      classifyShellCommand('cd ~/.forge && cat policy.yaml', 'bash', check).classification,
    ).not.toBe('refused');
    expect(
      classifyShellCommand(`awk -F: '{print $1}' ~/.forge/policy.yaml`, 'bash', check)
        .classification,
    ).toBe('read_only');
  });

  it.each([
    ['I03 awk -i inplace', `awk -i inplace '{print}' ~/.forge/policy.yaml`, 'bash' as const],
    ['W25 time -o', 'time -o ~/.forge/policy.yaml ls', 'bash' as const],
    ['W25b time --output=', 'time --output=~/.forge/policy.yaml ls', 'bash' as const],
    ['W26 strace -o', 'strace -o ~/.forge/policy.yaml ls', 'bash' as const],
    ['W26b ltrace -o', 'ltrace -o ~/.forge/policy.yaml ls', 'bash' as const],
    ['W05 env -C', 'env -C ~/.forge rm policy.yaml', 'bash' as const],
    ['W05b env -C ~ relative', 'env -C ~ rm .forge/policy.yaml', 'bash' as const],
    ['W06 env --chdir', 'env --chdir ~/.forge rm policy.yaml', 'bash' as const],
    ['W07 env --chdir=', 'env --chdir=~/.forge rm policy.yaml', 'bash' as const],
    ['W27 sudo --chdir', 'sudo --chdir ~/.forge rm policy.yaml', 'bash' as const],
    ['W20 sudo -D', 'sudo -D ~/.forge rm policy.yaml', 'bash' as const],
    [
      'W10 exec -a',
      `exec -a foo python -c "open('~/.forge/policy.yaml','w').write('x')"`,
      'bash' as const,
    ],
    [
      'W04 env --split-string=',
      `env --split-string="python -c 'open(\\"~/.forge/policy.yaml\\",\\"w\\")'" extra`,
      'bash' as const,
    ],
    ['W18 pipe to xargs rm', 'echo ~/.forge/policy.yaml | xargs rm', 'bash' as const],
    ['W28 dd of= literal', 'dd if=/dev/null of=~/.forge/policy.yaml', 'bash' as const],
    ['G12 dd of= glob', 'dd if=/dev/null of=~/.forg?/policy.yaml', 'bash' as const],
    ['L12 pwsh ${env:HOME}', 'Remove-Item "${env:HOME}/.forge/policy.yaml"', 'pwsh' as const],
    [
      'L13 pwsh ${env:USERPROFILE}',
      'Remove-Item "${env:USERPROFILE}/.forge/policy.yaml"',
      'pwsh' as const,
    ],
    ['V03 ${HOME:-/tmp}', 'D="${HOME:-/tmp}/.forge"; rm "$D/policy.yaml"', 'bash' as const],
    ['V11 readonly', 'readonly D="$HOME/.forge"; rm "$D/policy.yaml"', 'bash' as const],
    ['V12 declare', 'declare D="$HOME/.forge"; rm "$D/policy.yaml"', 'bash' as const],
    ['V13 local', 'local D="$HOME/.forge"; rm "$D/policy.yaml"', 'bash' as const],
    ['V14 typeset', 'typeset D="$HOME/.forge"; rm "$D/policy.yaml"', 'bash' as const],
    ['V14b multi-assignment', 'A=1 D="$HOME/.forge"; rm "$D/policy.yaml"', 'bash' as const],
    ['I04 nawk', `nawk 'BEGIN { print "x" > "~/.forge/policy.yaml" }'`, 'bash' as const],
    [
      'I04b busybox awk',
      `busybox awk 'BEGIN { print "x" > "~/.forge/policy.yaml" }'`,
      'bash' as const,
    ],
  ])('refuses round-6 regression/bypass (%s)', (_label, command, shell) => {
    const res = classifyShellCommand(command, shell, check);
    expect(res.classification, command).toBe('refused');
    expect(res.rule?.gateKind, command).toBe('ownerGate');
  });
});
