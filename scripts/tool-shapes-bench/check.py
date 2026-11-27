#!/usr/bin/env python3
"""Run the bench fixture's own test and say whether the task was done.

`node test/run.mjs` inside `.bench/tool-shapes/` passes only once every edit the
task asked for has been made, so this is the pass/fail gate for a measured run.

Usage: python scripts/tool-shapes-bench/check.py
"""
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
# scripts/tool-shapes-bench/check.py -> scripts -> repository root.
REPO_ROOT = HERE.parents[1]
TARGET = REPO_ROOT / '.bench' / 'tool-shapes'
TIMEOUT_S = 60


def fail(lines):
    print('FAIL')
    for line in lines[:20]:
        print(line)
    return 1


def main():
    # Windows stdout is cp1253: node's output can hold any byte.
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    except AttributeError:
        pass
    if not TARGET.is_dir():
        return fail([f'no bench folder at {TARGET}; run reset.py first'])
    try:
        proc = subprocess.run(
            ['node', 'test/run.mjs'],
            cwd=str(TARGET),
            capture_output=True,
            timeout=TIMEOUT_S,
        )
    except FileNotFoundError:
        return fail(['node was not found on PATH'])
    except subprocess.TimeoutExpired:
        return fail([f'node test/run.mjs timed out after {TIMEOUT_S} s'])
    out = proc.stdout.decode('utf-8', 'replace')
    err = proc.stderr.decode('utf-8', 'replace')
    if proc.returncode == 0 and 'ALL PASS' in out:
        print('PASS')
        return 0
    return fail((out + ('\n' + err if err.strip() else '')).splitlines())


if __name__ == '__main__':
    sys.exit(main())
