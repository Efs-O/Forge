#!/usr/bin/env python3
"""Scan Forge's own WARN and ERROR lines out of the VS Code output logs.

VS Code keeps every output channel on disk, so Forge's log needs no reader of its
own: `%APPDATA%/Code/logs/<session>/window<N>/exthost/output_logging_<ts>/<n>-Forge.log`.
Each line is `[<ISO time>] [<LEVEL>] <message>` (`src/util/logger.ts`); a line without
that prefix is a continuation of the one before it (a message that contained a newline).

All the counting happens here, in standard-library Python, so a scheduled model run
only has to read three files and decide. Every value this script writes has been
through `normalise()` first: no raw log line reaches an output file, which is what
keeps a secret that once landed in a log out of the report. The one exception is a
timestamp field, emitted from the parsed value rather than from the text.

Outputs, written in this order (the cutoff LAST on purpose):
  `log_signatures.tsv`  one row per signature, sorted by count
  `log_summary.txt`     totals and the top signatures
  `scan_cutoff.txt`     the newest timestamp read. A run that dies before this write
                        leaves no cutoff, so the next run re-reads the same window.

Exit codes: 0 ok, 2 bad arguments or a missing named file, 3 a bad input file.
"""

from __future__ import annotations

import argparse
import os
import re
import sys
from datetime import date, datetime, timezone
from pathlib import Path

EXIT_OK = 0
EXIT_ARGS = 2
EXIT_INPUT = 3

LEVELS_KEPT = ("WARN", "ERROR")
UNKNOWN_VERSION = "unknown"

PLACEHOLDER_DIGITS = "<n>"
PLACEHOLDER_ID = "<id>"
PLACEHOLDER_STRING = "<str>"
PLACEHOLDER_PATH = "<path>"
PLACEHOLDER_URL = "<url>"
PLACEHOLDER_BLOB = "<blob>"

# A log line: `[2026-12-02T23:18:55.710Z] [WARN] <message>`. The fraction of a second
# is optional so a hand-written fixture can leave it out. Any other line starts as a
# continuation of the entry before it.
LINE_RE = re.compile(
    r"^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\] \[([A-Z]+)\] (.*)$"
)

# Forge's own version, printed on the activation line. A file logged by a build that
# predates that line carries no version and counts as `unknown`.
ACTIVATION_RE = re.compile(r"^Forge activating \(v(\d+(?:\.\d+)*(?:-[0-9A-Za-z.+-]+)?)\)$")

EXPECTED_FIELDS = 3
HISTORY_FIELDS = 8
SIGNATURE_FIELDS = 9
HISTORY_HEADER = "\t".join(
    [
        "date",
        "window_start",
        "cutoff",
        "warn",
        "error",
        "signatures",
        "unexpected",
        "new_vs_prev",
    ]
)
SIGNATURE_HEADER = "\t".join(
    [
        "level",
        "signature",
        "count",
        "files",
        "first_seen",
        "last_seen",
        "versions",
        "expected",
        "example",
    ]
)

MAX_EXAMPLE_CHARS = 500
MAX_SUMMARY_SIGNATURE_CHARS = 160


# ── normalisation ───────────────────────────────────────────────────────────
# Order matters. A quoted value is replaced before paths and blobs, so a token typed
# between quotes cannot survive; the blob rule then covers an unquoted one, and the
# catch-all at the end covers anything the earlier rules were too narrow for. The
# digit rule runs last so `elapsed_ms=15003` reads as `elapsed_ms=<n>` instead of
# having its digits swallowed by the hex-id rule.

URL_RE = re.compile(r"(?:https?|ws|wss|ftp)://[^\s\"'<>]+", re.IGNORECASE)
QUOTED_RE = re.compile(r'"[^"\n]*"')
WINDOWS_PATH_RE = re.compile(
    r"""(?<![\w.-])(?:\\\\[A-Za-z0-9._$-]+\\[^\\\s"']*|[A-Za-z]:[\\/][^\s"']*|/[A-Za-z]:[^\s"']*)"""
)
POSIX_PATH_RE = re.compile(
    r"(?<![\w./~-])(?:(?:/[A-Za-z0-9._+-]+){2,}|(?:[A-Za-z0-9._+-]+/){2,}[A-Za-z0-9._+-]*)"
)
# A Windows path whose name holds a space (`N:\vs code apps\Forge\.forge\sessions\x`)
# is matched by the drive letter only up to that space, so its tail is left behind. Two
# backslash-separated segments are a path wherever they start, so the tail goes too.
BACKSLASH_TAIL_RE = re.compile(r"(?<![\w\\])(?:[^\"'\\\s]+\\){2,}[^\"'\\\s]*")
UUID_RE = re.compile(
    r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b"
)
HEX_ID_RE = re.compile(r"\b[0-9a-fA-F]{8,}\b")
BLOB_RE = re.compile(r"[A-Za-z0-9+/]{20,}={0,8}")
DIGITS_RE = re.compile(r"\d+")
# Last resort: any 40+ run of token-ish characters still standing is a blob.
CATCHALL_RE = re.compile(r"[A-Za-z0-9+/=_-]{40,}")


def _url_repl(match: re.Match) -> str:
    """Replace a URL, leaving prose punctuation that ran after it out of the match."""
    url = match.group(0)
    tail = ""
    while url and url[-1] in ".,;:!?)]":
        tail = url[-1] + tail
        url = url[:-1]
    return PLACEHOLDER_URL + tail


def _hex_id_repl(match: re.Match) -> str:
    """A hex-looking token becomes an id; a pure-digit run is left for `<n>`."""
    return PLACEHOLDER_DIGITS if match.group(0).isdigit() else PLACEHOLDER_ID


def _blob_repl(match: re.Match) -> str:
    """Replace a base64-looking run. A 20+ letter word is prose, not a token, so a
    blob must carry at least one digit or one of the base64-only characters."""
    run = match.group(0)
    if not any(character.isdigit() or character in "+/=" for character in run):
        return run
    return PLACEHOLDER_BLOB


def normalise(text: str) -> str:
    """Turn one log message into its signature: the same text with every value that
    changes between occurrences replaced by a placeholder, and every tab or newline
    flattened so the result fits in one tab-separated field.

    A leading `[Tag]` is kept: it names the module that logged the line.
    """
    out = text
    out = URL_RE.sub(_url_repl, out)
    out = QUOTED_RE.sub(PLACEHOLDER_STRING, out)
    out = WINDOWS_PATH_RE.sub(PLACEHOLDER_PATH, out)
    out = BACKSLASH_TAIL_RE.sub(PLACEHOLDER_PATH, out)
    out = POSIX_PATH_RE.sub(PLACEHOLDER_PATH, out)
    out = UUID_RE.sub(PLACEHOLDER_ID, out)
    out = HEX_ID_RE.sub(_hex_id_repl, out)
    out = BLOB_RE.sub(_blob_repl, out)
    out = DIGITS_RE.sub(PLACEHOLDER_DIGITS, out)
    out = CATCHALL_RE.sub(PLACEHOLDER_BLOB, out)
    return out.replace("\t", " ").replace("\r", " ").replace("\n", " ")


# ── small helpers ───────────────────────────────────────────────────────────


class ScanError(Exception):
    """An argument or an input file this run cannot go on with."""

    def __init__(self, code: int, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def parse_timestamp(text: str) -> datetime:
    """Parse the logger's UTC timestamp. `datetime.fromisoformat` on Python 3.10
    refuses the trailing `Z`, so it becomes an explicit offset here."""
    candidate = text.strip()
    if candidate.endswith("Z"):
        candidate = candidate[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(candidate)
    except ValueError as error:
        raise ScanError(EXIT_INPUT, f"unparseable timestamp {text.strip()!r}") from error
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def format_timestamp(parsed: datetime) -> str:
    """Render a timestamp the way the log writes it, so a cutoff file reads back in."""
    return parsed.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def read_text_lines(path: Path, missing_code: int) -> list[tuple[int, str]]:
    """Read a file as `(line_number, text)` pairs. A missing file exits with
    `missing_code`; a file that is not valid UTF-8 stops the run rather than being
    half-read."""
    try:
        raw = path.read_bytes()
    except FileNotFoundError as error:
        raise ScanError(missing_code, f"{path} does not exist") from error
    except OSError as error:
        raise ScanError(missing_code, f"cannot read {path}: {error}") from error
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as error:
        raise ScanError(EXIT_INPUT, f"{path} is not valid UTF-8: {error}") from error
    return [(index + 1, line) for index, line in enumerate(text.splitlines())]


# ── logs root and file discovery ────────────────────────────────────────────

LOG_FILE_RE = re.compile(r"^\d+-Forge\.log$")


def default_logs_root() -> Path:
    """`%APPDATA%/Code/logs`. Where `APPDATA` is unset (Linux, macOS) there is no
    default to guess, so `--logs-root` is required."""
    appdata = os.environ.get("APPDATA")
    if not appdata:
        raise ScanError(
            EXIT_ARGS,
            "APPDATA is not set, so there is no default logs root: pass --logs-root",
        )
    return Path(appdata) / "Code" / "logs"


def discover_log_files(root: Path) -> tuple[list[Path], int]:
    """Every `<n>-Forge.log` under `<root>/*/window*/exthost/output_logging_*/`, plus
    the number of files left out of that set.

    The engine channels that sit beside Forge's log (`<n>-Forge - <model> log.log`)
    are llama-server output, not Forge's log, and the name filter leaves them out. The
    tree is walked with `scandir` rather than globbed, so a bracket or a space in
    `%APPDATA%` cannot be read as a wildcard. Both lists are sorted, so two runs over
    the same logs agree.
    """
    forge_files: list[Path] = []
    skipped = 0
    for session in _subdirectories(root):
        for window in _subdirectories(session):
            if not window.name.startswith("window"):
                continue
            exthost = window / "exthost"
            if not exthost.is_dir():
                continue
            for channel_folder in _subdirectories(exthost):
                if not channel_folder.name.startswith("output_logging_"):
                    continue
                for entry in _files(channel_folder):
                    if LOG_FILE_RE.match(entry.name):
                        forge_files.append(entry)
                    else:
                        skipped += 1
    return sorted(forge_files, key=str), skipped


def _subdirectories(folder: Path) -> list[Path]:
    try:
        with os.scandir(folder) as entries:
            return sorted((Path(entry.path) for entry in entries if entry.is_dir()), key=str)
    except OSError:
        return []


def _files(folder: Path) -> list[Path]:
    try:
        with os.scandir(folder) as entries:
            return sorted((Path(entry.path) for entry in entries if entry.is_file()), key=str)
    except OSError:
        return []


# ── reading one log file ────────────────────────────────────────────────────


class Entry:
    """One kept warning: its timestamp, level, message and the file it came from."""

    def __init__(self, timestamp: datetime, level: str, message: str, path: Path) -> None:
        self.timestamp = timestamp
        self.level = level
        self.message = message
        self.path = path


class FileRead:
    """What one log file contributed."""

    entries: list[Entry]
    versions: set[str]
    lines_read = 0
    entries_seen = 0
    orphan_continuations = 0
    newest: datetime | None = None


def read_log_file(path: Path) -> FileRead:
    """Read one Forge log file: its WARN and ERROR entries (continuation lines joined
    onto the entry before them), the versions on its activation lines, how many lines
    and entries it held, and its newest timestamp at any level.

    The newest timestamp covers every level, not only the kept ones: a cutoff that
    stopped at the last warning would make the next run re-parse this window's INFO
    lines forever.
    """
    read = FileRead()
    read.entries = []
    read.versions = set()
    current: Entry | None = None
    current_kept = False
    try:
        handle = path.open("r", encoding="utf-8", errors="replace")
    except OSError as error:
        raise ScanError(EXIT_INPUT, f"cannot read {path}: {error}") from error
    with handle:
        for raw_line in handle:
            read.lines_read += 1
            line = raw_line.rstrip("\n").rstrip("\r")
            match = LINE_RE.match(line)
            if match:
                read.entries_seen += 1
                timestamp = parse_timestamp(match.group(1))
                level = match.group(2).upper()
                message = match.group(3)
                if read.newest is None or timestamp > read.newest:
                    read.newest = timestamp
                activation = ACTIVATION_RE.match(message)
                if activation:
                    read.versions.add(activation.group(1))
                current = Entry(timestamp, level, message, path)
                current_kept = level in LEVELS_KEPT
                if current_kept:
                    read.entries.append(current)
                continue
            # No log prefix: a continuation of the entry before it. A file that starts
            # with one has nothing to attach it to, so it joins no entry.
            if current is not None and line.strip():
                if current_kept:
                    current.message = current.message + " " + line.strip()
            elif current is None and line.strip():
                # A file that starts mid-message: VS Code cut a line in two at a
                # rotation. Counted, so a scan never quietly loses log text.
                read.orphan_continuations += 1
    return read


# ── input files: expected list, cutoff, history ─────────────────────────────


def load_expected(path: Path) -> dict[str, str]:
    """Read the known-noise list: TSV `signature<TAB>reason<TAB>added (YYYY-MM-DD)`.

    Blank lines and `#` comments are allowed. Any other row with the wrong number of
    columns, or an unreadable added date, stops the run naming file and line: a
    silently skipped row would mark its signature unexpected all over again."""
    expected: dict[str, str] = {}
    for line_number, line in read_text_lines(path, EXIT_ARGS):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        fields = line.split("\t")
        if len(fields) != EXPECTED_FIELDS:
            raise ScanError(
                EXIT_INPUT,
                f"{path}:{line_number}: expected {EXPECTED_FIELDS} tab-separated columns,"
                f" found {len(fields)}",
            )
        signature, reason, added = (field.strip() for field in fields)
        if not signature:
            raise ScanError(EXIT_INPUT, f"{path}:{line_number}: empty signature")
        try:
            date.fromisoformat(added)
        except ValueError:
            raise ScanError(
                EXIT_INPUT, f"{path}:{line_number}: added is not YYYY-MM-DD ({added!r})"
            ) from None
        expected[signature] = reason
    return expected


def read_cutoff(path: Path) -> datetime:
    """Read `scan_cutoff.txt`: exactly one timestamp. Anything else stops the run."""
    content = [line.strip() for _, line in read_text_lines(path, EXIT_ARGS) if line.strip()]
    if not content:
        raise ScanError(EXIT_INPUT, f"{path}: empty, expected one timestamp")
    if len(content) > 1:
        raise ScanError(EXIT_INPUT, f"{path}: expected one timestamp, found {len(content)}")
    return parse_timestamp(content[0])


def validate_history(path: Path) -> None:
    """Check an existing `history.tsv` before anything is written to it. A torn last
    line is reported by the run after it, which is what the crash ledger promises."""
    for line_number, line in read_text_lines(path, EXIT_ARGS):
        if line_number == 1:
            if line != HISTORY_HEADER:
                raise ScanError(
                    EXIT_INPUT,
                    f"{path}:1: expected the history header, found {line!r}",
                )
            continue
        if not line.strip():
            continue
        fields = line.split("\t")
        if len(fields) != HISTORY_FIELDS:
            raise ScanError(
                EXIT_INPUT,
                f"{path}:{line_number}: expected {HISTORY_FIELDS} tab-separated columns,"
                f" found {len(fields)}",
            )
        for index in (3, 4, 5, 6):
            if not fields[index].strip().isdigit():
                raise ScanError(
                    EXIT_INPUT,
                    f"{path}:{line_number}: column {index + 1} is not a number"
                    f" ({fields[index]!r})",
                )
        last = fields[7].strip()
        if last != "-" and not last.isdigit():
            raise ScanError(
                EXIT_INPUT,
                f"{path}:{line_number}: column 8 must be a number or '-' ({last!r})",
            )


def load_prev_signatures(prev_dir: Path) -> set[str]:
    """The signatures the previous run listed, so a new one can be named."""
    path = prev_dir / "log_signatures.tsv"
    found: set[str] = set()
    for line_number, line in read_text_lines(path, EXIT_ARGS):
        if line_number == 1 or not line.strip():
            continue
        fields = line.split("\t")
        if len(fields) != SIGNATURE_FIELDS:
            raise ScanError(
                EXIT_INPUT,
                f"{path}:{line_number}: expected {SIGNATURE_FIELDS} tab-separated columns,"
                f" found {len(fields)}",
            )
        found.add(fields[1])
    return found


# ── grouping lines into signatures ──────────────────────────────────────────


class SignatureRow:
    """One `(level, signature)` and everything seen for it."""

    def __init__(self, level: str, signature: str) -> None:
        self.level = level
        self.signature = signature
        self.count = 0
        self.paths: set[Path] = set()
        self.versions: set[str] = set()
        self.first_seen: datetime | None = None
        self.last_seen: datetime | None = None
        self.example = ""

    def add(self, entry: Entry, versions: set[str]) -> None:
        self.count += 1
        self.paths.add(entry.path)
        self.versions |= versions
        if self.first_seen is None or entry.timestamp < self.first_seen:
            self.first_seen = entry.timestamp
        if self.last_seen is None or entry.timestamp > self.last_seen:
            self.last_seen = entry.timestamp
        if not self.example:
            example = normalise(entry.message)
            self.example = (
                example[:MAX_EXAMPLE_CHARS] + " ..."
                if len(example) > MAX_EXAMPLE_CHARS
                else example
            )

    def expected_flag(self, expected: dict[str, str]) -> str:
        return "yes" if self.signature in expected else "no"


def group_signatures(
    entries: list[Entry], versions_by_file: dict[Path, set[str]], expected: dict[str, str]
) -> list[SignatureRow]:
    """One row per `(level, signature)`, sorted by count then signature, so two runs
    over the same logs write the same file."""
    rows: dict[tuple[str, str], SignatureRow] = {}
    for entry in entries:
        key = (entry.level, normalise(entry.message))
        row = rows.get(key)
        if row is None:
            row = SignatureRow(key[0], key[1])
            rows[key] = row
        row.add(entry, versions_by_file.get(entry.path, {UNKNOWN_VERSION}))
    return sorted(rows.values(), key=lambda row: (-row.count, row.signature))


def level_total(rows: list[SignatureRow], level: str) -> int:
    return sum(row.count for row in rows if row.level == level)


# ── writing the outputs ─────────────────────────────────────────────────────


def write_signatures_tsv(out_dir: Path, rows: list[SignatureRow], expected: dict[str, str]) -> Path:
    path = out_dir / "log_signatures.tsv"
    with path.open("w", encoding="utf-8", newline="\n") as handle:
        handle.write(SIGNATURE_HEADER + "\n")
        for row in rows:
            handle.write(
                "\t".join(
                    [
                        row.level,
                        row.signature,
                        str(row.count),
                        str(len(row.paths)),
                        format_timestamp(row.first_seen) if row.first_seen else "-",
                        format_timestamp(row.last_seen) if row.last_seen else "-",
                        ",".join(sorted(row.versions)) or UNKNOWN_VERSION,
                        row.expected_flag(expected),
                        row.example,
                    ]
                )
                + "\n"
            )
    return path


def write_summary(
    out_dir: Path,
    *,
    window_start: datetime,
    cutoff: datetime | None,
    files_read: int,
    files_skipped: int,
    lines_read: int,
    entries_seen: int,
    rows: list[SignatureRow],
    expected: dict[str, str],
    orphan_continuations: int,
    new_signatures: list[str] | None,
) -> Path:
    path = out_dir / "log_summary.txt"
    unexpected_rows = [row for row in rows if row.expected_flag(expected) == "no"]
    lines = [
        "Forge log scan summary",
        f"window_start           {format_timestamp(window_start)}",
        f"cutoff                 {format_timestamp(cutoff) if cutoff else 'none (no timestamp read)'}",
        f"files_read             {files_read}",
        f"files_skipped          {files_skipped} (not named <n>-Forge.log)",
        f"lines_read             {lines_read}",
        f"entries_parsed         {entries_seen}",
        f"continuations_dropped  {orphan_continuations} (a log file that starts mid-message)",
        f"lines_kept             {level_total(rows, 'WARN') + level_total(rows, 'ERROR')}",
        f"warn_total             {level_total(rows, 'WARN')}",
        f"error_total            {level_total(rows, 'ERROR')}",
        f"signatures             {len(rows)}",
        f"expected_signatures    {len(rows) - len(unexpected_rows)}",
        f"unexpected_signatures  {len(unexpected_rows)}",
        "",
        "top 10 signatures:",
    ]
    lines.extend(_top_block(rows))
    lines.extend(["", "top 10 unexpected signatures:"])
    lines.extend(_top_block(unexpected_rows))
    if new_signatures is not None:
        lines.extend(["", f"new since the previous run ({len(new_signatures)}):"])
        for signature in new_signatures[:20]:
            lines.append(f"  {signature}")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


def _top_block(rows: list[SignatureRow]) -> list[str]:
    if not rows:
        return ["  (none)"]
    block = []
    for row in rows[:10]:
        signature = row.signature
        if len(signature) > MAX_SUMMARY_SIGNATURE_CHARS:
            signature = signature[:MAX_SUMMARY_SIGNATURE_CHARS] + " ..."
        block.append(f"  {row.count:>6}  {row.level:<5}  {signature}")
    return block


def write_cutoff(out_dir: Path, cutoff: datetime | None) -> Path | None:
    """Write `scan_cutoff.txt`. This is the LAST write of a run, and leaving it out on
    purpose is what makes an aborted window get read again."""
    if cutoff is None:
        return None
    path = out_dir / "scan_cutoff.txt"
    path.write_text(format_timestamp(cutoff) + "\n", encoding="utf-8")
    return path


def append_history(
    path: Path,
    *,
    run_date: date,
    window_start: datetime,
    cutoff: datetime | None,
    rows: list[SignatureRow],
    expected: dict[str, str],
    new_vs_prev: int | str,
) -> None:
    """Append the one row this run measured. The file is created with its header on the
    first run; an existing one is validated before the append."""
    if path.exists():
        validate_history(path)
    creating = not path.exists()
    unexpected = sum(1 for row in rows if row.expected_flag(expected) == "no")
    with path.open("a", encoding="utf-8", newline="\n") as handle:
        if creating:
            handle.write(HISTORY_HEADER + "\n")
        handle.write(
            "\t".join(
                [
                    run_date.isoformat(),
                    format_timestamp(window_start),
                    format_timestamp(cutoff) if cutoff else "-",
                    str(level_total(rows, "WARN")),
                    str(level_total(rows, "ERROR")),
                    str(len(rows)),
                    str(unexpected),
                    str(new_vs_prev),
                ]
            )
            + "\n"
        )


# ── main ────────────────────────────────────────────────────────────────────


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="scan_forge_logs.py",
        description="Group Forge's WARN and ERROR lines in the VS Code logs by signature.",
    )
    parser.add_argument(
        "--out", required=True, help="folder to write the output files into"
    )
    since = parser.add_mutually_exclusive_group(required=True)
    since.add_argument("--since", help="window start date, YYYY-MM-DD (read as UTC midnight)")
    since.add_argument(
        "--since-cutoff",
        metavar="FILE",
        help="file holding one timestamp (a previous scan_cutoff.txt) to read after",
    )
    parser.add_argument(
        "--logs-root", help="default %APPDATA%/Code/logs; required where APPDATA is unset"
    )
    parser.add_argument("--expected", metavar="FILE", help="known-noise signature list (TSV)")
    parser.add_argument("--history", metavar="FILE", help="append one history row here")
    parser.add_argument(
        "--prev", metavar="DIR", help="previous run's OUT folder, to name new signatures"
    )
    return parser


def resolve_window_start(args: argparse.Namespace) -> datetime:
    if args.since_cutoff:
        return read_cutoff(Path(args.since_cutoff))
    text = args.since.strip()
    try:
        parsed = date.fromisoformat(text)
    except ValueError:
        raise ScanError(
            EXIT_ARGS, f"--since {text!r} is not YYYY-MM-DD"
        ) from None
    return datetime(parsed.year, parsed.month, parsed.day, tzinfo=timezone.utc)


def run(args: argparse.Namespace) -> int:
    window_start = resolve_window_start(args)
    root = Path(args.logs_root) if args.logs_root else default_logs_root()
    if not root.is_dir():
        raise ScanError(EXIT_ARGS, f"logs root {root} does not exist")
    out_dir = Path(args.out)
    try:
        out_dir.mkdir(parents=True, exist_ok=True)
    except OSError as error:
        raise ScanError(EXIT_ARGS, f"cannot create --out {out_dir}: {error}") from error

    expected = load_expected(Path(args.expected)) if args.expected else {}
    history_path = Path(args.history) if args.history else None
    if history_path is not None and history_path.exists():
        # A first run creates the file, so there is nothing to validate yet.
        validate_history(history_path)
    prev_signatures = load_prev_signatures(Path(args.prev)) if args.prev else None

    log_files, files_skipped = discover_log_files(root)
    entries: list[Entry] = []
    versions_by_file: dict[Path, set[str]] = {}
    lines_read = 0
    entries_seen = 0
    orphan_continuations = 0
    newest: datetime | None = None
    for path in log_files:
        read = read_log_file(path)
        versions_by_file[path] = read.versions or {UNKNOWN_VERSION}
        lines_read += read.lines_read
        entries_seen += read.entries_seen
        orphan_continuations += read.orphan_continuations
        if read.newest is not None and (newest is None or read.newest > newest):
            newest = read.newest
        for entry in read.entries:
            if entry.timestamp > window_start:
                entries.append(entry)

    rows = group_signatures(entries, versions_by_file, expected)
    unexpected_rows = [row for row in rows if row.expected_flag(expected) == "no"]
    new_signatures: list[str] | None = None
    new_vs_prev: int | str = "-"
    if prev_signatures is not None:
        new_signatures = [
            row.signature for row in unexpected_rows if row.signature not in prev_signatures
        ]
        new_vs_prev = len(new_signatures)

    write_signatures_tsv(out_dir, rows, expected)
    write_summary(
        out_dir,
        window_start=window_start,
        cutoff=newest,
        files_read=len(log_files),
        files_skipped=files_skipped,
        lines_read=lines_read,
        entries_seen=entries_seen,
        rows=rows,
        expected=expected,
        orphan_continuations=orphan_continuations,
        new_signatures=new_signatures,
    )
    # History lands before the cutoff: a torn history row then still leaves this window
    # to be read again, which is the safer of the two orders.
    if history_path is not None:
        append_history(
            history_path,
            run_date=datetime.now(timezone.utc).date(),
            window_start=window_start,
            cutoff=newest,
            rows=rows,
            expected=expected,
            new_vs_prev=new_vs_prev,
        )
    cutoff_path = write_cutoff(out_dir, newest)

    print(
        f"files read {len(log_files)}, lines kept "
        f"{level_total(rows, 'WARN') + level_total(rows, 'ERROR')} "
        f"(warn {level_total(rows, 'WARN')}, error {level_total(rows, 'ERROR')}), "
        f"signatures {len(rows)}, unexpected {len(unexpected_rows)}"
    )
    print(f"wrote {out_dir / 'log_signatures.tsv'}")
    print(f"wrote {out_dir / 'log_summary.txt'}")
    if cutoff_path is not None:
        print(f"wrote {cutoff_path}")
    else:
        print("no timestamp read, so scan_cutoff.txt was not written")
    return EXIT_OK


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return run(args)
    except ScanError as error:
        print(f"error: {error.message}", file=sys.stderr)
        return error.code


if __name__ == "__main__":
    sys.exit(main())
