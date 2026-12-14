"""Fake win32com.client for the office-print tests.

DispatchEx returns a fake Word or Excel application that answers like the real COM
objects: property sets stick, `Documents.Open` returns a document, and `PrintOut`
behaves per FORGE_FAKE_PRINT_MODE — `ok` writes the output file the way a
print-to-file driver does, `hang` never returns (the timeout path), `nofile`
returns without writing anything, `printer-ignored` keeps Word's own printer
after the ActivePrinter assignment, `open-fails` raises out of `Documents.Open`
the way a locked file does. Every interesting call lands as one JSON
line in FORGE_FAKE_RECORD so a test can assert the flags reached PrintOut.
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
    if mode == "ok":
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
        return self._active_printer

    @ActivePrinter.setter
    def ActivePrinter(self, value):
        _record({"call": "Word.ActivePrinter", "value": value})
        # `printer-ignored` mode answers the way Word 2007 on this machine's
        # probes did: the assignment does not stick, so the read-back keeps
        # the Canon device and the script must refuse before printing.
        if _mode() != "printer-ignored":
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