import { z } from 'zod';

/**
 * `tools:` — settings the tool layer reads at call time, not at registration.
 * Split out of `schema.ts` the way `fetchSchema.ts` and `jobsSchema.ts` were,
 * so the file that holds the whole config shape does not grow past its own
 * 500-line cap (the rule `tools.file_length_warning` exists to enforce).
 *
 * Every block here is OFF when absent: a tool result must not change for a
 * workspace that never asked for it. The 500-line file cap is this repo's
 * convention, not a universal one, so there is no built-in default to fall
 * back on — `elapsed_time_note` uses the same "absent means off" shape.
 */
export const FileLengthWarningSchema = z
  .object({
    /** At this line count the write result starts saying so. */
    warn_at: z.number().int().positive(),
    /** Above this the result says the file is over the limit. */
    max: z.number().int().positive(),
    /**
     * Globs a written file must match for the warning to apply. `**` crosses
     * folders; a pattern with no slash matches at any depth. Absent means every
     * file the tool writes; an empty list matches nothing, so it never warns.
     */
    globs: z.array(z.string().min(1)).optional(),
  })
  .superRefine((warning, context) => {
    // A `warn_at` at or above `max` would skip the "plan where to split" line
    // and reach straight to the over-the-limit one, or warn on every file.
    if (warning.warn_at >= warning.max) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['warn_at'],
        message: 'tools.file_length_warning.warn_at must be lower than max',
      });
    }
  });

/** Diagnostics are enabled by default; `settle_ms` is a maximum wait shortened by quiet events. */
export const EditDiagnosticsSchema = z
  .object({
    /** Off restores today's write results exactly: no note, no wait. */
    enabled: z.boolean().optional(),
    /** 0-15000 ms; the ceiling on the wait for the language service. */
    settle_ms: z.number().int().min(0).max(15_000).optional(),
    /** 1-50 problems a result may name; the rest are counted, not shown. */
    max_items: z.number().int().min(1).max(50).optional(),
  })
  .strict()
  .optional();

export const ToolsConfigSchema = z
  .object({
    /**
     * The file-length warning. Absent means no write tool result changes: the
     * cap is this repo's rule, so a fresh workspace gets nothing until its own
     * `FORGE.md` or config says otherwise.
     */
    file_length_warning: FileLengthWarningSchema.optional(),
    /** ON when absent — see `EditDiagnosticsSchema` above for why this block
     * breaks the "absent means off" rule the rest of this file follows. */
    edit_diagnostics: EditDiagnosticsSchema,
  })
  .optional();

/** Skills are enabled by default; set `skills.enabled: false` to disable the catalog. */
export const SkillsConfigSchema = z
  .object({
    /** Off hides the catalog, the `load_skill` schema and every skill's text. */
    enabled: z.boolean().optional(),
  })
  .strict()
  .optional();
