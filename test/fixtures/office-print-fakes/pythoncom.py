"""Fake pythoncom for the office-print tests: the real one only matters for COM apartments."""


def CoInitialize():
    pass


def CoUninitialize():
    pass