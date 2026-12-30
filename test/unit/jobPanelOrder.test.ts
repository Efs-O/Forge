import { describe, expect, it } from 'vitest';
import { sortJobsByNextRun, type NextRunSortable } from '../../src/jobs/jobPanelOrder';

function row(name: string, over: Partial<NextRunSortable> = {}): NextRunSortable {
  return { name, enabled: true, nextRunAt: null, ...over };
}

describe('sortJobsByNextRun', () => {
  it('orders rows by their stored due date, soonest-first', () => {
    const rows = [
      row('Later', { nextRunAt: 45 }),
      row('Sooner', { nextRunAt: 15 }),
      row('Middle', { nextRunAt: 30 }),
    ];
    const names = sortJobsByNextRun(rows).map((r) => r.name);
    expect(names).toEqual(['Sooner', 'Middle', 'Later']);
  });

  it('a backed-off job sorts by its pushed-out time, not its old schedule', () => {
    // The scheduler stored 45 after backoff; a row recomputed from the old
    // schedule would have said 15 and sorted ahead of everything.
    const rows = [row('BackedOff', { nextRunAt: 45 }), row('OnSchedule', { nextRunAt: 30 })];
    const names = sortJobsByNextRun(rows).map((r) => r.name);
    expect(names).toEqual(['OnSchedule', 'BackedOff']);
  });

  it('puts paused jobs last whatever their stored time says, in name order', () => {
    const rows = [
      row('PausedEarly', { enabled: false, nextRunAt: 5 }),
      row('Active', { nextRunAt: 50 }),
      row('PausedLate', { enabled: false, nextRunAt: null }),
    ];
    const names = sortJobsByNextRun(rows).map((r) => r.name);
    expect(names).toEqual(['Active', 'PausedEarly', 'PausedLate']);
  });

  it('breaks a tie on the due date by name, not by store order', () => {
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
