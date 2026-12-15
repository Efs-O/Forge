/**
 * What a conversation actually pays in its `tools` array, computed the way the
 * request builder computes it (`src/sidebar/turn/turnToolDefinitions.ts`):
 * registered definitions minus the lazy-group members hidden from a
 * conversation with no loaded groups (`hiddenLazyToolNames`), with the
 * FORGE_TOOLS tips rows moved into descriptions by `withToolTips`.
 *
 * Deterministic by construction: `test/support/maximalToolRegistry.ts` stays
 * the single source of the tool set (the media block and the halluscribe
 * bridge record live there), the tips rows come from the shipped table only
 * (`resources/tips/CODING_TIPS.md`; this repository's own `docs/CODING_TIPS.md`
 * is not what a user's chat gets, so it stays out of the measurement), and the budget
 * test forces `process.platform` to win32 so the host cannot change the set.
 */

import type { ToolDefinition } from '../../src/llm/types';
import { loadCodingTips } from '../../src/llm/codingTips';
import { splitToolTips, withToolTips } from '../../src/llm/toolTips';
import { ALL_TOOL_PERMISSIONS, ToolRegistry } from '../../src/tools/ToolRegistry';
import { lazyGroupMembers, lazyGroupNames } from './stateStores';

/** The FORGE_TOOLS rows of the shipped tips table, keyed by tool name. */
export function toolTipBullets(): ReadonlyMap<string, readonly string[]> {
  return splitToolTips(loadCodingTips()?.text ?? '').byTool;
}

export interface AdvertisedSetOptions {
  /** `tool_groups.eager` groups: their members stay listed without a load round. */
  eagerGroups?: readonly string[];
  /** The model's `tools:` allowlist: a named tool is never hidden. */
  allowlistedNames?: readonly string[];
  /** A conversation with groups activated via `load_tool_group`; `undefined` is the no-loaded-groups case. */
  conversationId?: string;
}

/**
 * The eager advertised set with tips applied — what a conversation with no
 * loaded groups sends. Same filter chain as `buildToolDefinitions`, minus the
 * two parts a request has but this measurement does not: the per-model budget
 * filter and the work-folder exclusions (no work folder here).
 */
export function eagerAdvertisedDefinitions(
  registry: ToolRegistry,
  opts: AdvertisedSetOptions = {},
): ToolDefinition[] {
  const hidden =
    registry.lazyToolGroups?.hiddenLazyToolNames(
      opts.conversationId,
      new Set(opts.allowlistedNames ?? []),
      new Set(opts.eagerGroups ?? []),
    ) ?? new Set<string>();
  const advertised = registry
    .definitions(new Set(ALL_TOOL_PERMISSIONS))
    .filter((definition) => !hidden.has(definition.function.name));
  return withToolTips(advertised, toolTipBullets());
}

/** Characters of `JSON.stringify` of the eager advertised set, tips included. */
export function advertisedCharCount(
  registry: ToolRegistry,
  opts: AdvertisedSetOptions = {},
): number {
  return JSON.stringify(eagerAdvertisedDefinitions(registry, opts)).length;
}

/** Characters of every registered tool with tips, hidden lazy members included. */
export function totalRegisteredCharCount(registry: ToolRegistry): number {
  return JSON.stringify(
    withToolTips(registry.definitions(new Set(ALL_TOOL_PERMISSIONS)), toolTipBullets()),
  ).length;
}

export interface LazyGroupCosts {
  /** Compact `JSON.stringify` chars of each group's members, tips included. */
  charsByGroup: Map<string, number>;
  /** Groups whose membership names a tool the registry does not define — an
   * MCP-bridged tool (halluscribe's `search_sessions`) has its schema in the
   * server binary, so no registry-only measurement can price it. */
  unresolvedByGroup: Map<string, string[]>;
}

/** Every lazy group's member cost with tips; `load_tool_group` itself is eager and excluded. */
export function lazyGroupCosts(registry: ToolRegistry): LazyGroupCosts {
  const bullets = toolTipBullets();
  const charsByGroup = new Map<string, number>();
  const unresolvedByGroup = new Map<string, string[]>();
  for (const group of lazyGroupNames()) {
    const members = lazyGroupMembers(group);
    const definitions: ToolDefinition[] = [];
    const unresolved: string[] = [];
    for (const name of members) {
      const tool = registry.get(name);
      if (tool === undefined) {
        unresolved.push(name);
        continue;
      }
      definitions.push(tool.describe ? tool.describe() : tool.definition);
    }
    charsByGroup.set(group, JSON.stringify(withToolTips(definitions, bullets)).length);
    if (unresolved.length > 0) unresolvedByGroup.set(group, unresolved);
  }
  return { charsByGroup, unresolvedByGroup };
}
