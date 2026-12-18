"""Open or print a file the way Windows would, with paths that survive Git Bash.

usage: python office_open_print.py <resolve|open|print> <file-or-glob>
       [--printer "<name>"] [--output <file.pdf>] [--timeout <seconds>]

resolve : print the one file the glob picked, and how many it matched
open    : hand it to the default app (Word, Excel, a reader)
print   : print it and answer with one outcome line. Without flags: the shell
          "print" verb -> the DEFAULT PRINTER, no dialog, hands off at once.
          With --printer/--output: Word/Excel/PowerPoint COM, which can name a
          printer and a print-to-file output file; waits --timeout seconds
          (default 60), never forever.

Print mode with --printer: Word on a machine where Windows manages the default
printer does not honour the ActivePrinter assignment — it reads the Windows
default back (run-4 L2-d, 2026-12-18) — so the script moves the Windows
default to the requested printer before Word starts, keeps the read-back
guard, and puts the saved default back after PrintOut returns; a timed-out
print may leave it changed, and the outcome line then names the saved value.
`print` without flags still lands in the printer driver's own preview if that
driver has one: screenshot the screen afterwards, and check the queue with
print_status.ps1. Excel prints the first worksheet. Greek and spaced paths go
through Python because `cmd //c start` and `explorer.exe` mangle them from Git
Bash.
"""

import glob
import os
import sys
import threading
import time

sys.stdout.reconfigure(encoding="utf-8")

WORD_EXTS = (".docx", ".docm")
EXCEL_EXTS = (".xlsx", ".xlsm")
PPT_EXTS = (".pptx",)
DEFAULT_TIMEOUT = 60.0
# After PrintOut returns, a print-to-file driver should have written the file;
# poll that long before calling it "no file appeared", still inside --timeout.
FILE_GRACE = 10.0
# Some drivers open their own preview window and others do not, and the script
# cannot know which; whenever a print ends without a finished job, the outcome
# line ends with this, naming no vendor.
NEXT_STEP = (
    "A driver preview may be waiting: desktop_windows to find it, "
    "desktop_capture it, desktop_focus_window, then click its print/start "
    "button; re-run print_status.ps1 after."
)
# What the timeout line needs even when the worker never finishes: the Windows
# default saved before Word was pointed at another printer, and the pid of the
# hidden Office process the run spawned — an abandoned print leaves it alive,
# possibly holding a dialog.
TIMEOUT_BOX = {}


class PrinterNotTaken(Exception):
    """Word kept its own printer instead of the requested one."""


def fail(line):
    print(line)
    return 1


def printer_name_of(device):
    """The printer-name part of a "Name on Port:" string, lower-cased."""
    return (device or "").split(" on ")[0].strip().lower()


def note_process_pid(app):
    try:
        import win32process

        _, pid = win32process.GetWindowThreadProcessId(app.Hwnd)
        TIMEOUT_BOX["pid"] = pid
    except Exception:
        pass


def printer_names():
    import win32print

    flags = win32print.PRINTER_ENUM_LOCAL | win32print.PRINTER_ENUM_CONNECTIONS
    return [info["pPrinterName"] for info in win32print.EnumPrinters(flags, None, 2)]


def resolve_printer_device(name):
    """The "Name on Port:" string Word/Excel accept, or None when none matches.

    Word's ActivePrinter setter wants the device name with its port ("Microsoft
    Print to PDF on PORTPROMPT:"); the bare printer name is not accepted.
    """
    import win32print

    wanted = printer_name_of(name)
    flags = win32print.PRINTER_ENUM_LOCAL | win32print.PRINTER_ENUM_CONNECTIONS
    for info in win32print.EnumPrinters(flags, None, 2):
        printer = info["pPrinterName"]
        if printer.lower() == wanted:
            return "%s on %s" % (printer, info["pPortName"])
    return None


def default_printer_name():
    try:
        import win32print

        return win32print.GetDefaultPrinter()
    except Exception:
        return "system default"


def queued_job_count(printer_name):
    """How many jobs the spooler still holds for this printer. A non-zero count
    means the job is parked (a driver preview, or a jammed queue) rather than
    finished — the state the desktop tools have to take over from."""
    import win32print

    try:
        handle = win32print.OpenPrinter(printer_name)
    except Exception:
        return 0
    try:
        return len(win32print.EnumJobs(handle, 1))
    except Exception:
        return 0
    finally:
        try:
            win32print.ClosePrinter(handle)
        except Exception:
            pass


def wait_for_file(output, deadline):
    """True once a print-to-file driver has written a non-empty file at `output`."""
    if not output:
        return True
    grace = min(deadline, time.monotonic() + FILE_GRACE)
    while time.monotonic() < grace:
        if os.path.exists(output) and os.path.getsize(output) > 0:
            return True
        time.sleep(0.2)
    return os.path.exists(output) and os.path.getsize(output) > 0


def restore_default_printer(saved):
    """Put the Windows default printer back after Word's ActivePrinter change.

    Called on every path that reaches it (BL-100). A failure here must not
    become the run's error — the print already happened — so the exception is
    swallowed and TIMEOUT_BOX stays filled, which is what makes the outcome
    line name the printer that may still be wrong.
    """
    import win32print

    try:
        win32print.SetDefaultPrinter(saved)
    except Exception:
        return False
    TIMEOUT_BOX.pop("saved_default", None)
    return True


def default_printer_note(device, saved):
    """The tail naming a Windows default this run may have left wrong: `device`
    is what it may now BE, `saved` what to put back."""
    return (
        'the default printer may have been left on "%s" — put it back to "%s" '
        "with SetDefaultPrinter" % (device, saved)
    )


def leftover_default_printer_suffix(device):
    """` (...)` for ANY outcome line while TIMEOUT_BOX still holds a saved
    default — the restore did not run or failed (BL-100). Empty when the
    restore popped it, so a clean run says nothing. A successful print is not
    evidence the default came back: `restore_default_printer` swallows its own
    failure so the print result is not lost, and this suffix is the only thing
    that still says the default may be wrong."""
    saved = TIMEOUT_BOX.get("saved_default")
    return " (%s)" % default_printer_note(device, saved) if saved else ""


def bare_printer_name(device):
    """The printer-name part of a "Name on Port:" string, cased as installed.

    `SetDefaultPrinter` wants the bare name; `device` carries the port too.
    The split mirrors `printer_name_of`, which the read-back guard uses.
    """
    return (device or "").split(" on ")[0].strip()


def print_word(path, device, output, deadline):
    import win32com.client
    import win32print

    word = None
    saved_default = None
    try:
        if device:
            # Word on a machine where Windows manages the default printer does
            # not honour the ActivePrinter assignment: it reads the Windows
            # default back (run-4 L2-d, 2026-12-18). So move the Windows
            # default to the requested printer BEFORE the assignment and
            # before Word starts; the read-back below then sees the requested
            # device either way, and the saved default goes back on every
            # path (BL-100). A failed move is not the run's error: Word may
            # still honour the assignment, and the read-back is the judge.
            saved_default = win32print.GetDefaultPrinter()
            TIMEOUT_BOX["saved_default"] = saved_default
            try:
                win32print.SetDefaultPrinter(bare_printer_name(device))
            except Exception:
                pass
        word = win32com.client.DispatchEx("Word.Application")
        word.Visible = False
        word.DisplayAlerts = 0
        note_process_pid(word)
        if device:
            word.ActivePrinter = device
            # Word may ignore the assignment and keep its own printer; the job
            # would then go to a device the caller did not name. Read it back
            # and refuse before printing anything.
            actual = word.ActivePrinter
            if printer_name_of(actual) != printer_name_of(device):
                raise PrinterNotTaken(
                    "REFUSED: Word reports its printer as %r, asked for %r — the job "
                    "would have gone to the wrong device; nothing was printed and "
                    "no file was written" % (actual, device)
                )
        doc = word.Documents.Open(path, ReadOnly=True, AddToRecentFiles=False)
        try:
            if output:
                # Microsoft Learn documents both OutputFileName and PrintToFile
                # on Word's Document.PrintOut, with OutputFileName applying when
                # PrintToFile is True; pass both.
                doc.PrintOut(OutputFileName=output, PrintToFile=True)
            else:
                doc.PrintOut()
        finally:
            doc.Close(SaveChanges=0)
    finally:
        # Restore BEFORE Quit: Quit is the COM call that can hang, the restore
        # is one win32print call. Every path reaches this now — the read-back
        # refusal, a failed Open and a failed PrintOut all used to leave the
        # Windows default on the asked-for device (BL-100), and the move above
        # is restored here too. The timeout is the one path that cannot: the
        # caller ends the process with os._exit while this thread sits in a COM
        # call, so TIMEOUT_BOX stays filled and that line warns the user instead.
        if saved_default is not None:
            restore_default_printer(saved_default)
        if word is not None:
            word.Quit()
    return wait_for_file(output, deadline)


def print_excel(path, device, output, deadline):
    import win32com.client

    excel = win32com.client.DispatchEx("Excel.Application")
    excel.Visible = False
    excel.DisplayAlerts = False
    note_process_pid(excel)
    try:
        wb = excel.Workbooks.Open(path, ReadOnly=True)
        try:
            kwargs = {}
            if device:
                # Excel's PrintOut takes the printer on the call itself; there is
                # no ActivePrinter to read back, so no read-back refusal here.
                kwargs["ActivePrinter"] = device
            if output:
                kwargs["PrintToFile"] = True
                kwargs["PrToFileName"] = output
            wb.Worksheets(1).PrintOut(**kwargs)
        finally:
            wb.Close(SaveChanges=False)
    finally:
        excel.Quit()
    return wait_for_file(output, deadline)


def print_ppt(path, device, output, deadline):
    import win32com.client

    ppt = win32com.client.DispatchEx("PowerPoint.Application")
    note_process_pid(ppt)
    try:
        if device:
            ppt.ActivePrinter = device
        pres = ppt.Presentations.Open(path, ReadOnly=True, Untitled=False, WithWindow=False)
        try:
            # PowerPoint's PrintToFile is the OUTPUT FILE NAME, not a boolean.
            if output:
                pres.PrintOut(PrintToFile=output)
            else:
                pres.PrintOut()
        finally:
            pres.Close()
    finally:
        ppt.Quit()
    return wait_for_file(output, deadline)


HANDLERS = {
    ".docx": print_word,
    ".docm": print_word,
    ".xlsx": print_excel,
    ".xlsm": print_excel,
    ".pptx": print_ppt,
}


def run_print(fn, timeout):
    """Run fn in a daemon thread under `timeout`; never wait longer.

    Returns (value, error, timed_out). A COM call that hangs is abandoned with
    the process: the caller prints the timeout line and exits, because the
    stuck call holds Word's lock and a clean shutdown would wait for it forever.
    """
    box = {}

    def worker():
        try:
            import pythoncom

            pythoncom.CoInitialize()
            try:
                box["value"] = fn()
            finally:
                pythoncom.CoUninitialize()
        except BaseException as exc:  # one line out of the thread, never a traceback
            box["error"] = exc

    thread = threading.Thread(target=worker, daemon=True)
    thread.start()
    thread.join(timeout)
    if thread.is_alive():
        return None, None, True
    return box.get("value"), box.get("error"), False


def main():
    args = sys.argv[1:]
    mode = None
    pattern = None
    printer = None
    output = None
    timeout = DEFAULT_TIMEOUT
    i = 0
    while i < len(args):
        arg = args[i]
        if arg == "--printer" and i + 1 < len(args):
            printer = args[i + 1]
            i += 2
        elif arg == "--output" and i + 1 < len(args):
            output = args[i + 1]
            i += 2
        elif arg == "--timeout" and i + 1 < len(args):
            try:
                timeout = float(args[i + 1])
            except ValueError:
                return fail("--timeout needs a number of seconds, got %r" % (args[i + 1],))
            i += 2
        elif mode is None:
            mode = arg
            i += 1
        elif pattern is None:
            pattern = arg
            i += 1
        else:
            print(__doc__)
            return 1
    if mode not in ("resolve", "open", "print"):
        print(__doc__)
        return 1
    if (printer or output or timeout != DEFAULT_TIMEOUT) and mode != "print":
        return fail("--printer/--output/--timeout apply to print only")
    if timeout <= 0:
        return fail("--timeout must be positive, got %s" % (timeout,))
    hits = sorted(glob.glob(pattern))
    if not hits:
        print("NO MATCH for " + pattern)
        return 1
    if len(hits) > 1:
        print("%d files match — narrow the pattern. Candidates:" % len(hits))
        for h in hits:
            print("  " + h)
        return 1
    path = os.path.abspath(hits[0])
    print("FILE: " + path)
    if mode == "resolve":
        return 0
    if mode == "open":
        try:
            os.startfile(path)
        except OSError as exc:
            return fail("FAILED: %r" % (exc,))
        print("opened with the default app")
        return 0

    ext = os.path.splitext(path)[1].lower()
    if ext not in HANDLERS:
        if printer or output:
            return fail(
                "REFUSED: --printer/--output need Word, Excel or PowerPoint; the shell "
                "print verb always uses the system default printer and takes no output file"
            )
        started = time.monotonic()
        try:
            os.startfile(path, "print")
        except OSError as exc:
            return fail("FAILED: %r" % (exc,))
        elapsed = time.monotonic() - started
        print(
            'PRINTED: printer "%s" (system default), no output file, handed to the '
            "driver in %.1f s — the driver may still be previewing"
            % (default_printer_name(), elapsed)
        )
        print(NEXT_STEP)
        return 0

    if ext == ".pptx" and printer:
        return fail(
            "REFUSED: PowerPoint cannot be given a printer from here (its "
            "Application.ActivePrinter is read-only); print without --printer, or set "
            "the printer inside PowerPoint first"
        )
    device = None
    if printer:
        device = resolve_printer_device(printer)
        if device is None:
            return fail(
                'REFUSED: no printer named "%s"; installed: %s' % (printer, ", ".join(printer_names()))
            )
    out_abs = os.path.abspath(output) if output else None
    if out_abs and not os.path.isdir(os.path.dirname(out_abs)):
        return fail("REFUSED: %s is not a directory" % (os.path.dirname(out_abs),))

    label = '"%s"' % (printer or default_printer_name())
    started = time.monotonic()
    deadline = started + timeout
    value, error, timed_out = run_print(
        lambda: HANDLERS[ext](path, device, out_abs, deadline), timeout + 2
    )
    elapsed = time.monotonic() - started
    if timed_out:
        where = (
            "output %s — a partial PDF may sit there" % (out_abs,)
            if out_abs
            else "print-to-device"
        )
        line = "TIMEOUT: printer %s still working after %.0f s (%s)" % (label, timeout, where)
        extras = []
        saved = TIMEOUT_BOX.get("saved_default")
        if saved:
            extras.append(default_printer_note(device, saved))
        pid = TIMEOUT_BOX.get("pid")
        if pid:
            extras.append(
                "a hidden Office process (pid %s) may be holding a dialog — "
                "close it if nothing appears" % pid
            )
        if extras:
            line += "; " + "; ".join(extras)
        print(line)
        print(NEXT_STEP)
        # os._exit skips the stdout buffer's own flush, so flush AFTER the lines.
        sys.stdout.flush()
        os._exit(1)
    if error is not None:
        # A saved default still in TIMEOUT_BOX means the restore in print_word
        # did not happen or failed; print_word pops it when it succeeds.
        if isinstance(error, PrinterNotTaken):
            return fail("%s%s" % (str(error), leftover_default_printer_suffix(device)))
        line = "FAILED: printer %s: %s" % (label, " ".join(str(error).split()))
        return fail(line + leftover_default_printer_suffix(device))
    # Every outcome line carries the suffix: a print that succeeded, or printed
    # nothing, says nothing about whether the Windows default came back (BL-100).
    if out_abs and not value:
        print(
            "no file appeared at %s: printer %s ran %.1f s%s"
            % (out_abs, label, elapsed, leftover_default_printer_suffix(device))
        )
        print(NEXT_STEP)
        return 1
    if out_abs:
        print(
            "PRINTED: printer %s, output %s, elapsed %.1f s%s"
            % (label, out_abs, elapsed, leftover_default_printer_suffix(device))
        )
        return 0
    queued = queued_job_count(printer or default_printer_name())
    if queued:
        print(
            "PRINTED: printer %s, no output file (print-to-device), elapsed %.1f s — "
            "%d job(s) still in the queue%s"
            % (label, elapsed, queued, leftover_default_printer_suffix(device))
        )
        print(NEXT_STEP)
    else:
        print(
            "PRINTED: printer %s, no output file (print-to-device), elapsed %.1f s%s"
            % (label, elapsed, leftover_default_printer_suffix(device))
        )
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # one honest line, never a traceback, out of main
        print("FAILED: %r" % (exc,))
        sys.exit(1)