/**
 * The typed readers for tool arguments.
 *
 * A tool's handler receives `Record<string, unknown>`: the model's JSON, parsed
 * but not checked against anything. Reading one argument used to mean writing
 * `args['path'] as string` — an unchecked claim about a value nobody looked at.
 * The registry does check a declared argument's JSON type before the handler
 * runs (`ToolRegistry.invalidArgs` → `matchesJsonType`), so for a call that came
 * through the model that cast was already true; but a tool can also be dispatched
 * without that pre-check (the benchmark tool host, `contactWebTools`), and there
 * the same cast handed `undefined` or an object to code that expected a path.
 *
 * Checking the field is the whole test, so this owns it: every reader below
 * tests `typeof` and nothing is cast. A reader returns the value exactly as the
 * cast returned it — no trimming, no default, no coercion — so converting a call
 * site cannot change what a working call does.
 *
 * **Refusals name the tool and the field**, in the wording
 * `media/mediaArgs.ts` already uses, because a refusal an agent can act on is
 * the difference between a wasted round and a fixed one.
 *
 * **Arrays are checked at the top level only.** The registry's array check is
 * `Array.isArray` (`matchesJsonType`), and it looks at element types only when
 * the schema declares `items: { type: 'object' }`; a `["a", 5]` sent for a
 * string array reaches the handler today. Rejecting such an element here would
 * turn a call that works into a refusal, so the element type stays the handler's
 * business — the guard says what it proves.
 *
 * **Not every `args['x'] as string` belongs here.** A reader throws, and a
 * refusal is a decision about a call; some readers of the argument bag run
 * before the registry has made that decision. `ToolRegistry.invalidArgs` calls
 * `refuseBeforeApproval` (`:135`) before it refuses a missing required argument
 * (`:161`) or a wrong JSON type (`:176`), and the owner-only write wall
 * (`ownerPathsWriteGuard.ts`) reaches the arguments through
 * `tool.mutation.paths(args)`, which skips anything that is not a string. A
 * `mutation.paths` callback therefore keeps its cast: a missing path must reach
 * the guard as `undefined` and be skipped, so the model gets the registry's
 * `missing required argument` refusal rather than one from a guard that had not
 * looked. `test/integration/OwnerOnlyFileTools.test.ts` pins that order.
 */

/** A tool's argument bag, as every handler receives it. */
type Args = Record<string, unknown>;

/** A string argument the tool cannot run without. */
export function stringArg(args: Args, name: string, toolName: string): string {
  const value = args[name];
  if (value === undefined || value === null) {
    throw new Error(`${toolName}: "${name}" is required and must be a string.`);
  }
  if (typeof value !== 'string') {
    throw new Error(`${toolName}: "${name}" must be a string, not ${typeof value}.`);
  }
  return value;
}

/** A string argument the tool can run without: absent reads as `undefined`, exactly as the cast did. */
export function optionalStringArg(args: Args, name: string, toolName: string): string | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`${toolName}: "${name}" must be a string, not ${typeof value}.`);
  }
  return value;
}

/** A number argument the tool cannot run without. */
export function numberArg(args: Args, name: string, toolName: string): number {
  const value = args[name];
  if (value === undefined || value === null) {
    throw new Error(`${toolName}: "${name}" is required and must be a number.`);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${toolName}: "${name}" must be a number.`);
  }
  return value;
}

/**
 * A number argument the tool can run without: absent reads as `undefined`,
 * exactly as the cast did. The bounds are for a range the tool's schema does not
 * carry; a declared `minimum`/`maximum` is already enforced by the registry.
 */
export function optionalNumberArg(
  args: Args,
  name: string,
  toolName: string,
  { min, max, integer = false }: { min?: number; max?: number; integer?: boolean } = {},
): number | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${toolName}: "${name}" must be a number.`);
  }
  if (integer && !Number.isInteger(value)) {
    throw new Error(`${toolName}: "${name}" must be a whole number.`);
  }
  if (min !== undefined && value < min) {
    throw new Error(`${toolName}: "${name}" must be at least ${min}.`);
  }
  if (max !== undefined && value > max) {
    throw new Error(`${toolName}: "${name}" must be at most ${max}.`);
  }
  return value;
}

/** A boolean argument the tool can run without: absent reads as `undefined`, exactly as the cast did. */
export function optionalBooleanArg(
  args: Args,
  name: string,
  toolName: string,
): boolean | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    throw new Error(`${toolName}: "${name}" must be true or false.`);
  }
  return value;
}

/**
 * `true` only for an array. This proves the top level, which is all the registry
 * proves for an array argument; the declared element type is what makes the
 * narrowed type a `string[]`, not a per-entry check.
 */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value);
}

/** A string-array argument the tool cannot run without. */
export function stringArrayArg(args: Args, name: string, toolName: string): string[] {
  const value = args[name];
  if (value === undefined || value === null) {
    throw new Error(`${toolName}: "${name}" is required and must be an array of strings.`);
  }
  if (!isStringArray(value)) {
    throw new Error(`${toolName}: "${name}" must be an array of strings, not ${typeof value}.`);
  }
  return value;
}

/** A string-array argument the tool can run without: absent reads as `undefined`, exactly as the cast did. */
export function optionalStringArrayArg(
  args: Args,
  name: string,
  toolName: string,
): string[] | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (!isStringArray(value)) {
    throw new Error(`${toolName}: "${name}" must be an array of strings, not ${typeof value}.`);
  }
  return value;
}
