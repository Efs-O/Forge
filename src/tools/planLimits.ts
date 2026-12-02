/**
 * Bounds on the agent-written task plan.
 *
 * `update_plan` is auto-approved, so a model can write this state with no
 * confirmation gate, and the result is both persisted to session.json AND
 * re-injected into every subsequent request. Unbounded, that is a context leak
 * that compounds each round rather than a one-off mistake.
 */
export const PLAN_MAX_ITEMS = 20;
export const PLAN_ITEM_MAX_CHARS = 500;
