# Forge log scan

Reads Forge's own warnings out of the VS Code output logs, so a scheduled job can
tell the owner what has started failing without a model reading megabytes of log.

The audit lanes of 2026-12-04 turned about 150 silent catches into logged warnings.
VS Code already keeps every output channel on disk, so nothing in Forge has to change
to read them — except that the log named no Forge version, which it now does on the
activation line (`src/extension.ts`).

## Files

| File | What it is |
| --- | --- |
| `scan_forge_logs.py` | The scanner. Standard library only, Python 3.10+. |
| `test_scan_forge_logs.py` | Its tests, on fixture logs written to a temp folder. |
| `README.md` | This file: the run line, the output formats, the rules. |

## Run line

```
python scripts/log-scan/scan_forge_logs.py --out docs/reports/log-scan/<date> \
  --since-cutoff <previous OUT>/scan_cutoff.txt \
  --expected docs/reports/log-scan/expected.tsv \
  --history docs/reports/log-scan/history.tsv \
  --prev <previous OUT>
```

With no previous run, replace `--since-cutoff` with `--since YYYY-MM-DD` (read as UTC
midnight). Exactly one of the two is required.

| Argument | Meaning |
| --- | --- |
| `--out DIR` | Required. Written to; created if missing. |
| `--since` / `--since-cutoff FILE` | Required, one of them. The window start. |
| `--logs-root DIR` | Default `%APPDATA%/Code/logs`. Required where `APPDATA` is unset. |
| `--expected FILE` | Optional. TSV `signature<TAB>reason<TAB>added (YYYY-MM-DD)`. |
| `--history FILE` | Optional. Appends one row; created with its header on the first run. |
| `--prev DIR` | Optional. A previous `--out` folder, to name signatures new since it. |

Exit codes: `0` ok, `2` bad arguments or a named file that is not there, `3` a file
that is there but malformed (bad cutoff content, bad `expected.tsv` row, torn
`history.tsv` row). A malformed row stops the run naming file and line; nothing is
skipped silently.

## What it reads

`<logs-root>/*/window*/exthost/output_logging_*/<n>-Forge.log` — Forge's channel only.
The engine channels beside it (`<n>-Forge - <model> log.log`) are llama-server output
and are left out; the summary counts them as `files_skipped`.

Each log line is `[<ISO time>] [<LEVEL>] <message>` (`src/util/logger.ts`). A line
without that prefix is a continuation of the line before it and joins its message. A
file that starts mid-message (VS Code cut a line at a rotation) is counted in
`continuations_dropped` rather than silently dropped.

Only `[WARN]` and `[ERROR]` lines after the window start are kept. The cutoff is the
newest timestamp read at any level, so a later run does not re-parse this window's
INFO lines.

## Outputs, in write order

1. `log_signatures.tsv` — one row per `(level, signature)`, sorted by count then
   signature: `level`, `signature`, `count`, `files`, `first_seen`, `last_seen`,
   `versions`, `expected` (yes/no), `example`.
2. `log_summary.txt` — window start, cutoff, files read and skipped, lines read and
   kept, WARN and ERROR totals, distinct and unexpected signature counts, the top 10
   signatures and the top 10 unexpected ones.
3. `scan_cutoff.txt` — the newest timestamp read, written **last**. A run that dies
   before it leaves no cutoff, so the next run re-reads the same window instead of
   skipping it. The `cutoff last` and `failure before the cutoff leaves none` cases in
   the tests pin this; the scheduled job runs the tests before every scan.

`--history` lands before the cutoff: a torn history row then still leaves the window
to be read again.

## Signature rules

The signature is the message with its leading `[Tag]` kept and every value that
changes between occurrences replaced:

| Placeholder | Replaces |
| --- | --- |
| `<url>` | `http://`, `ws://`, `ftp://` URLs |
| `<str>` | double-quoted strings |
| `<path>` | Windows (`N:\...`, `C:/...`, `\\server\share`) and POSIX paths, and a Windows path's tail after a space |
| `<id>` | UUIDs and hex-looking tokens of 8+ characters |
| `<blob>` | a base64-looking run of 20+ characters, and any 40+ run of token-ish characters left standing |
| `<n>` | every remaining run of digits |

Order matters and is deliberate: a quoted value goes before the path and blob rules, so
a token typed between quotes cannot survive; the blob rule covers an unquoted one; the
40+ catch-all covers what the blob rule was too narrow for (a hyphen is not base64).
The digit rule runs last so `elapsed_ms=15003` reads as `elapsed_ms=<n>` rather than
having its digits eaten by the hex-id rule. Tabs and newlines are flattened so a
signature fits in one field.

The blob rule is the reason no raw log line is ever written: a secret that once
reached a log stays out of the report. It is checked against every file a run writes.
One known gap: a 20+ character run of pure letters with no digit, `+`, `/` or `=` is
read as a long word, not a blob, unless it reaches 40 characters.

## Versions

Each log file's Forge version is the one on its `Forge activating (v<x.y.z>)` line; a
file logged by a build that predates that line counts as `unknown`. A signature's
`versions` column is the union over the files it appeared in.
