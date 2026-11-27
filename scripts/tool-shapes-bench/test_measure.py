#!/usr/bin/env python3
"""Unit tests for measure.py.

Run: python -m unittest discover -s scripts/tool-shapes-bench -p "test_*.py"
"""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import measure  # noqa: E402


def log_rows():
    """One measured run: two turns, three tool calls, one of them refused."""
    return [
        {'type': 'session_start', 'model': 'm1', 'forge_version': '0.17.228',
         'timestamp_ms': 500},
        {'type': 'request_prefix', 'tools_chars': 1000, 'timestamp_ms': 900},
        {'type': 'request_prefix', 'tools_chars': 2000, 'timestamp_ms': 950},
        {'role': 'user', 'content': 'do the task', 'timestamp_ms': 1000},
        {'role': 'assistant', 'tool_calls': [
            {'id': 'c1', 'name': 'read_file'},
            {'id': 'c2', 'name': 'edit_file'},
        ], 'timestamp_ms': 1200},
        {'role': 'tool', 'tool_call_id': 'c1', 'name': 'read_file', 'content': 'ok',
         'timestamp_ms': 1300},
        {'role': 'tool', 'tool_call_id': 'c2', 'name': 'edit_file',
         'content': 'Error: edit_file: old_string not found', 'timestamp_ms': 1400},
        {'role': 'assistant', 'tool_calls': [{'id': 'c3', 'name': 'shell'}],
         'timestamp_ms': 1500},
        {'role': 'tool', 'tool_call_id': 'c3', 'name': 'shell', 'content': 'done',
         'timestamp_ms': 1600},
        {'type': 'turn_end', 'outcome': 'completed', 'rounds': 2, 'timestamp_ms': 4000},
        {'type': 'turn_end', 'outcome': 'completed', 'rounds': 1, 'timestamp_ms': 6500},
    ]


class MeasureTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)

    def write_log(self, name, rows):
        path = self.dir / name
        with open(path, 'w', encoding='utf-8', newline='\n') as fh:
            for row in rows:
                fh.write(json.dumps(row) + '\n')
        return path

    def test_counts_the_exact_values(self):
        got = measure.measure_log(self.write_log('abc.jsonl', log_rows()), 'abc')
        self.assertEqual(got['id'], 'abc')
        self.assertEqual(got['model'], 'm1')
        self.assertEqual(got['forge_version'], '0.17.228')
        # The first request_prefix row is the one shown to the model on round 0.
        self.assertEqual(got['tools_chars'], 1000)
        self.assertEqual(got['rounds'], 3)
        # Last turn_end (6500) minus the first user row (1000).
        self.assertEqual(got['wall_s'], 5.5)
        self.assertEqual(got['calls'], 3)
        self.assertEqual(got['errors'], 1)
        self.assertEqual(got['per_tool'], {
            'read_file': {'calls': 1, 'errors': 0},
            'edit_file': {'calls': 1, 'errors': 1},
            'shell': {'calls': 1, 'errors': 0},
        })
        self.assertEqual(got['error_rate'], 33.3)

    def test_old_forge_version_is_refused(self):
        rows = log_rows()
        rows[0]['forge_version'] = '0.13.19'
        path = self.write_log('old.jsonl', rows)
        err = io.StringIO()
        with contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as caught:
            measure.measure_log(path, 'old')
        self.assertEqual(caught.exception.code, 2)
        self.assertEqual(
            err.getvalue().strip(),
            'old: log older than 0.13.20 re-appends rows; not supported',
        )

    def test_tool_content_parts_are_joined_before_the_error_check(self):
        rows = log_rows()
        # A content list must be flattened to text first: the head of the raw value
        # starts with '[', so the 'Error:' inside the second part would go unseen.
        rows[6]['content'] = [{'text': ''}, {'text': 'Error: edit_file: old_string not found'}]
        got = measure.measure_log(self.write_log('parts.jsonl', rows), 'parts')
        self.assertEqual(got['errors'], 1)
        self.assertEqual(got['per_tool']['edit_file'], {'calls': 1, 'errors': 1})
        self.assertEqual(got['per_tool']['read_file'], {'calls': 1, 'errors': 0})

    def test_model_totals_and_disagreement_about_tools_chars(self):
        runs = [
            measure.measure_log(self.write_log('a.jsonl', log_rows()), 'a'),
            measure.measure_log(self.write_log('b.jsonl', log_rows()), 'b'),
        ]
        m2_rows = log_rows()
        m2_rows[0]['model'] = 'm2'
        other = [dict(row) for row in m2_rows]
        other[1]['tools_chars'] = 2000  # the first request_prefix row of this log
        runs.append(measure.measure_log(self.write_log('c.jsonl', m2_rows), 'c'))
        runs.append(measure.measure_log(self.write_log('d.jsonl', other), 'd'))
        models = measure.summarize(runs)
        self.assertEqual(sorted(models), ['m1', 'm2'])
        m1 = models['m1']
        self.assertEqual(m1['runs'], 2)
        self.assertEqual(m1['calls'], 6)
        self.assertEqual(m1['errors'], 2)
        self.assertEqual(m1['error_rate'], 33.3)
        self.assertEqual(m1['mean_rounds'], 3.0)
        self.assertEqual(m1['mean_wall_s'], 5.5)
        self.assertEqual(m1['tools_chars'], 1000)
        self.assertEqual(m1['per_tool'], {
            'edit_file': {'calls': 2, 'errors': 2},
            'read_file': {'calls': 2, 'errors': 0},
            'shell': {'calls': 2, 'errors': 0},
        })
        # The two m2 runs saw different tools arrays, so the block lists both.
        self.assertEqual(models['m2']['tools_chars'], [1000, 2000])


if __name__ == '__main__':
    unittest.main()
