import type { ToolDefinition } from '../llm/types';
import { recordNativeLazyTool } from './lazyToolGroups';
import type { ExfilTaintStore } from './exfilTaint';
import type { LazyToolGroupState } from './lazyToolGroups';
import {
  advertisedValues,
  brokenJsonArgumentMismatch,
  cutOffArgumentMismatch,
  missingArgumentError,
} from './toolErrorText';
import { recoverFoldedParameters, repairParameterMarkup } from './toolArgumentMarkup';
import {
  applyArgumentRewrites,
  retiredShapeRefusal,
  unknownArgumentRefusal,
} from './argumentAliases';
import {
  repairDeclaredJsonArguments,
  restoreStringArrayItemEscapes,
  type JsonArgumentRepairReport,
} from './jsonArgumentRepair';
/** The declarations live in `toolContract.ts`; re-exported from here so every
 *  consumer that has always imported them from the registry keeps working. */
export {
  ALL_TOOL_PERMISSIONS,
  type ToolPermission,
  type ToolApprovalMetadata,
  type MultimodalToolResult,
  type ToolHandlerResult,
  type ToolHandler,
  type ToolHandlerContext,
  type RegisteredTool,
} from './toolContract';
import {
  type ToolPermission,
  type ToolHandlerResult,
  type ToolHandlerContext,
  type RegisteredTool,
} from './toolContract';
import {
  type DeclaredProperty,
  matchesJsonType,
  jsonTypeExample,
  jsonTypeName,
  invalidArrayItems,
  numericRange,
  numericRangeText,
} from './toolArgumentTypes';
import { updatePlanFieldError } from './planTools';

function isDeclaredProperty(value: unknown): value is DeclaredProperty {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/**
 * Central catalog of available tools.
 * Tools are registered with a permission tier and a strict JSON Schema.
 * The unified Forge turn checks permission before dispatch.
 */
function coerceQuotedBooleans(properties: unknown, present: Record<string, unknown>): void {
  if (typeof properties !== 'object' || properties === null) return;
  for (const [key, rawSchema] of Object.entries(properties)) {
    if (!isDeclaredProperty(rawSchema) || rawSchema.type !== 'boolean') continue;
    const value = present[key];
    if (typeof value !== 'string') continue;
    const lowercase = value.trim().toLowerCase();
    if (lowercase === 'true') present[key] = true;
    else if (lowercase === 'false') present[key] = false;
  }
}

/** The enum's strings when the property declares `'string'` (or a union that
 *  includes it) with a non-empty, all-string `enum`; undefined otherwise. */
function allowsStringEnum(rawSchema: DeclaredProperty): readonly string[] | undefined {
  const expected: unknown = rawSchema.type;
  const types = Array.isArray(expected) ? expected : [expected];
  if (!types.includes('string')) return undefined;
  const values: unknown = rawSchema.enum;
  if (!Array.isArray(values) || values.length === 0) return undefined;
  if (!values.every((entry): entry is string => typeof entry === 'string')) return undefined;
  return values;
}

/** A finite JSON number naming one of a string enum's values (`time_signature:
 *  4` for enum `["2","3","4","6"]`) is rewritten in place to that string, so the
 *  handler's `enumArg` receives what the schema declares and the declared-type
 *  check at the end of `invalidArgs` passes. A number outside the enum, or any
 *  other mismatch, keeps the existing refusal. */
function coerceNumericEnumStrings(properties: unknown, present: Record<string, unknown>): void {
  if (typeof properties !== 'object' || properties === null) return;
  for (const [key, rawSchema] of Object.entries(properties)) {
    if (!isDeclaredProperty(rawSchema)) continue;
    const allowed = allowsStringEnum(rawSchema);
    if (!allowed) continue;
    const value = present[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    const text = String(value);
    if (allowed.includes(text)) present[key] = text;
  }
}

function numericBoundsError(
  name: string,
  key: string,
  value: number,
  schema: DeclaredProperty,
): string | undefined {
  if (schema.type === 'integer' && !Number.isInteger(value)) {
    return `Error: ${name}: "${key}" must be an integer${numericRange(schema)}. Resend it in that range.`;
  }
  const min = typeof schema.minimum === 'number' ? schema.minimum : undefined;
  const max = typeof schema.maximum === 'number' ? schema.maximum : undefined;
  const exclusiveMin =
    typeof schema.exclusiveMinimum === 'number' ? schema.exclusiveMinimum : undefined;
  const exclusiveMax =
    typeof schema.exclusiveMaximum === 'number' ? schema.exclusiveMaximum : undefined;
  if (
    (min !== undefined && value < min) ||
    (max !== undefined && value > max) ||
    (exclusiveMin !== undefined && value <= exclusiveMin) ||
    (exclusiveMax !== undefined && value >= exclusiveMax)
  ) {
    return `Error: ${name}: "${key}" must be within ${numericRangeText(schema)}. Resend it in that range.`;
  }
  return undefined;
}

function hasNumericBounds(schema: DeclaredProperty): boolean {
  return (
    typeof schema.minimum === 'number' ||
    typeof schema.maximum === 'number' ||
    typeof schema.exclusiveMinimum === 'number' ||
    typeof schema.exclusiveMaximum === 'number'
  );
}

function declaredTypeError(
  name: string,
  declared: readonly [string, DeclaredProperty][],
  present: Record<string, unknown>,
): string | undefined {
  for (const [key, schema] of declared) {
    const expected = schema?.type;
    const value = present[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      const boundsError = numericBoundsError(name, key, value, schema);
      if (boundsError) return boundsError;
    }
    // A union type (e.g. ["string","number"] for an HWND the model may send
    // either way): every listed type is checked, so a boolean or an object
    // cannot slip through a hole in the schema the way an unread type would.
    if (Array.isArray(expected)) {
      const list = expected.filter((t): t is string => typeof t === 'string');
      if (list.length === 0 || list.some((t) => matchesJsonType(present[key], t))) continue;
      return (
        `Error: ${name}: "${key}" must be a JSON ${list.join(' or ')}, not ` +
        `${jsonTypeName(present[key])}. Resend the call with ${key} as ` +
        `${jsonTypeExample(list[0], schema) ?? 'a value of one of those types'}.`
      );
    }
    if (typeof expected !== 'string' || matchesJsonType(present[key], expected)) continue;
    const example = jsonTypeExample(expected, schema);
    if (example) {
      const range =
        (expected === 'integer' || expected === 'number') && hasNumericBounds(schema)
          ? ` in range ${numericRangeText(schema)}`
          : '';
      const cutOff = cutOffArgumentMismatch(name, key, expected, range, present[key]);
      if (cutOff) return cutOff;
      const broken = brokenJsonArgumentMismatch(name, key, expected, present[key]);
      if (broken) return broken;
      return (
        `Error: ${name}: "${key}" must be a JSON ${expected}${range}, not ${jsonTypeName(present[key])}. ` +
        `Resend the call with ${key} as ${example}.`
      );
    }
  }
  return undefined;
}

function unknownOrMissingError(
  tool: RegisteredTool,
  advertisedParameters: RegisteredTool['definition']['function']['parameters'],
  present: Record<string, unknown>,
): string | undefined {
  const { name, parameters } = tool.definition.function;
  const advertisedProperties = advertisedParameters.properties;
  if (
    advertisedParameters.additionalProperties === false &&
    typeof advertisedProperties === 'object' &&
    advertisedProperties !== null
  ) {
    const declaredKeys = Object.keys(advertisedProperties);
    const unknown = Object.keys(present).filter(
      (key) => !Object.hasOwn(advertisedProperties, key) && present[key] !== undefined,
    );
    if (unknown.length > 0) {
      return unknownArgumentRefusal(
        name,
        unknown,
        declaredKeys,
        Object.fromEntries(Object.entries(advertisedProperties)),
        present,
      );
    }
  }
  const required = Array.isArray(parameters.required) ? parameters.required : [];
  const missing = required.filter(
    (key): key is string => typeof key === 'string' && present[key] === undefined,
  );
  if (missing.length > 0) {
    return missingArgumentError(
      name,
      missing,
      // The enum the model was shown this turn, not the one in the static
      // schema — `toolErrorText.ts` owns that lookup and the sentence.
      advertisedValues(
        tool.describe ? tool.describe().function.parameters : tool.definition.function.parameters,
      ),
    );
  }
  return undefined;
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();
  private _lastJsonArgumentRepairs: JsonArgumentRepairReport = {
    replacedKeys: [],
    repairs: [],
    total: 0,
  };

  constructor(
    readonly exfilTaint?: ExfilTaintStore,
    readonly lazyToolGroups?: LazyToolGroupState,
  ) {}

  /** Read and clear the JSON-argument repairs recorded by the last `invalidArgs` call. */
  takeLastJsonArgumentRepairs(): JsonArgumentRepairReport {
    const r = this._lastJsonArgumentRepairs;
    this._lastJsonArgumentRepairs = { replacedKeys: [], repairs: [], total: 0 };
    return r;
  }

  register(tool: RegisteredTool): void {
    const name = tool.definition.function.name;
    if (this.tools.has(name)) {
      throw new Error(`ToolRegistry: duplicate tool name "${name}"`);
    }
    if (
      (tool.permission === 'write' || tool.permission === 'delete') &&
      !tool.mutation &&
      !tool.workspaceStateMutation
    ) {
      throw new Error(`ToolRegistry: mutating tool "${name}" must declare mutation metadata`);
    }
    if (tool.mutation && tool.workspaceStateMutation) {
      throw new Error(`ToolRegistry: tool "${name}" cannot mix file and workspace-state mutations`);
    }
    this.tools.set(name, tool);
    recordNativeLazyTool(name);
  }

  /** Refusal text for missing required fields or malformed booleans/arrays; some backends allow these through, where they would otherwise fail inside a handler or select the wrong path. */
  invalidArgs(
    tool: RegisteredTool,
    args: Record<string, unknown>,
    context?: Pick<ToolHandlerContext, 'conversationId' | 'clankerMode'>,
  ): string | undefined {
    const { name, parameters } = tool.definition.function;
    // JSON.parse can hand back `null` for a call whose arguments were "null".
    const present: Record<string, unknown> = typeof args === 'object' && args !== null ? args : {};
    const markupError = repairParameterMarkup(name, parameters.properties, present);
    if (markupError) return markupError;
    recoverFoldedParameters(parameters.properties, present); // leftovers: the leak refusal
    // The advertised schema, not the static one: `describe()` is what the model
    // was shown this turn, so a rename must target an argument it could really
    // have used. The unknown-key refusal below reads the same object.
    const advertisedParameters = tool.describe ? tool.describe().function.parameters : parameters;
    applyArgumentRewrites(name, advertisedParameters.properties, present);
    // A quoted boolean is the largest single refusal class we measured (11 hits in one clean
    // window on `shell`'s background flag alone, and the same shape on `read_file`'s numbering
    // flag), and it is
    // never ambiguous: its lowercase form is "true" or "false", and the property is declared
    // boolean. Coerce it here — `present` is the live `args` object, so the handler receives the
    // real boolean and the call simply works. Case is ignored because the 0.17.147 lab refused
    // `grep_search` `ignore_case: "True"` (Python's spelling) twice. Surrounding spaces are
    // stripped for the same reason: `"TRUE "` is the same claim as `"true"`, and the model that
    // emitted it meant the job to run in the background. Anything else ("yes", "1") stays a refusal.
    coerceQuotedBooleans(parameters.properties, present);
    // Same seam, same source (the static properties): a bare number that names
    // a string enum value (`time_signature: 4`) becomes that string here, so
    // `enumArg` downstream sees what the schema declares. Read before the
    // declared-type check at the end of this method would refuse it.
    coerceNumericEnumStrings(parameters.properties, present);
    // An array or object argument that arrived as hand-written JSON text is the
    // same call with one slip in it. Repair the three escape slips whose meaning
    // is certain and re-read the text; the handler then gets the real value and
    // the call runs. Everything else stays a refusal, with the position named.
    // See `jsonArgumentRepair.ts` for the measurement and why the structural
    // slips are not repaired.
    this._lastJsonArgumentRepairs = repairDeclaredJsonArguments(parameters.properties, present);
    // Strata's `coerce_value` (`frontend.py:1112`) decodes JSON text engine-side,
    // so a declared string array can reach Forge as a real array whose items hold
    // a TAB where the model typed `\t`. Give each such item its escape back — real
    // array or repaired text alike — and report it with the call's result. Every
    // declared string array in src is a path or key list, so none of the five
    // characters arrives legitimately. See `restoreStringArrayItemEscapes`.
    const restoredStringArrays = restoreStringArrayItemEscapes(parameters.properties, present);
    if (restoredStringArrays.length > 0) {
      this._lastJsonArgumentRepairs.restored = restoredStringArrays;
    }
    const preApproval = tool.refuseBeforeApproval?.(present, context);
    if (preApproval) return preApproval;
    if (name === 'update_plan') {
      const fieldError = updatePlanFieldError(present);
      if (fieldError) return fieldError;
    }
    const shapeError = unknownOrMissingError(tool, advertisedParameters, present);
    if (shapeError) return shapeError;
    const properties = parameters.properties;
    if (typeof properties !== 'object' || properties === null) return undefined;
    const declared: [string, DeclaredProperty][] = Object.entries(properties).flatMap(
      ([key, rawSchema]) =>
        present[key] !== undefined && isDeclaredProperty(rawSchema) ? [[key, rawSchema]] : [],
    );
    return declaredTypeError(name, declared, present) ?? invalidArrayItems(name, declared, present);
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  /** Returns definitions for all tools the current permission set allows and that pass their advertise predicate. */
  requiredPermissions(
    tool: RegisteredTool,
    args?: Record<string, unknown>,
  ): readonly ToolPermission[] {
    return [
      ...new Set([
        tool.permission,
        ...(tool.additionalPermissions ?? []),
        ...(args ? (tool.additionalPermissionsForArgs?.(args) ?? []) : []),
      ]),
    ];
  }

  isAllowed(tool: RegisteredTool, allowed: ReadonlySet<ToolPermission>): boolean {
    return this.requiredPermissions(tool).every((permission) => allowed.has(permission));
  }

  assertAllowed(
    tool: RegisteredTool,
    allowed: ReadonlySet<ToolPermission>,
    args?: Record<string, unknown>,
  ): void {
    const basePermissions = [tool.permission, ...(tool.additionalPermissions ?? [])];
    const missingBase = basePermissions.filter((permission) => !allowed.has(permission));
    const argumentPermissions = args ? (tool.additionalPermissionsForArgs?.(args) ?? []) : [];
    const missingFromArgs = argumentPermissions.filter((permission) => !allowed.has(permission));
    if (missingBase.length === 0 && missingFromArgs.length === 0) return;
    const name = tool.definition.function.name;
    if (missingBase.length === 0 && args && missingFromArgs.length > 0) {
      const action = args['action'];
      const permissionText = missingFromArgs.map((permission) => `"${permission}"`).join(', ');
      if (typeof action === 'string') {
        throw new Error(
          `ToolRegistry: ${name} action "${action}" needs the ${permissionText} permission, ` +
            `which this conversation does not have.`,
        );
      }
      throw new Error(
        `ToolRegistry: ${name} arguments need the ${permissionText} permission, ` +
          `which this conversation does not have.`,
      );
    }
    const alternative = name.startsWith('browser_')
      ? ' Use render_html_to_image with mode: "preview".'
      : '';
    throw new Error(
      `ToolRegistry: tool "${name}" is not available in this conversation.${alternative}`,
    );
  }

  definitions(allowed: Set<ToolPermission>): ToolDefinition[] {
    return [...this.tools.values()]
      .filter((t) => this.isAllowed(t, allowed) && (t.advertise === undefined || t.advertise()))
      .map((t) => (t.describe ? t.describe() : t.definition));
  }

  /**
   * Dispatches a tool call by name. Throws if the tool is unknown or
   * the required permission is not in the allowed set. The retired-shape check
   * runs before `assertAllowed` and any handler, because `benchmark/toolHost.ts`
   * and `contactWebTools.ts` skip `toolCallPreflight`, so no old shape may run by any route.
   */
  async dispatch(
    name: string,
    args: Record<string, unknown>,
    allowed: Set<ToolPermission>,
    context?: ToolHandlerContext,
  ): Promise<ToolHandlerResult> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`ToolRegistry: unknown tool "${name}"`);
    const retired = retiredShapeRefusal(name, args);
    if (retired) return retired;
    this.assertAllowed(tool, allowed, args);
    return tool.handler(args, context);
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  /**
   * Tools flagged `requiresVision`, keyed by name → refusal-message builder.
   * The single source of truth for the vision gate (B8): ModelTurn derives
   * both the advertise filter and the dispatch refusal map from this, so the
   * two halves cannot drift apart.
   */
  visionGated(): ReadonlyMap<string, (modelName: string) => string> {
    const map = new Map<string, (modelName: string) => string>();
    for (const tool of this.tools.values()) {
      if (tool.requiresVision) map.set(tool.definition.function.name, tool.requiresVision);
    }
    return map;
  }
}
