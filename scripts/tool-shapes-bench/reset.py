#!/usr/bin/env python3
"""Put the tool-shapes fixture back to its starting state.

The bench task edits the fixture, so every measured run needs a fresh copy. This
deletes `.bench/tool-shapes/` (and only that folder) and copies
`scripts/tool-shapes-bench/fixture/` into it.

Usage: python scripts/tool-shapes-bench/reset.py
"""
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
# scripts/tool-shapes-bench/reset.py -> scripts -> repository root.
REPO_ROOT = HERE.parents[1]
FIXTURE = HERE / 'fixture'
TARGET = REPO_ROOT / '.bench' / 'tool-shapes'


def reset():
    """Replace .bench/tool-shapes/ with a fresh copy of fixture/; return the target."""
    # rmtree is recursive, so refuse anything that is not the bench folder: a wrong
    # REPO_ROOT would otherwise delete whatever `.bench/tool-shapes` resolved to.
    if TARGET.parent.name != '.bench' or TARGET.name != 'tool-shapes':
        sys.exit(f'refusing to reset {TARGET}: not .bench/tool-shapes')
    if TARGET.exists():
        shutil.rmtree(TARGET)
    shutil.copytree(FIXTURE, TARGET)
    return TARGET


def main():
    reset()
    print('reset .bench/tool-shapes')
    return 0


if __name__ == '__main__':
    sys.exit(main())
