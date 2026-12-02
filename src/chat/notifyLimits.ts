/** Notifications a single turn may send in a burst before the tool refuses. */
export const NOTIFY_TURN_LIMIT = 5;

/** Quiet time restores the full burst budget, allowing periodic long-run reports while limiting rapid repeats. */
export const NOTIFY_IDLE_RESET_MS = 5 * 60_000;
