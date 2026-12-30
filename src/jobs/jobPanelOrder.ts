/**
 * The sessions panel's Jobs order: the panel lists jobs by the scheduler's
 * own stored due date — `state.next_due_at`, the number the tick's `isDue`
 * reads and backoff pushes out — soonest first, so the row someone is waiting
 * for sits at the top.
 *
 * The snapshot hands each row that number through as `nextRunAt` (an enabled
 * job with none runs on the next tick, so the snapshot maps it to now); this
 * module holds no clock math of its own and only orders rows. Paused jobs go
 * last whatever their stored time says, and a tie falls back to the name, so
 * the order never depends on the store's read order.
 */

/** The fields a row carries for the soonest-first sort. */
export interface NextRunSortable {
  name: string;
  enabled: boolean;
  /** The scheduler's stored due date in epoch ms, or null when there is none. */
  nextRunAt: number | null;
}

/**
 * Order panel rows soonest-first: enabled rows ascending by their stored due
 * date, then paused rows and rows without one, each group in name order. The
 * input is not mutated.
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
