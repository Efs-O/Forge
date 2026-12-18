"""Fake win32com.client for the office-print tests.

DispatchEx returns a fake Word or Excel application that answers like the real COM
objects: property sets stick, `Documents.Open` returns a document, and `PrintOut`
behaves per FORGE_FAKE_PRINT_MODE — `ok` writes the output file the way a
print-to-file driver does, `hang` never returns (the timeout path), `nofile`
returns without writing anything, `printer-ignored` keeps Word's own printer
after the ActivePrinter assignment, `follows-system-default` keeps Word's own
printer after the assignment but reads the Windows default back (the run-4
failure the script now moves the default for), `open-fails` raises out of
`Documents.Open` the way a locked file does. Every interesting call lands as one
JSON line in FORGE_FAKE_RECORD so a test can assert the flags reached PrintOut.
"""

import json
import os
import time


def _record(entry):
    path = os.environ.get("FORGE_FAKE_RECORD")
    if path:
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry) + "\n")


def _mode():
    return os.environ.get("FORGE_FAKE_PRINT_MODE", "ok")


def _print_out(record_name, kwargs):
    _record({"call": record_name, **kwargs})
    mode = _mode()
    if mode == "hang":
        time.sleep(300)
        return
    # Every mode that returns writes the target, `nofile` is the one that does
    # not: a print-to-file driver writes the file unless the test says it did not.
    if mode != "nofile":
        target = kwargs.get("OutputFileName") or kwargs.get("PrToFileName")
        if target:
            with open(target, "wb") as fh:
                fh.write(b"%PDF-1.4 fake\n")


class FakeDocument:
    def __init__(self, path):
        self.path = path

    def PrintOut(self, **kwargs):
        _print_out("Word.PrintOut", kwargs)

    def Close(self, **kwargs):
        _record({"call": "Word.Close", **kwargs})


class FakeDocuments:
    def __init__(self, app):
        self.app = app

    def Open(self, path, **kwargs):
        _record({"call": "Word.Open", "path": path, **kwargs})
        if _mode() == "open-fails":
            # The real call raises pywintypes.com_error when the file is locked
            # or Word sits on a dialog; the script treats any exception the
            # same way, so the type here is the least interesting part.
            raise RuntimeError("Word could not open the document: the file is in use")
        return FakeDocument(path)


class FakeWordApp:
    def __init__(self):
        self.Visible = None
        self.DisplayAlerts = None
        self.Hwnd = 40001
        self._active_printer = "Canon MB2700 series Printer on NE04:"
        self.Documents = FakeDocuments(self)

    @property
    def ActivePrinter(self):
        # `follows-system-default` is the mode the run-4 failure showed (L2-d,
        # 2026-12-18): the ActivePrinter assignment does not stick and Word
        # reads the Windows default back. The script moves that default to the
        # requested printer before the assignment, so the read-back lands on it.
        if _mode() == "follows-system-default":
            import win32print

            return win32print.device_of(win32print.GetDefaultPrinter())
        return self._active_printer

    @ActivePrinter.setter
    def ActivePrinter(self, value):
        _record({"call": "Word.ActivePrinter", "value": value})
        # `printer-ignored` answers the way Word 2007 on this machine's probes
        # did: the assignment does not stick, so the read-back keeps the Canon
        # device and the script must refuse before printing.
        # `follows-system-default` does not stick either; its read-back comes
        # from the Windows default instead (see the getter above).
        if _mode() not in ("printer-ignored", "follows-system-default"):
            self._active_printer = value

    def Quit(self):
        _record({"call": "Word.Quit"})


class FakeWorksheet:
    def PrintOut(self, **kwargs):
        _print_out("Excel.PrintOut", kwargs)


class FakeWorkbook:
    def Worksheets(self, index):
        _record({"call": "Excel.Worksheets", "index": index})
        return FakeWorksheet()

    def Close(self, **kwargs):
        _record({"call": "Excel.Close", **kwargs})


class FakeWorkbooks:
    def __init__(self, app):
        self.app = app

    def Open(self, path, **kwargs):
        _record({"call": "Excel.Open", "path": path, **kwargs})
        return FakeWorkbook()


class FakeExcelApp:
    def __init__(self):
        self.Visible = None
        self.DisplayAlerts = None
        self.Hwnd = 40002
        self._active_printer = "Canon MB2700 series Printer on NE04:"
        self.Workbooks = FakeWorkbooks(self)

    @property
    def ActivePrinter(self):
        return self._active_printer

    @ActivePrinter.setter
    def ActivePrinter(self, value):
        _record({"call": "Excel.ActivePrinter", "value": value})
        self._active_printer = value

    def Quit(self):
        _record({"call": "Excel.Quit"})


def DispatchEx(progid):
    _record({"call": "DispatchEx", "progid": progid})
    if progid.startswith("Excel"):
        return FakeExcelApp()
    return FakeWordApp()