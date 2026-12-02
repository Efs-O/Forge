/**
 * The machine's local calendar and wall clock, as the model is allowed to see
 * them.
 *
 * Two consumers, two different rules, and the split is the point:
 *
 * - `localDate()` goes in the per-turn context (turnContext.ts), snapshotted
 *   once per turn. DATE only. It used to sit in the system prompt on the
 *   theory that it moves at an hour nobody is mid-turn; long unattended chats
 *   were, and each midnight cost a full re-read of the conversation.
 * - `localTimeOfDay()` goes in a TOOL RESULT, never the prompt. A tool result
 *   is appended after everything already cached, so a clock there costs no
 *   re-evaluation, and it arrives at the one moment it is true.
 *
 * The model needs local time to report clock-based schedules accurately;
 * durations alone do not identify the current time.
 */

const pad = (value: number): string => String(value).padStart(2, '0');

/** Today, local, as `YYYY-MM-DD`. Never carries a time -- see above. */
export function localDate(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * The wall clock, local, as 24-hour `HH:MM`. No seconds: the coarsest form
 * that still answers "how long has this been going", and one that reads the
 * same as the timestamps the user sees on their own messages.
 */
export function localTimeOfDay(now: Date = new Date()): string {
  return `${pad(now.getHours())}:${pad(now.getMinutes())}`;
}
