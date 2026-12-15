/**
 * Counts rounds that think at length without changing anything, and nudges the
 * model when three of them land in a row (plan
 * `docs/plans/2026-12-15-thinking-loop-guard.md`, Part B). The guard is pure:
 * it never throws, never ends the turn, and holds no module-level state — a
 * fresh instance starts at 0.
 *
 * A "heavy round" is reasoning of at least `HEAVY_REASONING_TOKENS` estimated
 * tokens in which no mutating tool succeeded. Reasoning tokens are always
 * estimated as `Math.ceil(reasoning.length / 4)`: stream usage carries no
 * reasoning-token count (Strata does not send one), so one shared rule covers
 * every model. A successful mutating tool resets the count; light reasoning
 * with no mutation leaves the count alone, because reading is normal.
 */

export const HEAVY_REASONING_TOKENS = 4000;
const HEAVY_ROUNDS_NUDGE = 3;

/** The one estimate shared by every model: about 4 characters per token. */
export function estimateReasoningTokens(reasoning: string): number {
  return Math.ceil(reasoning.length / 4);
}

/** The internal user message pushed into the transcript and the session log. */
export function thinkingNudge(): string {
  return (
    `[Forge] You have thought at length for ${HEAVY_ROUNDS_NUDGE} rounds without changing a file. ` +
    'Stop weighing options. For each choice still open, pick the simplest option and state it ' +
    "in one line, then make your first edit now. If something truly needs the person's decision, " +
    'ask it with ask_user instead of deciding it in your thinking.'
  );
}

export class ThinkingLoopGuard {
  private heavyRounds = 0;

  /**
   * Feed one tool-calling round: its estimated reasoning tokens and whether a
   * mutating tool succeeded. Returns the nudge text when one is due, else
   * undefined. After a nudge the count goes back to 0, so the nudge can come
   * again only after this many more heavy rounds in a row — at most one nudge
   * per streak, never two in a row.
   */
  afterRound(estimatedTokens: number, mutatingSucceeded: boolean): string | undefined {
    if (mutatingSucceeded) {
      this.heavyRounds = 0;
      return undefined;
    }
    if (estimatedTokens < HEAVY_REASONING_TOKENS) return undefined;
    this.heavyRounds += 1;
    if (this.heavyRounds < HEAVY_ROUNDS_NUDGE) return undefined;
    this.heavyRounds = 0;
    return thinkingNudge();
  }
}
