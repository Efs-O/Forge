/**
 * The advertised parameter schema for `apply_line_edits`, in its own module so
 * `structuredEditTool.ts` stays inside the 500-line gate — the same reason
 * `desktopToolArgs.ts` exists. Every advertised parameter, nested ones included,
 * carries a description: what the value is and where the model gets it. The
 * caps live here too, so the schema and the handler cannot disagree about them.
 */

/** Cap on one call's operations; `applyLineEditsToContent` enforces the same number. */
export const MAX_EDIT_OPERATIONS = 20;

/** A call is refused before anything is read when one of these is missing. */
export const OPERATION_REQUIRED_FIELDS = ['expected_text', 'replacement_text'] as const;

export const applyLineEditsParameters = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      minLength: 1,
      description:
        'The file to edit: workspace-relative or absolute path. Send it on every call; a call without one is refused.',
    },
    operations: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_EDIT_OPERATIONS,
      description: 'The edits to apply to that file, in line order; the ranges must not overlap.',
      items: {
        type: 'object',
        properties: {
          start_line: {
            type: 'integer',
            minimum: 1,
            description: 'First line of the range to replace, counting from 1.',
          },
          end_line: {
            type: 'integer',
            minimum: 1,
            description:
              'Last line of the range to replace, counting from 1. Omit it and the range is taken as long as expected_text.',
          },
          expected_text: {
            type: 'string',
            minLength: 1,
            description:
              'The current lines of that range, copied exactly from your last read of the file, one line per newline.',
          },
          replacement_text: {
            type: 'string',
            description: 'The new text for that range. An empty string deletes it.',
          },
        },
        required: [...OPERATION_REQUIRED_FIELDS],
        additionalProperties: false,
      },
    },
  },
  // `path` is not required; operations may supply it when the top-level field is absent.
  // the file inside every operation instead of once here, and were
  // refused for a field the tool can read from the operations it already
  // has. Declaring it required would let `ToolRegistry.invalidArgs` refuse
  // the call before this tool had a chance to lift it.
  required: ['operations'],
  additionalProperties: false,
};
