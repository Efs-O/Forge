"""Token and usage stats over the newest N session logs (default 500).

Writes <out>/token_stats.txt (the report) and <out>/token_stats_sessions.txt
(one tab-separated row per session). This mode picks files by modification time
(--last N), not by a date window, and does NOT freeze scan_cutoff.txt: the
weekly failure scan owns that value, so a stats run cannot move its window.

Token counts come from `request_stats` rows — one per model request, carrying
`prompt_tokens` (input), `completion_tokens` (output) and `cached_tokens`.
The `usage` rows are RUNNING TOTALS for the whole session, so they are only a
fallback for logs that have no `request_stats` rows at all; such sessions are
flagged source=usage in the per-session file and reported separately. Logs with
neither (older builds) count under coverage and contribute no token figures.

`--since`, `--min-version` and `--exclude` behave as in the other scanners:
`--min-version` drops whole files whose build is older, `--exclude` splits
production totals from all totals.

Shared argument handling and output writing are in session_scan_common.py.
"""

import collections
import json
import os
import statistics
import sys
import time
from pathlib import Path

from session_scan_common import (
    parse,
    need_sessions,
    exclude_set,
    excluded,
    version_ok,
    writer,
    txt_of,
    bucket,
)

# --last N is pre-scanned out of argv: the shared parser does not know it, and
# the other scripts keep their date-window arguments unchanged. Stats mode
# selects files by mtime, not by a date.
argv = sys.argv[1:]
last_n = 500
if '--last' in argv:
    i = argv.index('--last')
    try:
        last_n = int(argv[i + 1])
    except (IndexError, ValueError):
        sys.exit('--last must be an integer')
    del argv[i:i + 2]
sys.argv = [sys.argv[0]] + argv

opts = parse('token and usage stats over the newest N session logs')
need_sessions(opts.sessions)
sys.stdout.reconfigure(encoding='utf-8', errors='replace')

all_files = sorted(
    (str(p) for p in Path(opts.sessions).glob('*.jsonl')),
    key=os.path.getmtime,
    reverse=True,
)
total_files = len(all_files)
files = all_files[:last_n]
PROBE = exclude_set(opts.exclude)


def num(v):
    return v if isinstance(v, (int, float)) else 0


def one_line(v):
    return ' '.join((v or '').split())


by_model = {}
by_day = {}
turn_outcomes = collections.Counter()
req_outcomes = collections.Counter()
finishes = collections.Counter()
tool_fails_by_name = collections.Counter()
tool_results_total = 0
tool_fails_total = 0
gates_total = 0
compactions_total = 0
ttfb_ms = []
total_ms = []
pred_n_sum = 0
pred_ms_sum = 0.0
per_sess_in = []
per_sess_out = []
coverage = {'request_stats': 0, 'usage': 0, 'none': 0}
prod = collections.Counter()
sess_rows = []

for path in files:
    sid = os.path.basename(path)[:8]
    title = ''
    ver = '?'
    ws = '?'
    src = 'none'
    reqs = inp = out = cached = 0
    turns = tool_res = tool_fail = gates = comp = 0
    u_in = u_out = u_mrc = None
    ts_min = ts_max = None
    t_o = collections.Counter()
    t_r = collections.Counter()
    for line in open(path, encoding='utf-8', errors='replace'):
        if '"type":"session_start"' in line:
            try:
                r = json.loads(line)
            except Exception:
                continue
            title = one_line(r.get('title'))[:60]
            ver = r.get('forge_version') or '?'
            ws = r.get('workspace_name') or '?'
        elif '"type":"request_stats"' in line:
            if opts.min_version and not version_ok(ver, opts.min_version):
                continue
            try:
                r = json.loads(line)
            except Exception:
                continue
            ts = num(r.get('timestamp_ms'))
            if ts:
                ts_min = ts if ts_min is None else min(ts_min, ts)
                ts_max = ts if ts_max is None else max(ts_max, ts)
            src = 'request_stats'
            pt = num(r.get('prompt_tokens'))
            ct = num(r.get('completion_tokens'))
            ca = num(r.get('cached_tokens'))
            reqs += 1
            inp += pt
            out += ct
            cached += ca
            mdl = one_line(r.get('model')) or '?'
            m = by_model.setdefault(mdl, {'reqs': 0, 'inp': 0, 'out': 0, 'cached': 0,
                                           'pred_n': 0, 'pred_ms': 0.0, 'ok': 0, 'bad': 0})
            m['reqs'] += 1
            m['inp'] += pt
            m['out'] += ct
            m['cached'] += ca
            oc = r.get('outcome') or '?'
            t_r[oc] += 1
            req_outcomes[oc] += 1
            finishes[r.get('finish_reason') or 'none'] += 1
            m['ok' if oc == 'ok' else 'bad'] += 1
            srv = r.get('server') or {}
            pn = num(srv.get('predicted_n'))
            pm = num(srv.get('predicted_ms'))
            if pn and pm:
                m['pred_n'] += pn
                m['pred_ms'] += pm
                pred_n_sum += pn
                pred_ms_sum += pm
            cli = r.get('client') or {}
            t = num(cli.get('ttfb_ms'))
            tm = num(cli.get('total_ms'))
            if t:
                ttfb_ms.append(t)
            if tm:
                total_ms.append(tm)
            day = time.strftime('%Y-%m-%d', time.localtime(ts / 1000)) if ts else 'unknown'
            d = by_day.setdefault(day, {'reqs': 0, 'inp': 0, 'out': 0})
            d['reqs'] += 1
            d['inp'] += pt
            d['out'] += ct
        elif '"type":"usage"' in line:
            try:
                r = json.loads(line)
            except Exception:
                continue
            u_in, u_out = r.get('input_tokens'), r.get('output_tokens')
            u_mrc = num(r.get('model_request_count'))
        elif '"role":"tool"' in line:
            try:
                r = json.loads(line)
            except Exception:
                continue
            tool_res += 1
            tool_results_total += 1
            body = txt_of(r.get('content'))
            first = body.split('\n')[0]
            b = bucket(first)
            if b:
                tool_fail += 1
                tool_fails_total += 1
                tool_fails_by_name[one_line(r.get('name')) or '?'] += 1
        elif '"type":"turn_end"' in line:
            try:
                r = json.loads(line)
            except Exception:
                continue
            turns += 1
            oc = r.get('outcome') or '?'
            t_o[oc] += 1
            turn_outcomes[oc] += 1
        elif '"type":"gate"' in line:
            gates += 1
            gates_total += 1
        elif '"type":"compaction"' in line:
            comp += 1
            compactions_total += 1

    if src == 'none' and u_mrc:
        src = 'usage'
        reqs = u_mrc
        inp = num(u_in)
        out = num(u_out)
    coverage[src] += 1

    dur_min = (ts_max - ts_min) / 60000.0 if ts_min is not None and ts_max is not None else 0.0
    if src != 'none':
        per_sess_in.append(inp)
        per_sess_out.append(out)
    if not excluded(sid, PROBE):
        prod['requests'] += reqs
        prod['inp'] += inp
        prod['out'] += out
        prod['turns'] += turns
        prod['tool_results'] += tool_res
        prod['tool_fails'] += tool_fail
    sess_rows.append(dict(sid=sid, title=title, ver=ver, ws=ws, src=src,
                          ts_min=ts_min, dur_min=dur_min, reqs=reqs, inp=inp,
                          out=out, cached=cached, turns=turns, tool_res=tool_res,
                          tool_fail=tool_fail, gates=gates, comp=comp,
                          t_o=t_o, t_r=t_r))

# Totals for the report. request_stats sessions carry per-request figures;
# usage-fallback sessions contribute their running totals; no-token sessions
# contribute nothing and are named under coverage.
rs = [r for r in sess_rows if r['src'] == 'request_stats']
uf = [r for r in sess_rows if r['src'] == 'usage']
tot_reqs = sum(r['reqs'] for r in rs)
tot_in = sum(r['inp'] for r in rs)
tot_out = sum(r['out'] for r in rs)
tot_cached = sum(r['cached'] for r in rs)


def pct(a, b):
    return 100.0 * a / b if b else 0.0


def med(xs):
    return statistics.median(xs) if xs else 0.0


with writer(opts.out, 'stats_sessions') as f:
    f.write('sid\ttitle\tversion\tworkspace\tstart\tduration_min\tsource\t'
            'requests\tin_tokens\tout_tokens\tcached_tokens\tcache_pct\tturns\t'
            'tool_results\ttool_fails\tgates\tcompactions\tturn_outcomes\t'
            'request_outcomes\n')
    for r in sess_rows:
        start = time.strftime('%Y-%m-%d %H:%M', time.localtime(r['ts_min'] / 1000)) \
            if r['ts_min'] is not None else '-'
        f.write('\t'.join([
            r['sid'], r['title'], r['ver'], r['ws'], start,
            ('%.1f' % r['dur_min']), r['src'], str(r['reqs']), str(r['inp']),
            str(r['out']), str(r['cached']), ('%.1f' % pct(r['cached'], r['inp'])),
            str(r['turns']), str(r['tool_res']), str(r['tool_fail']),
            str(r['gates']), str(r['comp']),
            json.dumps(dict(r['t_o'])), json.dumps(dict(r['t_r'])),
        ]) + '\n')

with writer(opts.out, 'stats') as f:
    f.write('GENERATED %s\n' % time.strftime('%Y-%m-%d %H:%M', time.localtime()))
    f.write('FILES %d of %d session logs (newest by mtime); oldest of the set: %s\n' % (
        len(files), total_files,
        time.strftime('%Y-%m-%d', time.localtime(os.path.getmtime(files[-1])))))
    f.write('MIN_VERSION %s\n' % (opts.min_version or 'none'))
    f.write('COVERAGE: request_stats=%d  usage-fallback=%d  no-token-rows=%d\n' % (
        coverage['request_stats'], coverage['usage'], coverage['none']))
    f.write('TOTALS(request_stats sessions): requests=%d  input=%d  output=%d  cached=%d  cache=%.1f%%\n' % (
        tot_reqs, tot_in, tot_out, tot_cached, pct(tot_cached, tot_in)))
    if uf:
        f.write('USAGE-FALLBACK sessions=%d (running totals; in=%d out=%d, cached unknown)\n' % (
            len(uf), sum(r['inp'] for r in uf), sum(r['out'] for r in uf)))
    f.write('PER_REQUEST: mean_in=%.0f  mean_out=%.0f  median_ttfb=%.0f ms  '
            'mean_total=%.0f ms  mean_ttfb=%.0f ms\n' % (
        tot_in / tot_reqs if tot_reqs else 0, tot_out / tot_reqs if tot_reqs else 0,
        med(ttfb_ms), sum(total_ms) / len(total_ms) if total_ms else 0,
        sum(ttfb_ms) / len(ttfb_ms) if ttfb_ms else 0))
    f.write('SPEED: %.1f predicted tokens/s (server)\n' % (
        pred_n_sum / pred_ms_sum * 1000 if pred_ms_sum else 0))
    f.write('PER_SESSION: median_in=%.0f  median_out=%.0f  max_in=%d  max_out=%d  '
            'median_requests=%.0f\n' % (
        med(per_sess_in), med(per_sess_out),
        max(per_sess_in) if per_sess_in else 0, max(per_sess_out) if per_sess_out else 0,
        med([r['reqs'] for r in rs])))
    f.write('REQUEST_OUTCOMES %s\n' % json.dumps(dict(req_outcomes)))
    f.write('FINISH_REASONS %s\n' % json.dumps(dict(finishes)))
    f.write('TURN_OUTCOMES %s\n' % json.dumps(dict(turn_outcomes)))
    f.write('TOOLS: results=%d  failures=%d (%.1f%%)\n' % (
        tool_results_total, tool_fails_total, pct(tool_fails_total, tool_results_total)))
    f.write('TOP_TOOL_FAILURES %s\n' % json.dumps(tool_fails_by_name.most_common(10)))
    f.write('GATES(approvals)=%d  COMPACTIONS=%d\n' % (gates_total, compactions_total))
    f.write('PROD(excluded none unless --exclude): %s\n' % json.dumps(dict(prod)))
    f.write('--- BY MODEL ---\n')
    for mdl, m in sorted(by_model.items(), key=lambda kv: -kv[1]['reqs']):
        f.write('%s\treqs=%d\tin=%d\tout=%d\tcached=%d\tcache=%.1f%%\t'
                'ok=%d\tbad=%d\tspeed=%.1f tok/s\n' % (
            mdl, m['reqs'], m['inp'], m['out'], m['cached'], pct(m['cached'], m['inp']),
            m['ok'], m['bad'],
            m['pred_n'] / m['pred_ms'] * 1000 if m['pred_ms'] else 0))
    f.write('--- BY DAY ---\n')
    for day in sorted(by_day):
        d = by_day[day]
        f.write('%s\treqs=%d\tin=%d\tout=%d\n' % (day, d['reqs'], d['inp'], d['out']))

print('FILES', len(files), 'of', total_files)
print('COVERAGE', dict(coverage))
print('REQUESTS', tot_reqs, 'IN', tot_in, 'OUT', tot_out, 'CACHED', tot_cached)
print('TURN_OUTCOMES', dict(turn_outcomes))
print('REQ_OUTCOMES', dict(req_outcomes))
print('TOOLS results=%d fails=%d' % (tool_results_total, tool_fails_total))
print('TOP_TOOL_FAILURES', tool_fails_by_name.most_common(5))
print('REPORT', Path(opts.out) / 'token_stats.txt')