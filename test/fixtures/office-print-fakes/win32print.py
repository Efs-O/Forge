"""Fake win32print for the office-print tests: returns what the real module returns.

The printer list mirrors this repo's dev box so `resolve_printer_device` builds the
same device strings Word and Excel expect. Every call is recorded as one JSON line
in FORGE_FAKE_RECORD so a test can assert what the script asked for.
"""

import json
import os

PRINTER_ENUM_LOCAL = 0x00000002
PRINTER_ENUM_CONNECTIONS = 0x00000004

PRINTERS = [
    {"pPrinterName": "Microsoft Print to PDF", "pPortName": "PORTPROMPT:"},
    {"pPrinterName": "Canon MB2700 series Printer", "pPortName": "WSD-231bd709"},
]


def _record(entry):
    path = os.environ.get("FORGE_FAKE_RECORD")
    if path:
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry) + "\n")


def EnumPrinters(flags, server, level):
    _record({"call": "EnumPrinters"})
    return [dict(info) for info in PRINTERS]


def GetDefaultPrinter():
    _record({"call": "GetDefaultPrinter"})
    return "Canon MB2700 series Printer"


def SetDefaultPrinter(name):
    _record({"call": "SetDefaultPrinter", "name": name})
    return name