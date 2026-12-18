/** JSON type checks and range text for declared tool arguments, used by ToolRegistry's refusals. */

/** A declared property, narrowed to the two fields the refusals read. */
export type DeclaredProperty = {
  type?: unknown;
  /** The schema's allowed values; `ToolRegistry` reads a string enum to coerce a
   *  bare number (`time_signature: 4` → `"4"`). Optional and `unknown` because
   *  it is a JSON-schema field, not a typed one. */
  enum?: unknown | undefined;
  items?: unknown;
  minimum?: unknown;
  maximum?: unknown;
  exclusiveMinimum?: unknown;
  exclusiveMaximum?: unknown;
};

export function matchesJsonType(value: unknown, type: string): boolean {
  switch (type) {
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    default:
      return true;
  }
}

export function jsonTypeExample(type: string, schema: DeclaredProperty): string | undefined {
  switch (type) {
    case 'array':
      return '[]';
    case 'object':
      return '{}';
    case 'integer':
      return String(typeof schema.minimum === 'number' ? schema.minimum : 1);
    case 'number':
      return String(
        typeof schema.minimum === 'number'
          ? schema.minimum
          : typeof schema.exclusiveMinimum === 'number'
            ? schema.exclusiveMinimum + 0.1
            : 0,
      );
    case 'boolean':
      // Naming one example value used to be a trap: a model that meant `true` read "Resend the
      // call with background as false" and obeyed it. One lab arm hit that four times and then
      // gave up on background jobs altogether (T2 arm A2).
      return 'true or false';
    case 'string':
      return '"text"';
    default:
      return undefined;
  }
}

export function jsonTypeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'an object';
  return `a ${typeof value}`;
}

/**
 * Refusal text when an array argument is well-formed at the top level but its
 * ELEMENTS are the wrong kind: `ask_user` takes `questions` as an array of
 * `{question, options}` objects, and an agent that had just been told to send "a
 * bare array" sent `["", ""]` — valid JSON, an array, and still useless to the
 * handler. The top-level array check alone cannot see it.
 *
 * Only the element TYPE is judged, never the keys inside an element: a
 * half-built OBJECT still reaches the handler, which owns the field-level
 * message (`apply_line_edits` names the operation and the missing field).
 * For an entry that is not an object at all, THIS refusal is the one the model
 * sees — `invalidArgs` runs before the handler (`ToolDispatch.ts:225`, handler
 * at `:293`) — and it is the better of the two: it names the field, the entry
 * index and the type, where the handler's own `operation N must be an object`
 * would name only the index. The handler keeps that branch for callers that
 * dispatch without this pre-check (`contactWebTools`, the benchmark tool host).
 * An earlier version of this comment claimed the opposite, which made the
 * ordering look like a bug when it is the intended precedence (audit F3,
 * The refusal keeps the malformed value's required shape explicit.
 */
export function invalidArrayItems(
  name: string,
  declared: Array<[string, DeclaredProperty]>,
  present: Record<string, unknown>,
): string | undefined {
  for (const [key, schema] of declared) {
    if (schema?.type !== 'array') continue;
    const value = present[key];
    if (!Array.isArray(value)) continue;
    const itemSchema =
      schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)
        ? (schema.items as { type?: unknown })
        : undefined;
    if (itemSchema?.type !== 'object') continue;
    const bad = value
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item === null || typeof item !== 'object' || Array.isArray(item));
    if (bad.length === 0) continue;
    const where = bad
      .slice(0, 3)
      .map(
        ({ item, index }) =>
          `entry ${index + 1} (${item === null ? 'null' : Array.isArray(item) ? 'array' : typeof item})`,
      )
      .join(', ');
    const more = bad.length > 3 ? ` and ${bad.length - 3} more` : '';
    const message = `Error: ${name} "${key}" entries must be objects, not ${where}${more}. Resend each entry as an object with the fields the schema declares.`;
    if (message.length <= 200) return message;
    const shorter = `Error: ${name} "${key}" has entries that are not objects. Resend each entry as an object.`;
    // Same three-tier bound as the boolean refusal: name the field when it fits,
    // else a generic that still names the tool and the fix.
    return shorter.length <= 200
      ? shorter
      : 'Error: invalid array argument; its entries must be objects.';
  }
  return undefined;
}

export function numericRange(schema: DeclaredProperty): string {
  const text = numericRangeText(schema);
  return text ? ` from ${text}` : '';
}

export function numericRangeText(schema: DeclaredProperty): string {
  const min = typeof schema.minimum === 'number' ? schema.minimum : undefined;
  const max = typeof schema.maximum === 'number' ? schema.maximum : undefined;
  const exclusiveMin =
    typeof schema.exclusiveMinimum === 'number' ? schema.exclusiveMinimum : undefined;
  const exclusiveMax =
    typeof schema.exclusiveMaximum === 'number' ? schema.exclusiveMaximum : undefined;
  if (min !== undefined && max !== undefined) return `${min} to ${max}`;
  if (exclusiveMin !== undefined && max !== undefined)
    return `greater than ${exclusiveMin} and at most ${max}`;
  if (min !== undefined && exclusiveMax !== undefined)
    return `at least ${min} and less than ${exclusiveMax}`;
  if (exclusiveMin !== undefined && exclusiveMax !== undefined)
    return `greater than ${exclusiveMin} and less than ${exclusiveMax}`;
  if (min !== undefined) return `at least ${min}`;
  if (max !== undefined) return `at most ${max}`;
  if (exclusiveMin !== undefined) return `greater than ${exclusiveMin}`;
  if (exclusiveMax !== undefined) return `less than ${exclusiveMax}`;
  return 'the declared range';
}
