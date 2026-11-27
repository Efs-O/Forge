#!/usr/bin/env python3
"""Give task B a fresh clone of this repository at the pinned commit.

Deletes `.bench/forge/` (only that folder), makes a shared local clone there and
checks out BASE_COMMIT, so every run edits the same real files. Also records
the hashes of the files task B names, as they are in this repository (outside
`.bench/`), so check_b.py can tell whether a run wrote to the real tree.

Usage: python scripts/tool-shapes-bench/reset_b.py
"""
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
TARGET = REPO_ROOT / '.bench' / 'forge'
GUARD = REPO_ROOT / '.bench' / 'forge-guard.json'
BASE_COMMIT = '2f535d1b'
TASK_FILES = [
    'test/support/tempGuard.setup.ts',
    'src/tools/browser/seededBrowser.ts',
    'src/uninstall.ts',
]


def file_hash(path):
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None


def reset():
    if TARGET.parent.name != '.bench' or TARGET.name != 'forge':
        sys.exit(f'refusing to reset {TARGET}: not .bench/forge')
    if TARGET.exists():
        # git writes object files read-only; Windows refuses to unlink those.
        shutil.rmtree(TARGET, onerror=lambda fn, path, _: (os.chmod(path, stat.S_IWRITE), fn(path)))
    subprocess.run(['git', 'clone', '-q', '--shared', '--no-checkout', str(REPO_ROOT), str(TARGET)],
                   check=True)
    subprocess.run(['git', '-C', str(TARGET), 'checkout', '-q', BASE_COMMIT], check=True)
    GUARD.write_text(json.dumps({f: file_hash(REPO_ROOT / f) for f in TASK_FILES}, indent=2),
                     encoding='utf-8')


def main():
    reset()
    print(f'reset .bench/forge at {BASE_COMMIT}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
