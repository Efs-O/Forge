import type { ForgeConfig, ModelConfig, ProfileConfig } from '../../config/types';
import { mergeGroupsIntoModel } from '../../config/ConfigResolver';

/**
 * Resolved-view helpers for the Model Manager (F7/§2.3): fold `group(s)` and
 * `defaults` into a raw model entry for display, and report which top-level
 * keys were explicit on the raw entry so the webview can grey out anything
 * that's merely inherited. Split out of modelSnapshot.ts to stay under the
 * 350-LOC file limit. See docs/OWNERS.md.
 */

// Request-time profile fields `defaults` can supply (ConfigResolver.resolveRequestModel
// mirrors this set — kept in sync manually since ProfileConfig has no key-list export).
// Every field is named on both schemas, which is what lets the merge below read and
// write it by name; `satisfies` refuses an entry that stops being on one of them.
const DEFAULTS_FIELDS = [
  'system_prompt',
  'system_prompt_mode',
  'sampling',
  'think',
  'reasoning_effort',
  'strip_tools',
  'strip_thinking_channels',
  'capabilities',
] as const satisfies readonly (keyof ProfileConfig & keyof ModelConfig)[];

/** Copy one request-time field from `defaults` into `out` when the merged entry has
 *  none. Generic over the field so each keeps its own type: the value is written
 *  through `Object.assign` with a computed key because `out[field] = …` would demand
 *  it fit every field in the union at once. */
function fillField<K extends keyof ProfileConfig & keyof ModelConfig>(
  out: ModelConfig,
  defaults: ProfileConfig,
  field: K,
): void {
  if (out[field] !== undefined || defaults[field] === undefined) return;
  Object.assign(out, { [field]: defaults[field] });
}

/** `raw` with `group`/`groups` merged in, then any still-undefined
 *  request-time field filled from `config.defaults` (lowest precedence). */
export function resolveModelForDisplay(config: ForgeConfig, raw: ModelConfig): ModelConfig {
  const out = { ...mergeGroupsIntoModel(config, raw) };
  const defaults = config.defaults;
  if (!defaults) return out;

  for (const field of DEFAULTS_FIELDS) fillField(out, defaults, field);
  return out;
}

/** Top-level keys explicitly set on the raw config entry (excluding `name`) —
 *  anything in `resolved` but not here came from a group or `defaults`. */
export function overrideKeysOf(raw: ModelConfig): string[] {
  return Object.entries(raw)
    .filter(([key, value]) => key !== 'name' && value !== undefined)
    .map(([key]) => key);
}
