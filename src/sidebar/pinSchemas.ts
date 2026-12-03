/** Persisted schemas for prompt-head pins; keep them in this leaf module to avoid an import cycle.
 * `sessionTypes.ts` validates them and each pin module derives its runtime type from its schema.
 */

import { z } from 'zod';
import { TIPS_PIN_TEXT_MAX_CHARS } from '../llm/codingTipsBudget';

/** FORGE.md's pin: `text` is '' when no FORGE.md applies. */
export const forgeInstructionsPinSchema = z
  .object({
    text: z.string(),
    windowStart: z.number().int().min(0),
    /** The newest text delivered by a note, and the message that carries it. */
    announced: z.object({ text: z.string(), messageIndex: z.number().int() }).strict().optional(),
  })
  .strict();

/** Bound pinned tips using the budget owner; larger persisted values are corrupt.
 * The Forge instruction pin is bounded by its producer and is not constrained here.
 */

/**
 * The tips pin: the same shape minus `announced`, because a changed tips table
 * is not announced — it reaches the model when the window moves.
 */
export const codingTipsPinSchema = z
  .object({
    /** '' when there is no table at all, so the pin can hold it without `undefined`. */
    text: z.string().max(TIPS_PIN_TEXT_MAX_CHARS),
    windowStart: z.number().int().min(0),
  })
  .strict();
