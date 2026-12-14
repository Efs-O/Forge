"""Test-only shim, imported automatically because PYTHONPATH carries this folder.

Python's site module imports `sitecustomize` from anywhere on sys.path at
start-up, so every run that puts `test/fixtures/office-print-fakes` on
PYTHONPATH gets this file for free. When the test sets
`FORGE_FAKE_STARTFILE_LOG`, `os.startfile` is replaced by a recorder that
writes one JSON line per call, so handing a file to the shell print verb
never reaches Notepad or the real default printer. Without the env var the
real `os.startfile` stays in place.
"""

import json
import os

_startfile_log = os.environ.get("FORGE_FAKE_STARTFILE_LOG")


def _recorded_startfile(path, operation="open", arguments=None):
    call = {"path": path, "operation": operation}
    if arguments is not None:
        call["arguments"] = arguments
    with open(_startfile_log, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(call) + "\n")


if _startfile_log:
    os.startfile = _recorded_startfile