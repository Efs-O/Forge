/** Notifications a single turn may send in a burst before the tool refuses. */
export const NOTIFY_TURN_LIMIT = 5;

/**
 * Quiet time that returns the whole budget.
 *
 * The cap was sized against `max_tool_rounds` (40) to stop a runaway loop
 * spamming one turn -- see docs/plans/NOTIFY_USER_PLAN.md, which logs the 5 as
 * a guess to revisit. The case it did not anticipate is a long unattended run:
 * an overnight benchmark is ONE turn, so a user who asked for a report every
 * two hours got four of them and then silence, and the refusal told the agent
 * to "put it in your final reply" -- hours away, when the run ends.
 *
 * Gating on quiet time rather than on a bigger number is what separates the
 * two cases without having to tell them apart: spam is bursty by definition,
 * and a cadence report is spaced by definition. Five minutes of silence buys
 * back the full five, so a 2-hour cadence never meets the cap at all, while a
 * loop calling this every round still hits it on the sixth call.
 */
export const NOTIFY_IDLE_RESET_MS = 5 * 60_000;
