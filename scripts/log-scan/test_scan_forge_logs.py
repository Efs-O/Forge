#!/usr/bin/env python3
"""Unit tests for scan_forge_logs.py.

Run: python -m unittest scripts/log-scan/test_scan_forge_logs.py -v

Every fixture is a real log tree written to a temp folder, so the same code path that
reads `%APPDATA%/Code/logs` is what these tests exercise.
"""

import contextlib
import io
import os
import re
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import scan_forge_logs as scan  # noqa: E402

TOKENISH_RUN_RE = re.compile(r"[A-Za-z0-9+/=_-]{40,}")


def log_line(timestamp: str, level: str, message: str) -> str:
    """One line in the format `src/util/logger.ts` writes."""
    return f"[{timestamp}] [{level}] {message}"


class ScannerTestCase(unittest.TestCase):
    """Shared fixture setup: a logs tree, an out folder, and a runner that keeps the
    scanner's stdout and stderr out of the test log unless a case asks for them."""

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="logscan-test-"))
        self.logs_root = self.tmp / "logs"
        self.out = self.tmp / "out"

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write_log(self, relative: str, lines: list[str]) -> Path:
        path = self.logs_root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
        return path

    def channel(self, index: int = 1, session: str = "20261201T100000", window: str = "window1") -> str:
        return f"{session}/{window}/exthost/output_logging_20261201T100001/{index}-Forge.log"

    def run_scanner(self, extra: list[str] | None = None) -> tuple[int, str, str]:
        """Run `main` and return `(exit code, stdout, stderr)`."""
        argv = ["--out", str(self.out), "--logs-root", str(self.logs_root)] + (extra or [])
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = scan.main(argv)
        return code, stdout.getvalue(), stderr.getvalue()

    def read_out(self, name: str) -> str:
        return (self.out / name).read_text(encoding="utf-8")

    def assert_summary_line(self, key: str, value: str) -> None:
        """Match one summary field regardless of how wide the label column is padded."""
        summary = self.read_out("log_summary.txt")
        match = re.search(rf"^{re.escape(key)}\s+(.+)$", summary, re.MULTILINE)
        self.assertIsNotNone(match, f"{key} missing from the summary")
        self.assertEqual(match.group(1).strip(), value)

    def signature_rows(self) -> list[list[str]]:
        lines = self.read_out("log_signatures.tsv").splitlines()
        return [line.split("\t") for line in lines[1:] if line.strip()]


class TestNormalise(ScannerTestCase):
    def test_each_placeholder_kind_once(self) -> None:
        """One of every placeholder the plan names, in one message."""
        cases = [
            ("port 8799 in use", "port <n> in use"),
            (
                "abort conversation=3ea1360e-2b4f-49a0-b14a-563de6cd5414",
                "abort conversation=<id>",
            ),
            ("token deadbeefcafe rejected", "token <id> rejected"),
            ('MCP server "halluscribe" tool "get_digest"', "MCP server <str> tool <str>"),
            ("read src/util/logger.ts:33 failed", "read <path>:<n> failed"),
            ("write C:/Users/x/AppData/Code failed", "write <path> failed"),
            (
                "skipped N:\\vs code apps\\Forge\\.forge\\sessions\\deadbeef.jsonl lines",
                "skipped <path> code <path> lines",
            ),
            (
                "two engines on http://127.0.0.1:8091 differ",
                "two engines on <url> differ",
            ),
            ("kept Zm9vYmFyYmF6c3R1ZmJhYm1h=", "kept <blob>"),
        ]
        for message, expected in cases:
            with self.subTest(message=message):
                self.assertEqual(scan.normalise(message), expected)

    def test_leading_tag_kept(self) -> None:
        self.assertEqual(
            scan.normalise("[ControlServer] port 8799 in use"),
            "[ControlServer] port <n> in use",
        )

    def test_tabs_and_newlines_flattened(self) -> None:
        self.assertEqual(scan.normalise("a\tb\nc"), "a b c")

    def test_long_hyphenated_token_caught_by_the_fallback(self) -> None:
        """A 40+ run that the blob rule cannot see (hyphens are not base64) must still
        not survive: this is what the acceptance grep in the brief checks."""
        token = "very-long-secret-ish-run-of-characters-0123456789"
        self.assertGreaterEqual(len(token), 40)
        self.assertNotIn(token, scan.normalise(f"refused {token} here"))


class TestReading(ScannerTestCase):
    def test_continuation_lines_join_their_entry(self) -> None:
        self.write_log(
            self.channel(),
            [
                log_line("2026-12-01T10:00:00.000Z", "INFO", "Forge activating (v0.17.243)"),
                log_line("2026-12-01T10:01:00.000Z", "WARN", "config.yaml validation failed:"),
                "  models[0]: missing field name",
                "  models[1]: unknown key",
                log_line("2026-12-01T10:02:00.000Z", "INFO", "done"),
            ],
        )
        code, _, _ = self.run_scanner(["--since", "2026-11-30"])
        self.assertEqual(code, scan.EXIT_OK)
        rows = self.signature_rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual(
            rows[0][1],
            "config.yaml validation failed: models[<n>]: missing field name models[<n>]: unknown key",
        )
        self.assertEqual(rows[0][2], "1")

    def test_engine_channel_file_is_ignored(self) -> None:
        """`<n>-Forge - <model> log.log` is llama-server output, not Forge's log."""
        self.write_log(self.channel(), [log_line("2026-12-01T10:00:00.000Z", "WARN", "forge one")])
        self.write_log(
            self.channel(2).replace("2-Forge.log", "2-Forge - strata log.log"),
            [log_line("2026-12-01T10:00:01.000Z", "WARN", "engine noise")],
        )
        code, _, _ = self.run_scanner(["--since", "2026-11-30"])
        self.assertEqual(code, scan.EXIT_OK)
        signatures = [row[1] for row in self.signature_rows()]
        self.assertEqual(signatures, ["forge one"])
        self.assert_summary_line("files_skipped", "1 (not named <n>-Forge.log)")

    def test_window_start_excludes_earlier_lines(self) -> None:
        self.write_log(
            self.channel(),
            [
                log_line("2026-11-29T23:59:59.000Z", "WARN", "old warning"),
                log_line("2026-12-01T10:00:00.000Z", "WARN", "new warning"),
            ],
        )
        code, _, _ = self.run_scanner(["--since", "2026-11-30"])
        self.assertEqual(code, scan.EXIT_OK)
        self.assertEqual([row[1] for row in self.signature_rows()], ["new warning"])

    def test_since_cutoff_is_exclusive(self) -> None:
        """A cutoff file resumes exactly where the last run stopped: the line at the
        cutoff timestamp is not read again."""
        cutoff_file = self.tmp / "cutoff.txt"
        cutoff_file.write_text("2026-12-01T10:00:00.000Z\n", encoding="utf-8")
        self.write_log(
            self.channel(),
            [
                log_line("2026-12-01T10:00:00.000Z", "WARN", "at the cutoff"),
                log_line("2026-12-01T10:00:01.000Z", "WARN", "after the cutoff"),
            ],
        )
        code, _, _ = self.run_scanner(["--since-cutoff", str(cutoff_file)])
        self.assertEqual(code, scan.EXIT_OK)
        self.assertEqual([row[1] for row in self.signature_rows()], ["after the cutoff"])

    def test_cutoff_file_bad_content_exits_3(self) -> None:
        cutoff_file = self.tmp / "cutoff.txt"
        cutoff_file.write_text("not a timestamp\n", encoding="utf-8")
        self.write_log(self.channel(), [log_line("2026-12-01T10:00:00.000Z", "WARN", "x")])
        code, _, stderr = self.run_scanner(["--since-cutoff", str(cutoff_file)])
        self.assertEqual(code, scan.EXIT_INPUT)
        self.assertIn("unparseable timestamp", stderr)

    def test_levels_below_warn_are_not_kept(self) -> None:
        self.write_log(
            self.channel(),
            [
                log_line("2026-12-01T10:00:00.000Z", "TRACE", "trace noise"),
                log_line("2026-12-01T10:00:01.000Z", "DEBUG", "debug noise"),
                log_line("2026-12-01T10:00:02.000Z", "INFO", "info noise"),
                log_line("2026-12-01T10:00:03.000Z", "ERROR", "kept"),
            ],
        )
        code, _, _ = self.run_scanner(["--since", "2026-11-30"])
        self.assertEqual(code, scan.EXIT_OK)
        rows = self.signature_rows()
        self.assertEqual([(row[0], row[1]) for row in rows], [("ERROR", "kept")])
        self.assert_summary_line("entries_parsed", "4")


class TestVersions(ScannerTestCase):
    def test_version_per_file_and_unknown(self) -> None:
        """Each file's version comes from its activation line; a file logged by a build
        that predates that line counts as `unknown`."""
        self.write_log(
            self.channel(1),
            [
                log_line("2026-12-01T10:00:00.000Z", "INFO", "Forge activating (v0.17.243)"),
                log_line("2026-12-01T10:01:00.000Z", "WARN", "shared warning"),
            ],
        )
        self.write_log(
            self.channel(2, session="20261128T123234"),
            [
                log_line("2026-11-29T10:00:00.000Z", "INFO", "Forge activating"),
                log_line("2026-12-01T11:01:00.000Z", "WARN", "shared warning"),
            ],
        )
        code, _, _ = self.run_scanner(["--since", "2026-11-30"])
        self.assertEqual(code, scan.EXIT_OK)
        rows = self.signature_rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0][6], "0.17.243,unknown")
        self.assertEqual(rows[0][3], "2")


class TestOutputs(ScannerTestCase):
    def test_write_order_cutoff_last(self) -> None:
        order: list[str] = []
        originals = {
            name: getattr(scan, name)
            for name in ("write_signatures_tsv", "write_summary", "write_cutoff")
        }

        def spy(name):
            original = originals[name]

            def wrapped(*args, **kwargs):
                order.append(name)
                return original(*args, **kwargs)

            return wrapped

        try:
            for name in originals:
                setattr(scan, name, spy(name))
            self.write_log(
                self.channel(), [log_line("2026-12-01T10:00:00.000Z", "WARN", "a warning")]
            )
            code, _, _ = self.run_scanner(["--since", "2026-11-30"])
        finally:
            for name, original in originals.items():
                setattr(scan, name, original)
        self.assertEqual(code, scan.EXIT_OK)
        self.assertEqual(
            order, ["write_signatures_tsv", "write_summary", "write_cutoff"]
        )

    def test_failure_before_the_cutoff_leaves_none(self) -> None:
        """The crash row of the plan's ledger: a run that dies before the cutoff write
        leaves the other two files and no cutoff, so the next run re-reads the window."""
        original = scan.write_cutoff

        def explode(*args, **kwargs):
            raise RuntimeError("simulated crash before the cutoff write")

        self.write_log(
            self.channel(), [log_line("2026-12-01T10:00:00.000Z", "WARN", "a warning")]
        )
        try:
            scan.write_cutoff = explode
            with self.assertRaises(RuntimeError):
                self.run_scanner(["--since", "2026-11-30"])
        finally:
            scan.write_cutoff = original
        self.assertTrue((self.out / "log_signatures.tsv").exists())
        self.assertTrue((self.out / "log_summary.txt").exists())
        self.assertFalse(
            (self.out / "scan_cutoff.txt").exists(),
            "a cutoff written before the crash would skip this window next run",
        )

    def test_cutoff_holds_the_newest_timestamp_read(self) -> None:
        self.write_log(
            self.channel(),
            [
                log_line("2026-12-01T10:00:00.000Z", "WARN", "a warning"),
                log_line("2026-12-02T09:30:15.500Z", "INFO", "later than any warning"),
            ],
        )
        code, _, _ = self.run_scanner(["--since", "2026-11-30"])
        self.assertEqual(code, scan.EXIT_OK)
        cutoff = self.read_out("scan_cutoff.txt").strip()
        self.assertEqual(cutoff, "2026-12-02T09:30:15.500Z")
        self.assert_summary_line("cutoff", cutoff)

    def test_signatures_sorted_by_count(self) -> None:
        self.write_log(
            self.channel(),
            [
                log_line("2026-12-01T10:00:00.000Z", "WARN", "once"),
                log_line("2026-12-01T10:01:00.000Z", "WARN", "twice"),
                log_line("2026-12-01T10:02:00.000Z", "WARN", "twice"),
            ],
        )
        code, _, _ = self.run_scanner(["--since", "2026-11-30"])
        self.assertEqual(code, scan.EXIT_OK)
        rows = self.signature_rows()
        self.assertEqual([row[1] for row in rows], ["twice", "once"])
        self.assertEqual([row[2] for row in rows], ["2", "1"])

    def test_summary_counts(self) -> None:
        self.write_log(
            self.channel(),
            [
                log_line("2026-12-01T10:00:00.000Z", "WARN", "w one"),
                log_line("2026-12-01T10:01:00.000Z", "WARN", "w one"),
                log_line("2026-12-01T10:02:00.000Z", "ERROR", "e one"),
            ],
        )
        code, _, _ = self.run_scanner(["--since", "2026-11-30"])
        self.assertEqual(code, scan.EXIT_OK)
        summary = self.read_out("log_summary.txt")
        for key, value in [
            ("window_start", "2026-11-30T00:00:00.000Z"),
            ("warn_total", "2"),
            ("error_total", "1"),
            ("lines_kept", "3"),
            ("signatures", "2"),
            ("unexpected_signatures", "2"),
        ]:
            with self.subTest(key=key):
                self.assert_summary_line(key, value)
        self.assertIn("top 10 unexpected signatures:", summary)
        self.assertIn("w one", summary)


class TestExpected(ScannerTestCase):
    def test_expected_row_marks_the_signature(self) -> None:
        expected_file = self.tmp / "expected.tsv"
        expected_file.write_text(
            "port <n> in use\ttwo windows, normal\t2026-12-01\n"
            "# a comment line\n"
            "\n"
            "other\treason\t2026-12-02\n",
            encoding="utf-8",
        )
        self.write_log(
            self.channel(),
            [
                log_line("2026-12-01T10:00:00.000Z", "WARN", "port 8799 in use"),
                log_line("2026-12-01T10:01:00.000Z", "WARN", "something new"),
            ],
        )
        code, _, _ = self.run_scanner(
            ["--since", "2026-11-30", "--expected", str(expected_file)]
        )
        self.assertEqual(code, scan.EXIT_OK)
        rows = {row[1]: row for row in self.signature_rows()}
        self.assertEqual(rows["port <n> in use"][7], "yes")
        self.assertEqual(rows["something new"][7], "no")
        self.assert_summary_line("expected_signatures", "1")
        self.assert_summary_line("unexpected_signatures", "1")

    def test_malformed_expected_row_exits_3_naming_line(self) -> None:
        expected_file = self.tmp / "expected.tsv"
        expected_file.write_text(
            "good\treason\t2026-12-01\nbroken row with only two columns\t2026-12-01\n",
            encoding="utf-8",
        )
        self.write_log(
            self.channel(), [log_line("2026-12-01T10:00:00.000Z", "WARN", "a warning")]
        )
        code, _, stderr = self.run_scanner(
            ["--since", "2026-11-30", "--expected", str(expected_file)]
        )
        self.assertEqual(code, scan.EXIT_INPUT)
        self.assertIn(f"{expected_file}:2", stderr)
        self.assertIn("expected 3 tab-separated columns, found 2", stderr)
        self.assertFalse(
            (self.out / "log_signatures.tsv").exists(),
            "a bad expected row must stop the run before any output",
        )

    def test_bad_added_date_exits_3(self) -> None:
        expected_file = self.tmp / "expected.tsv"
        expected_file.write_text("sig\treason\t12/2026\n", encoding="utf-8")
        self.write_log(
            self.channel(), [log_line("2026-12-01T10:00:00.000Z", "WARN", "a warning")]
        )
        code, _, stderr = self.run_scanner(
            ["--since", "2026-11-30", "--expected", str(expected_file)]
        )
        self.assertEqual(code, scan.EXIT_INPUT)
        self.assertIn("added is not YYYY-MM-DD", stderr)

    def test_missing_expected_file_exits_2(self) -> None:
        self.write_log(
            self.channel(), [log_line("2026-12-01T10:00:00.000Z", "WARN", "a warning")]
        )
        code, _, stderr = self.run_scanner(
            ["--since", "2026-11-30", "--expected", str(self.tmp / "absent.tsv")]
        )
        self.assertEqual(code, scan.EXIT_ARGS)
        self.assertIn("does not exist", stderr)


class TestHistory(ScannerTestCase):
    def test_first_run_creates_header_and_row(self) -> None:
        history = self.tmp / "history.tsv"
        self.write_log(
            self.channel(),
            [
                log_line("2026-12-01T10:00:00.000Z", "WARN", "w one"),
                log_line("2026-12-01T10:01:00.000Z", "ERROR", "e one"),
            ],
        )
        code, _, _ = self.run_scanner(["--since", "2026-11-30", "--history", str(history)])
        self.assertEqual(code, scan.EXIT_OK)
        lines = history.read_text(encoding="utf-8").splitlines()
        self.assertEqual(lines[0], scan.HISTORY_HEADER)
        self.assertEqual(len(lines), 2)
        fields = lines[1].split("\t")
        self.assertEqual(len(fields), scan.HISTORY_FIELDS)
        self.assertEqual(fields[1], "2026-11-30T00:00:00.000Z")
        self.assertEqual(fields[2], "2026-12-01T10:01:00.000Z")
        self.assertEqual(fields[3:7], ["1", "1", "2", "2"])
        self.assertEqual(fields[7], "-")

    def test_second_run_appends_and_counts_new(self) -> None:
        history = self.tmp / "history.tsv"
        out2 = self.tmp / "out2"
        self.write_log(
            self.channel(),
            [
                log_line("2026-12-01T10:00:00.000Z", "WARN", "known"),
                log_line("2026-12-01T10:01:00.000Z", "WARN", "brand new"),
            ],
        )
        code, _, _ = self.run_scanner(["--since", "2026-11-30", "--history", str(history)])
        self.assertEqual(code, scan.EXIT_OK)
        # A previous run that had only seen `known`.
        prev = self.tmp / "prev"
        prev.mkdir()
        (prev / "log_signatures.tsv").write_text(
            scan.SIGNATURE_HEADER + "\n"
            + "\t".join(
                ["WARN", "known", "1", "1", "2026-12-01T10:00:00.000Z",
                 "2026-12-01T10:00:00.000Z", "unknown", "no", "known"]
            )
            + "\n",
            encoding="utf-8",
        )
        argv = [
            "--out",
            str(out2),
            "--logs-root",
            str(self.logs_root),
            "--since",
            "2026-11-30",
            "--history",
            str(history),
            "--prev",
            str(prev),
        ]
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = scan.main(argv)
        self.assertEqual(code, scan.EXIT_OK)
        fields = history.read_text(encoding="utf-8").splitlines()[2].split("\t")
        self.assertEqual(fields[7], "1")
        summary = (out2 / "log_summary.txt").read_text(encoding="utf-8")
        self.assertIn("new since the previous run (1):", summary)
        self.assertIn("brand new", summary)

    def test_torn_history_row_exits_3_naming_line(self) -> None:
        history = self.tmp / "history.tsv"
        history.write_text(
            scan.HISTORY_HEADER
            + "\n2026-12-01\t2026-11-30T00:00:00.000Z\t2026-12-01T10:00:00.000Z\t1\t1",
            encoding="utf-8",
        )
        self.write_log(
            self.channel(), [log_line("2026-12-01T10:00:00.000Z", "WARN", "a warning")]
        )
        code, _, stderr = self.run_scanner(["--since", "2026-11-30", "--history", str(history)])
        self.assertEqual(code, scan.EXIT_INPUT)
        self.assertIn(f"{history}:2", stderr)
        self.assertIn("expected 8 tab-separated columns, found 5", stderr)
        self.assertFalse(
            (self.out / "log_signatures.tsv").exists(),
            "a torn history row must stop the run before any output",
        )

    def test_history_header_wrong_exits_3(self) -> None:
        history = self.tmp / "history.tsv"
        history.write_text("date\twindow_start\n", encoding="utf-8")
        self.write_log(
            self.channel(), [log_line("2026-12-01T10:00:00.000Z", "WARN", "a warning")]
        )
        code, _, stderr = self.run_scanner(["--since", "2026-11-30", "--history", str(history)])
        self.assertEqual(code, scan.EXIT_INPUT)
        self.assertIn("expected the history header", stderr)


class TestBlobNeverReachesOutput(ScannerTestCase):
    def test_token_becomes_one_placeholder(self) -> None:
        """A token is replaced whole, not left as fragments the digit rule happens to
        leave unrecognisable: the signature must read as one `<blob>`."""
        self.assertEqual(
            scan.normalise("kept token Zm9vYmFyYmF6c3R1ZmJhYm1h= in header"),
            "kept token <blob> in header",
        )
        # A padding-only token with no digits at all is still a blob.
        self.assertEqual(
            scan.normalise("kept token abcdefghijklmnopqrstuv== in header"),
            "kept token <blob> in header",
        )

    def test_token_absent_from_every_output_file(self) -> None:
        """The plan's blob rule is the only thing standing between a log token and the
        owner's report, so it is checked against every file the run writes."""
        token = "Zm9vYmFyYmF6c3VwZXJzZWNyZXR0b2tlbnthd2Vzb299"
        quoted_token = "gAAAAABnQ7d_hidden_payload_here_zzzz98765432101234567890"
        self.write_log(
            self.channel(),
            [
                log_line("2026-12-01T10:00:00.000Z", "INFO", "Forge activating (v0.17.243)"),
                log_line("2026-12-01T10:01:00.000Z", "WARN", f"kept token {token} in header"),
                log_line("2026-12-01T10:02:00.000Z", "ERROR", f'auth "{quoted_token}" refused'),
            ],
        )
        code, _, _ = self.run_scanner(["--since", "2026-11-30"])
        self.assertEqual(code, scan.EXIT_OK)
        written = sorted(path.name for path in self.out.iterdir())
        self.assertEqual(
            written, ["log_signatures.tsv", "log_summary.txt", "scan_cutoff.txt"]
        )
        signatures = [row[1] for row in self.signature_rows()]
        self.assertEqual(
            signatures,
            # one each, so the row order is the alphabetical tie-break
            ["auth <str> refused", "kept token <blob> in header"],
        )
        for name in written:
            content = self.read_out(name)
            with self.subTest(file=name):
                self.assertNotIn(token, content)
                self.assertNotIn(quoted_token, content)
                self.assertNotIn("hidden_payload", content)
                matches = TOKENISH_RUN_RE.findall(content)
                self.assertEqual(matches, [], f"{name} holds a token-like run: {matches}")


class TestArguments(ScannerTestCase):
    def test_missing_logs_root_exits_2(self) -> None:
        code, _, stderr = self.run_scanner(
            ["--since", "2026-11-30", "--logs-root", str(self.tmp / "absent")]
        )
        self.assertEqual(code, scan.EXIT_ARGS)
        self.assertIn("does not exist", stderr)

    def test_no_appdata_exits_2_naming_it(self) -> None:
        """On a platform without APPDATA there is no default to guess."""
        saved = os.environ.pop("APPDATA", None)
        try:
            with self.assertRaises(scan.ScanError) as caught:
                scan.default_logs_root()
        finally:
            if saved is not None:
                os.environ["APPDATA"] = saved
        self.assertEqual(caught.exception.code, scan.EXIT_ARGS)
        self.assertIn("APPDATA", str(caught.exception))

    def test_bad_since_date_exits_2(self) -> None:
        self.write_log(
            self.channel(), [log_line("2026-12-01T10:00:00.000Z", "WARN", "a warning")]
        )
        code, _, stderr = self.run_scanner(["--since", "2026/30/11"])
        self.assertEqual(code, scan.EXIT_ARGS)
        self.assertIn("not YYYY-MM-DD", stderr)

    def test_since_and_cutoff_together_rejected(self) -> None:
        self.write_log(
            self.channel(), [log_line("2026-12-01T10:00:00.000Z", "WARN", "a warning")]
        )
        cutoff = self.tmp / "cutoff.txt"
        cutoff.write_text("2026-12-01T10:00:00.000Z\n", encoding="utf-8")
        stderr = io.StringIO()
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(stderr):
            scan.main(
                [
                    "--out",
                    str(self.out),
                    "--logs-root",
                    str(self.logs_root),
                    "--since",
                    "2026-11-30",
                    "--since-cutoff",
                    str(cutoff),
                ]
            )
        self.assertIn("not allowed with argument", stderr.getvalue())

    def test_no_since_at_all_rejected(self) -> None:
        stderr = io.StringIO()
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(stderr):
            scan.main(["--out", str(self.out), "--logs-root", str(self.logs_root)])
        self.assertIn("one of the arguments", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
