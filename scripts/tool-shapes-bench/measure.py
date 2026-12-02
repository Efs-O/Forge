#!/usr/bin/env python3
"""Read one fixed task's cost back out of the session logs.

The tool-shapes refactor is compared before and after on one task
(scripts/tool-shapes-bench/TASK.md). A chat does not report what it cost itself;
its session log does. For each chat id this prints how many model rounds the task
took, how much wall time, how big the tools array was that the model was shown, and
how many of its tool calls errored — in total and per tool.

Row shapes are Forge's own (`src/sidebar/conversation/SessionLogger.ts`): `session_start` carries
the model and build, `request_prefix` carries `tools_chars`, `turn_end` carries
`rounds`, and an assistant row's `tool_calls` list is paired, in order, with the
`role: "tool"` rows that follow it. Logs written before 0.13.20 re-append whole rows,
so every count here would be doubled: those logs are refused, not counted.

Usage: python scripts/tool-shapes-bench/measure.py [--sessions DIR] [--json FILE] ID [ID ...]
"""
import argparse
import io
import json
import sys
from pathlib import Path

# scripts/tool-shapes-bench/measure.py -> scripts -> the shared session-scan helpers.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'session-scan'))
from archive_kinds import is_error  # noqa: E402
from session_scan_common import txt_of, version_ok  # noqa: E402

# The first build whose logs can be counted: older ones re-append rows.
MIN_VERSION = '0.13.20'


def refuse(message):
    """Stop the whole run on one chat that cannot be measured."""
    print(message, file=sys.stderr)
    raise SystemExit(2)


def measure_log(path, chat_id):
    """The counts for one session log, as a dict.

    Refuses (exit 2) when the log was written by a Forge build older than
    MIN_VERSION, where rows are re-appended and every number here would double.
    """
    model = None
    forge_version = None
    tools_chars = None
    rounds = 0
    first_user_ms = None
    last_turn_end_ms = None
    per_tool = {}
    pending = []  # the current assistant row's tool-call names, in call order

    with io.open(path, encoding='utf-8', errors='replace') as fh:
        for line in fh:
            try:
                row = json.loads(line)
            except Exception:
                continue
            if not isinstance(row, dict):
                continue
            rtype = row.get('type')
            role = row.get('role')
            if rtype == 'session_start':
                if model is None:
                    model = row.get('model')
                if forge_version is None:
                    forge_version = row.get('forge_version')
            elif rtype == 'request_prefix':
                if tools_chars is None:
                    tools_chars = row.get('tools_chars')
            elif rtype == 'turn_end':
                rounds += row.get('rounds') or 0
                stamp = row.get('timestamp_ms')
                if isinstance(stamp, (int, float)):
                    last_turn_end_ms = stamp
            elif role == 'user':
                if first_user_ms is None:
                    first_user_ms = row.get('timestamp_ms')
            elif role == 'assistant':
                calls = row.get('tool_calls')
                pending = [
                    call.get('name') or 'unknown'
                    for call in (calls if isinstance(calls, list) else [])
                    if isinstance(call, dict)
                ]
            elif role == 'tool':
                # Paired with the call that asked for it; a row whose assistant row
                # is missing from the log falls back to the name it carries itself.
                name = pending.pop(0) if pending else (row.get('name') or 'unknown')
                counts = per_tool.setdefault(name, {'calls': 0, 'errors': 0})
                counts['calls'] += 1
                if is_error(txt_of(row.get('content'))):
                    counts['errors'] += 1

    if not version_ok(forge_version, MIN_VERSION):
        refuse(f'{chat_id}: log older than {MIN_VERSION} re-appends rows; not supported')

    wall_s = None
    if isinstance(first_user_ms, (int, float)) and isinstance(last_turn_end_ms, (int, float)):
        wall_s = round((last_turn_end_ms - first_user_ms) / 1000, 1)
    calls = sum(c['calls'] for c in per_tool.values())
    errors = sum(c['errors'] for c in per_tool.values())
    return {
        'id': chat_id,
        'model': model or '?',
        'forge_version': forge_version or '?',
        'tools_chars': tools_chars,
        'rounds': rounds,
        'wall_s': wall_s,
        'calls': calls,
        'errors': errors,
        'error_rate': round(errors / calls * 100, 1) if calls else 0.0,
        'per_tool': {name: dict(counts) for name, counts in per_tool.items()},
    }


def summarize(runs):
    """One block of totals per model, keyed by model name."""
    groups = {}
    for run in runs:
        g = groups.setdefault(run['model'], {
            'runs': 0, 'calls': 0, 'errors': 0, 'rounds': 0, 'wall_s': 0.0,
            'tools_chars': set(), 'per_tool': {},
        })
        g['runs'] += 1
        g['calls'] += run['calls']
        g['errors'] += run['errors']
        g['rounds'] += run['rounds']
        g['wall_s'] += run['wall_s'] or 0.0
        if run['tools_chars'] is not None:
            g['tools_chars'].add(run['tools_chars'])
        for name, counts in run['per_tool'].items():
            merged = g['per_tool'].setdefault(name, {'calls': 0, 'errors': 0})
            merged['calls'] += counts['calls']
            merged['errors'] += counts['errors']

    models = {}
    for model, g in groups.items():
        chars = sorted(g['tools_chars'])
        models[model] = {
            'runs': g['runs'],
            'calls': g['calls'],
            'errors': g['errors'],
            'error_rate': round(g['errors'] / g['calls'] * 100, 1) if g['calls'] else 0.0,
            'mean_rounds': round(g['rounds'] / g['runs'], 1) if g['runs'] else 0.0,
            'mean_wall_s': round(g['wall_s'] / g['runs'], 1) if g['runs'] else 0.0,
            # One value when every run saw the same tools array, else the list of
            # the distinct sizes: a run that saw a different array is not comparable.
            'tools_chars': chars[0] if len(chars) == 1 else chars,
            'per_tool': {n: dict(g['per_tool'][n]) for n in sorted(g['per_tool'])},
        }
    return models


def run_line(run):
    """The one-line-per-run record."""
    wall = run['wall_s'] if run['wall_s'] is not None else '?'
    chars = run['tools_chars'] if run['tools_chars'] is not None else '?'
    return (f"{run['id']} {run['model']} v{run['forge_version']} rounds={run['rounds']} "
            f"wall_s={wall} tools_chars={chars} calls={run['calls']} errors={run['errors']}")


def print_models(models):
    """The per-model totals, one block per model, tools sorted by name."""
    for model in sorted(models):
        m = models[model]
        chars = m['tools_chars']
        chars_text = chars if isinstance(chars, int) else '[' + ', '.join(str(c) for c in chars) + ']'
        print(f'## {model}')
        print(f"runs={m['runs']} calls={m['calls']} errors={m['errors']} "
              f"error_rate={m['error_rate']} mean_rounds={m['mean_rounds']} "
              f"mean_wall_s={m['mean_wall_s']} tools_chars={chars_text}")
        tools = [f"{n} {m['per_tool'][n]['errors']}/{m['per_tool'][n]['calls']}"
                 for n in m['per_tool']]
        print('errors per tool: ' + (', '.join(tools) if tools else 'none'))


def main(argv=None):
    ap = argparse.ArgumentParser(
        description='Measure rounds, wall time, tools-array size and tool errors '
        'for one fixed task, read back from the session logs.'
    )
    ap.add_argument('--sessions', type=Path, default=Path.home() / '.forge' / 'sessions',
                    help='folder holding the session logs (default: %(default)s)')
    ap.add_argument('--json', type=Path, metavar='FILE',
                    help='write the same data as JSON (keys "runs" and "models") here')
    ap.add_argument('ids', nargs='+', metavar='ID', help='chat ids to measure')
    args = ap.parse_args(argv)

    # Windows stdout is cp1253; model names and paths can hold anything.
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    except AttributeError:
        pass

    if not args.sessions.is_dir():
        refuse(f'no sessions folder at {args.sessions}')

    runs = []
    for chat_id in args.ids:
        path = args.sessions / f'{chat_id}.jsonl'
        if not path.is_file():
            refuse(f'{chat_id}: no log at {path}')
        runs.append(measure_log(path, chat_id))

    for run in runs:
        print(run_line(run))
    models = summarize(runs)
    print_models(models)

    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        with io.open(args.json, 'w', encoding='utf-8', newline='\n') as fh:
            json.dump({'runs': runs, 'models': models}, fh, indent=2)
            fh.write('\n')
    return 0


if __name__ == '__main__':
    sys.exit(main())
