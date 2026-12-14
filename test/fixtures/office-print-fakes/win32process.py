"""Fake win32process: one deterministic pid so the timeout line is testable.

The real module answers (thread id, process id) for a window handle; the tests
only need the process id the script can name in its TIMEOUT line.
"""


def GetWindowThreadProcessId(hwnd):
    return (0, 4242)