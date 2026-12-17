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
        'The file to edit: workspace-relative or absolute path. The path goes here once; an operation may repeat the same path, and a call with no top-level path takes the one path the operations name.',
    },
    operations: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_EDIT_OPERATIONS,
      description: 'The edits to apply to that file, in line order; the ranges must not overlap.',
      items: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            minLength: 1,
            description:
              'Optional: the same file as the top-level path. A call without a top-level path uses the one path the operations name; operations naming different files are refused.',
          },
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
  // Calls that named the file inside every operation instead of once here used
  // to be refused for a field the tool can read from the operations it already
  // has. Declaring it required would let `ToolRegistry.invalidArgs` refuse
  // the call before this tool had a chance to lift it.
  required: ['operations'],
  additionalProperties: false,
};
