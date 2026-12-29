import { z } from 'zod';

/**
 * `brave` remains in the enum so the refine can name the removed provider and
 * give an actionable replacement; otherwise Zod rejects it with a generic enum
 * error first.
 */
// Tombstone: delete after 1.0.0 (test/unit/Tombstones.test.ts).
export const SearchConfigSchema = z
  .object({
    provider: z.enum(['duckduckgo', 'tavily', 'brave']),
    fallback: z.enum(['tavily', 'brave']).optional(),
    secret_key_name: z.string().min(1).optional(),
    max_results: z.number().int().positive().optional(),
  })
  .superRefine((search, ctx) => {
    for (const field of ['provider', 'fallback'] as const) {
      if (search[field] !== 'brave') continue;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field],
        message:
          'Brave was removed from Forge on 2026-11-05. ' +
          (field === 'provider'
            ? 'Set search.provider to "duckduckgo" (no key) or "tavily" (needs a key).'
            : 'Set search.fallback to "tavily", or delete the line.'),
      });
    }
  });
