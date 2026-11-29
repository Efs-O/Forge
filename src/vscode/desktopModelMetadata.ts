/**
 * The six config fields a desktop's `GET /models` row is allowed to own, and the
 * one place those rules live.
 *
 * `Forge: Connect to my desktop` (which writes a new laptop entry) and
 * `Forge: Refresh desktop models` (which re-reads one that exists) both fill
 * `display_name`, `num_ctx`, `capabilities`, `model`, `token_count` and
 * `reasoning_effort` from the same desktop row. Before this module the rules
 * existed once, inside the entry builder, and a refresh that copied them by hand
 * would have drifted the moment one rule was sharpened — which is exactly what
 * the plan's review called out. So the projection lives here and both commands
 * call it.
 *
 * Two decisions worth seeing spelled out, because they are the ones a caller
 * could get wrong:
 *
 * - **A value is only copied when the real config schema accepts it.** Every
 *   produced value is parsed with its own `ModelConfigSchema` field shape, so a
 *   desktop build that invents a capability, or reports a 61-character display
 *   name, costs that one field rather than the whole write (an unknown string
 *   would fail `ForgeConfigSchema` and refuse every other model in the file).
 * - **No usable value is reported as missing, not as "keep what is there".**
 *   Connect leaves the field out of a new entry; a refresh has to *delete* the
 *   stale value, because a capability or a context window the desktop no longer
 *   reports would otherwise sit in the laptop config forever and feed the budget
 *   maths a number the desktop cannot honour. `missing` is how that is said.
 */

import { CapabilitiesSchema, ReasoningEffortSchema } from '../config/schemaShared';
import { ModelConfigSchema } from '../config/modelSchema';
import type { ModelConfig } from '../config/types';
import type { DesktopModelRow } from './desktopConnectPlan';

/** The capabilities `CapabilitiesSchema` accepts. A capability the desktop
 *  reports that is NOT in this list is dropped rather than written: an unknown
 *  string would fail `ForgeConfigSchema` and refuse the WHOLE write, so one
 *  desktop build inventing a new capability could not stop a laptop from getting
 *  the other sixteen models it was told about. */
export const KNOWN_CAPABILITIES = ['tool-call', 'vision', 'long-context'] as const;

/** The six fields a desktop row owns on a laptop entry. Nothing else: `sampling`,
 *  `endpoint`, `remote_start` and every other field belong to the laptop. */
export const OWNED_FIELDS = [
  'display_name',
  'num_ctx',
  'capabilities',
  'model',
  'token_count',
  'reasoning_effort',
] as const satisfies readonly (keyof ModelConfig)[];

export type OwnedField = (typeof OWNED_FIELDS)[number];

/** The owned fields, with the values the desktop's row supports for them. */
export type OwnedMetadata = Pick<ModelConfig, OwnedField>;

export interface OwnedProjection {
  /** The fields this row supplied a schema-valid value for. */
  set: OwnedMetadata;
  /** The fields it did NOT: absent, malformed, or refused by the schema. A
   *  refresh deletes whatever the entry carries for each of these. */
  missing: OwnedField[];
  /** What the owner has to be told about the omissions, in the words Connect
   *  already uses. Silence is deliberate where a field is simply optional. */
  notes: string[];
}

/**
 * Project one desktop row onto the six owned fields, applying the copy rules
 * once for both commands. Defensive by design: `GET /models` is answered by a
 * desktop build of unknown vintage, so every field is read as `unknown` and only
 * lands when the config schema itself accepts it.
 */
export function projectOwnedMetadata(row: DesktopModelRow, name: string): OwnedProjection {
  const set: Record<string, unknown> = {};
  const missing = new Set<OwnedField>();
  const notes: string[] = [];
  /** Copy `value` into `field` when that field's own schema shape accepts it;
   *  otherwise record the omission, with `note` when the owner has to hear why. */
  const put = (field: OwnedField, value: unknown, note?: string): void => {
    if (fieldAccepts(field, value)) set[field] = value;
    else {
      missing.add(field);
      if (note) notes.push(note);
    }
  };

  // `num_ctx` is what the budget maths reads, so a missing one is always said.
  const context = Number(row.context);
  put(
    'num_ctx',
    Number.isInteger(context) && context > 0 ? context : undefined,
    `"${name}": the desktop reported no usable context, so num_ctx is not set.`,
  );

  // An empty capability list is NOT "no capabilities": it is the desktop saying
  // nothing, and an empty array on the entry would say the other thing.
  const capabilities = Array.isArray(row.capabilities)
    ? row.capabilities.filter(
        (item): item is (typeof KNOWN_CAPABILITIES)[number] =>
          typeof item === 'string' && (KNOWN_CAPABILITIES as readonly string[]).includes(item),
      )
    : [];
  put('capabilities', capabilities.length > 0 ? capabilities : undefined);

  // `display_name` is capped at 60 in `modelSchema.ts`: copied only when it
  // differs from the name it describes and fits, never truncated behind the
  // owner's back. Equal to the name means there is nothing to say.
  const displayName = typeof row.display_name === 'string' ? row.display_name.trim() : '';
  if (displayName && displayName !== row.name) {
    put(
      'display_name',
      displayName,
      `"${name}": its desktop display name is longer than 60 characters, so it was not copied.`,
    );
  } else {
    missing.add('display_name');
  }

  const servedId = typeof row.model === 'string' ? row.model.trim() : '';
  put('model', servedId.length > 0 ? servedId : undefined);

  // `/tokenize` is a llama-server route outside `/v1`, and the pass-through
  // carries only the OpenAI-shaped paths, so a laptop that copied `tokenize`
  // would have a tokenizer that 404s. Left unset means `estimate`.
  const tokenCount = typeof row.token_count === 'string' ? row.token_count : '';
  put(
    'token_count',
    tokenCount === 'count_tokens' || tokenCount === 'estimate' ? tokenCount : undefined,
    tokenCount === 'tokenize'
      ? `"${name}": the desktop tokenizes with /tokenize, which the shared port does not carry, ` +
          'so token_count is left unset (counts are estimated).'
      : undefined,
  );

  // `exactOptionalPropertyTypes`: an optional field must be ABSENT, not present
  // with the value `undefined`, so an unusable effort is left out entirely
  // rather than written as `reasoning_effort: undefined`.
  const effort = typeof row.reasoning_effort === 'string' ? row.reasoning_effort : '';
  put('reasoning_effort', ReasoningEffortSchema.safeParse(effort).success ? effort : undefined);

  return {
    set: set as OwnedMetadata,
    missing: OWNED_FIELDS.filter((field) => missing.has(field)),
    notes,
  };
}

/** True when `field`'s own `ModelConfigSchema` shape accepts `value`. The schema
 *  is the only judge: a desktop that starts reporting `4296` as a context window
 *  or a capability nobody defined costs that one field, not the whole write. */
function fieldAccepts(field: OwnedField, value: unknown): boolean {
  if (value === undefined) return false;
  if (field === 'capabilities') return CapabilitiesSchema.safeParse(value).success;
  const shape = ModelConfigSchema.shape[field];
  return shape.safeParse(value).success;
}

/** A desktop answer, judged as a whole: either every row in it is a row, or the
 *  answer is not something a refresh may act on. */
export type StarterRows = { ok: true; rows: DesktopModelRow[] } | { ok: false; reason: string };

/**
 * Turn one desktop `GET /models` answer into refresh input, or refuse the WHOLE
 * answer. This is the one owner of that rule: the refresh's own read and the
 * read a `Forge: Check connection` hands over both come through here, so the
 * two cannot disagree about what a trustworthy list is.
 *
 * It refuses rather than skipping, because skipping is what deleted live entries.
 * `desktopConnect.toDesktopRow` answers a malformed row with `null` and callers
 * filtered those out — so a desktop that reported the row for a model this
 * laptop dials, in a shape Forge could not read, looked exactly like "that model
 * is gone", and the refresh removed the entry. A row whose IDENTITY cannot be
 * read (no name, no `remote` flag, the same name twice) therefore costs the
 * whole write.
 *
 * Note what it does NOT refuse: a row with a bad `context`, an unknown
 * capability, or a 61-character display name. Those are unusable METADATA, and
 * `projectOwnedMetadata` already turns each into a field delete with a note. A
 * refresh that deleted `num_ctx` because the desktop stopped reporting one is
 * the behaviour the plan asks for, not a defect.
 *
 * It does not call `toDesktopRow`, and that is deliberate: that helper defaults
 * a missing `remote` to `false`, which is precisely the guess ("the desktop
 * refuses it") this conversion exists to forbid.
 */
export function readStarterRows(values: unknown[]): StarterRows {
  const rows: DesktopModelRow[] = [];
  const seen = new Map<string, number>();
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, reason: `row ${index + 1} is not a model entry` };
    }
    const row = value as Record<string, unknown>;
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    if (!name) return { ok: false, reason: `row ${index + 1} has no model name` };
    // The one flag that says whether the desktop will serve this model. Absent
    // or a string is not "false": it is an answer Forge has no basis to act on.
    if (typeof row.remote !== 'boolean') {
      return {
        ok: false,
        reason:
          `"${name}" arrived without a true/false "remote" flag ` +
          `(${row.remote === undefined ? 'the key is missing' : `it is ${typeof row.remote}`}), ` +
          'so Forge cannot tell whether the desktop will serve it',
      };
    }
    const earlier = seen.get(name);
    if (earlier !== undefined) {
      return {
        ok: false,
        reason:
          `"${name}" was listed twice (rows ${earlier} and ${index + 1}), so the desktop's ` +
          'model list is contradictory',
      };
    }
    seen.set(name, index + 1);
    rows.push({
      name,
      display_name: row.display_name,
      remote: row.remote,
      reason: row.reason,
      context: row.context,
      capabilities: row.capabilities,
      model: row.model,
      token_count: row.token_count,
      reasoning_effort: row.reasoning_effort,
    });
  }
  return { ok: true, rows };
}
