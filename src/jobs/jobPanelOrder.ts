/**
 * The sessions panel's Jobs order: when each job is next scheduled to run,
 * soonest first, so the row someone is waiting for sits at the top instead of
 * wherever the store's creation order happens to leave it.
 *
 * The next-run time is computed here in one place, on top of `nextDue` from
 * `schedule.ts` — the same clock math the scheduler ticks on, so this module
 * adds no second copy of the daily, weekly and interval rules.
 */
import type { Schedule } from './jobSchema';
import { nextDue } from './schedule';

/** The fields a row carries for the soonest-first sort. */
export interface NextRunSortable {
  name: string;
  enabled: boolean;
  /** Epoch ms of the next run, or null when the job has none. */
  nextRunAt: number | null;
}

/**
 * When a job is next scheduled to run, as epoch ms, or null when it has no
 * next run:
 *
 * - `daily` / `weekly`: the next occurrence of the clock time after `now`; a
 *   time already past today wraps to tomorrow, and a weekly job lands on its
 *   next wanted weekday (`nextDue` owns both).
 * - `interval`: the last run plus the interval. A job that has never run has
 *   no anchor, so it reports null and the panel shows it last.
 */
export function nextRunAtMs(
  schedule: Schedule,
  lastRunAt: number | null,
  now: Date,
): number | null {
  if (schedule.kind === 'interval') {
    if (lastRunAt === null) return null;
    return nextDue(schedule, new Date(lastRunAt)).getTime();
  }
  return nextDue(schedule, now).getTime();
}

/**
 * Order panel rows soonest-first: enabled jobs with a next run ascending by
 * that time, then disabled jobs and jobs without one, each group in name
 * order. A tie on the run time falls back to the name, so the order never
 * depends on the store's read order. The input is not mutated.
 */
export function sortJobsByNextRun<T extends NextRunSortable>(rows: readonly T[]): T[] {
  const byName = (a: NextRunSortable, b: NextRunSortable): number => {
    if (a.name === b.name) return 0;
    return a.name < b.name ? -1 : 1;
  };
  const scheduled = rows.filter((row) => row.enabled && row.nextRunAt !== null);
  const unscheduled = rows.filter((row) => !row.enabled || row.nextRunAt === null);
  scheduled.sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0) || byName(a, b));
  unscheduled.sort(byName);
  return [...scheduled, ...unscheduled];
}
