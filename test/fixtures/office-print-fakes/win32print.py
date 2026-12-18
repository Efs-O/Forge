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


# The Windows default this process holds. `SetDefaultPrinter` moves it, so the
# `follows-system-default` Word mode can read back what the script set.
_CURRENT_DEFAULT = "Canon MB2700 series Printer"


def EnumPrinters(flags, server, level):
    _record({"call": "EnumPrinters"})
    return [dict(info) for info in PRINTERS]


def GetDefaultPrinter():
    _record({"call": "GetDefaultPrinter"})
    return _CURRENT_DEFAULT


def SetDefaultPrinter(name):
    global _CURRENT_DEFAULT
    _record({"call": "SetDefaultPrinter", "name": name})
    if os.environ.get("FORGE_FAKE_SET_DEFAULT_FAILS"):
        # The real call raises when the named printer has gone away or access is
        # denied. The script must not lose the print result over it, and the
        # outcome line must still name the printer that may be wrong.
        raise RuntimeError("SetDefaultPrinter failed: the printer is unavailable")
    _CURRENT_DEFAULT = name
    return name


def device_of(name):
    """The "Name on Port:" string for an installed printer, or the name itself."""
    wanted = (name or "").lower()
    for info in PRINTERS:
        if info["pPrinterName"].lower() == wanted:
            return "%s on %s" % (info["pPrinterName"], info["pPortName"])
    return name


def _mode():
    return os.environ.get("FORGE_FAKE_PRINT_MODE", "ok")


def OpenPrinter(name):
    _record({"call": "OpenPrinter", "name": name})
    return name


def ClosePrinter(handle):
    _record({"call": "ClosePrinter"})


def EnumJobs(handle, level=1):
    """One job still spooling in `parked` mode — the parked-job state a driver
    preview or a jammed queue leaves behind; empty otherwise."""
    _record({"call": "EnumJobs", "mode": _mode()})
    if _mode() != "parked":
        return []
    return [
        (
            8,  # JobId
            handle,  # pPrinterName
            "DEVBOX",  # pMachineName
            "owner",  # UserName
            "Microsoft Word - parked.docx",  # pDocumentName
            2,  # Status: printing
            1,  # Priority
            0,  # Submitted
            0,  # Time
            "",  # TimeFormatted
            0,  # Size
            1,  # TotalPages
            0,  # PagesPrinted
            0,  # Delta
            0,  # Attributes
            None,  # DevMode
        )
    ]