import { describe, expect, it } from 'vitest';
import { nextRunAtMs, sortJobsByNextRun, type NextRunSortable } from '../../src/jobs/jobPanelOrder';

/** Monday 2026-01-05, 23:00 local — late enough that a past time wraps. */
const MON_23H = new Date(2026, 0, 5, 23, 0, 0, 0);

function row(name: string, over: Partial<NextRunSortable> = {}): NextRunSortable {
  return { name, enabled: true, nextRunAt: null, ...over };
}

describe('nextRunAtMs', () => {
  it('a daily job whose clock time is still ahead today runs today', () => {
    expect(nextRunAtMs({ kind: 'daily', at: '23:30' }, null, MON_23H)).toBe(
      new Date(2026, 0, 5, 23, 30).getTime(),
    );
  });

  it('a daily job whose clock time passed wraps past midnight to tomorrow', () => {
    expect(nextRunAtMs({ kind: 'daily', at: '00:30' }, null, MON_23H)).toBe(
      new Date(2026, 0, 6, 0, 30).getTime(),
    );
  });

  it('a weekly job lands on its next wanted weekday, never earlier', () => {
    expect(nextRunAtMs({ kind: 'weekly', days: ['Mon'], at: '09:00' }, null, MON_23H)).toBe(
      new Date(2026, 0, 12, 9, 0).getTime(),
    );
  });

  it('an interval job is due one interval after its last run', () => {
    const lastRun = new Date(2026, 0, 5, 22, 55).getTime();
    expect(nextRunAtMs({ kind: 'interval', minutes: 15 }, lastRun, MON_23H)).toBe(
      lastRun + 15 * 60_000,
    );
  });

  it('an interval job that has never run has no next run', () => {
    expect(nextRunAtMs({ kind: 'interval', minutes: 15 }, null, MON_23H)).toBeNull();
  });
});

describe('sortJobsByNextRun', () => {
  it('orders daily vs weekly vs interval soonest-first', () => {
    const rows = [
      row('Weekly', { nextRunAt: new Date(2026, 0, 12, 9, 0).getTime() }),
      row('Daily', { nextRunAt: new Date(2026, 0, 5, 23, 30).getTime() }),
      row('Interval', { nextRunAt: new Date(2026, 0, 5, 23, 10).getTime() }),
    ];
    const names = sortJobsByNextRun(rows).map((r) => r.name);
    expect(names).toEqual(['Interval', 'Daily', 'Weekly']);
  });

  it('a past-midnight daily job sorts after one still due today', () => {
    const tonight = nextRunAtMs({ kind: 'daily', at: '23:30' }, null, MON_23H);
    const wrapped = nextRunAtMs({ kind: 'daily', at: '00:30' }, null, MON_23H);
    const rows = [row('Wrapped', { nextRunAt: wrapped }), row('Tonight', { nextRunAt: tonight })];
    const names = sortJobsByNextRun(rows).map((r) => r.name);
    expect(names).toEqual(['Tonight', 'Wrapped']);
  });

  it('puts disabled jobs and jobs without a next run last, in name order', () => {
    const rows = [
      row('Disabled', { enabled: false, nextRunAt: 1 }),
      row('NeverRun', {}),
      row('Scheduled', { nextRunAt: 5 }),
    ];
    const names = sortJobsByNextRun(rows).map((r) => r.name);
    expect(names).toEqual(['Scheduled', 'Disabled', 'NeverRun']);
  });

  it('breaks a tie on the run time by name, not by store order', () => {
    const rows = [row('Zeta', { nextRunAt: 7 }), row('Alpha', { nextRunAt: 7 })];
    const names = sortJobsByNextRun(rows).map((r) => r.name);
    expect(names).toEqual(['Alpha', 'Zeta']);
  });

  it('does not mutate the input', () => {
    const rows = [row('B', { nextRunAt: 2 }), row('A', { nextRunAt: 1 })];
    sortJobsByNextRun(rows);
    const names = rows.map((r) => r.name);
    expect(names).toEqual(['B', 'A']);
  });
});
