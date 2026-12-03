/**
 * The plan status vocabulary, apart from the schema that carries it.
 *
 * `sessionTypes.ts` owns the persisted conversation shape and is already at the
 * 500-line gate, so the status words live here: this file knows nothing about
 * conversations, only about the three states a plan item can be in and the two
 * spellings models send for them.
 */
export const PLAN_STATUSES = ['pending', 'active', 'done'] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

/** Accept only explicit status aliases and store canonical spellings.
 * Refuse unknown synonyms; every downstream reader sees only the three canonical states.
 */
export const PLAN_STATUS_ALIASES: Partial<Record<string, PlanStatus>> = {
  in_progress: 'active',
  completed: 'done',
};

/** Canonicalise an alias; pass anything else through for the enum to judge. */
export function canonicalPlanStatus(value: unknown): unknown {
  const alias = typeof value === 'string' ? PLAN_STATUS_ALIASES[value] : undefined;
  return alias ?? value;
}
