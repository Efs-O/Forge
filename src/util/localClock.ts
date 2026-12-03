/** Local date is snapshotted once per turn; local time is provided in tool
 * results so it reflects the moment of use without invalidating the prompt.
 * Both values use the machine's local clock for schedule interpretation.
 */

const pad = (value: number): string => String(value).padStart(2, '0');

/** Today, local, as `YYYY-MM-DD`. Never carries a time -- see above. */
export function localDate(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Local wall clock in 24-hour `HH:MM` form. */
export function localTimeOfDay(now: Date = new Date()): string {
  return `${pad(now.getHours())}:${pad(now.getMinutes())}`;
}
