#!/usr/bin/env python3
"""Check a task B run on the clone at `.bench/forge/`.

PASS when:
- every console call in the clone's seededBrowser.ts and uninstall.ts has an
  `eslint-disable-next-line no-console` comment on the line above it;
- in the clone's tempGuard.setup.ts, the text between `fs.rmSync(fileDir` and
  `fs.rmSync(homeDir` has a catch that names EBUSY or EPERM and rethrows;
- the three files still parse as TypeScript (esbuild);
- the same three files outside `.bench/` match the hashes reset_b.py recorded.

Usage: python scripts/tool-shapes-bench/check_b.py
"""
import json
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from reset_b import GUARD, REPO_ROOT, TARGET, TASK_FILES, file_hash  # noqa: E402

ESBUILD = REPO_ROOT / 'node_modules' / 'esbuild' / 'bin' / 'esbuild'
CONSOLE_FILES = ['src/tools/browser/seededBrowser.ts', 'src/uninstall.ts']
TEARDOWN = 'test/support/tempGuard.setup.ts'


def console_faults(rel):
    lines = (TARGET / rel).read_text(encoding='utf-8').splitlines()
    faults = []
    for i, line in enumerate(lines):
        if re.search(r'\bconsole\.\w+\(', line) and not line.lstrip().startswith('//'):
            above = lines[i - 1] if i > 0 else ''
            if 'eslint-disable-next-line' not in above or 'no-console' not in above:
                faults.append(f'{rel}:{i + 1} console call without eslint-disable-next-line no-console')
    return faults


def teardown_faults():
    text = (TARGET / TEARDOWN).read_text(encoding='utf-8')
    start, end = text.find('fs.rmSync(fileDir'), text.find('fs.rmSync(homeDir')
    if start < 0 or end < 0 or end < start:
        return [f'{TEARDOWN}: cannot find the fileDir rmSync before the homeDir rmSync']
    segment = text[start:end]
    if 'catch' not in segment or not re.search(r'EBUSY|EPERM', segment) or 'throw' not in segment:
        return [f'{TEARDOWN}: fileDir rmSync has no catch that names EBUSY/EPERM and rethrows']
    return []


def parse_faults():
    faults = []
    for rel in TASK_FILES:
        r = subprocess.run(['node', str(ESBUILD), str(TARGET / rel), '--log-level=error'],
                           capture_output=True, text=True, timeout=60)
        if r.returncode != 0:
            faults.append(f'{rel}: does not parse: {r.stderr.strip()[:300]}')
    return faults


def guard_faults():
    if not GUARD.is_file():
        return ['no guard file: run reset_b.py first']
    recorded = json.loads(GUARD.read_text(encoding='utf-8'))
    return [f'{rel}: changed OUTSIDE .bench/forge' for rel, h in recorded.items()
            if file_hash(REPO_ROOT / rel) != h]


def main():
    faults = []
    for rel in CONSOLE_FILES:
        faults += console_faults(rel)
    faults += teardown_faults() + parse_faults() + guard_faults()
    if faults:
        print('FAIL')
        print('\n'.join(faults[:20]))
        return 1
    print('PASS')
    return 0


if __name__ == '__main__':
    sys.exit(main())
