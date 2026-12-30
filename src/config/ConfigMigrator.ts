import * as fs from 'fs';
import * as path from 'path';
import * as YAML from 'yaml';
import {
  applyComputedGroups,
  computeGroups,
  NESTED_GROUP_FIELDS,
  splitFlatKey,
} from './ConfigGroupHeuristic';
import { errorMessage } from '../util/describeError';
import { isJsonObject } from '../util/jsonInput';
import { loadConfig } from './ConfigLoader';
import { GLOBAL_CONFIG_TRUST } from './workspaceConfigTrustRecord';
import {
  resolveRequestModel,
  resolveSpawnModel,
  splitModelProfile,
  listProfiles,
} from './ConfigResolver';
import {
  deepEqual,
  deleteModelSubField,
  setModelField,
  setTopLevel,
  updateConfigFile,
} from './ConfigWriter';
import type { ForgeConfig } from './types';

/**
 * One-shot migration: factor repeated spawn/sampling/endpoint/think blocks
 * across models into `groups:` ("boards") via `ConfigGroupHeuristic`, verify
 * a zero resolved-config diff, then write through the comment-preserving
 * writer. See docs/plans/CONFIG_OVERHAUL_PLAN.md §2.6 and §4 step 4. Owner for the
 * resolved-diff verifier and the end-to-end migration flow; the grouping
 * heuristic itself lives in `ConfigGroupHeuristic.ts`. Command registration
 * lives in `src/vscode/nativeCommands.ts` (`forge.compactConfig`). See
 * docs/OWNERS.md.
 */

/** Every identifier the verifier must check resolution for: every model
 *  name, short_name, alias key — and each of those combined with every
 *  defined request profile as `id@profile`. */
function collectResolveIds(config: ForgeConfig): string[] {
  const bases = new Set<string>();
  for (const model of config.models) {
    bases.add(model.name);
    if (model.short_name) bases.add(model.short_name);
  }
  for (const alias of Object.keys(config.aliases ?? {})) bases.add(alias);

  const profiles = listProfiles(config);
  const ids = new Set(bases);
  for (const base of bases) {
    for (const profile of profiles) ids.add(`${base}@${profile}`);
  }
  return [...ids];
}

export interface VerifyResult {
  ok: boolean;
  diffs: string[];
}

/**
 * The hard requirement: for every model name/alias/short_name and
 * name@profile combination, `resolveRequestModel` and `resolveSpawnModel`
 * must return deep-identical results against `oldConfig` and `newConfig`.
 * Any mismatch (or any resolution newly throwing) is reported; capped at
 * `maxDiffs` entries.
 */
export function verifyResolvedDiff(
  oldConfig: ForgeConfig,
  newConfig: ForgeConfig,
  maxDiffs = 10,
): VerifyResult {
  const diffs: string[] = [];
  for (const id of collectResolveIds(oldConfig)) {
    if (diffs.length >= maxDiffs) break;
    const request = compareResolution(
      `resolveRequestModel("${id}")`,
      () => resolveRequestModel(oldConfig, id),
      () => resolveRequestModel(newConfig, id),
    );
    if (request) diffs.push(request);

    const base = splitModelProfile(id).base;
    const spawn = compareResolution(
      `resolveSpawnModel("${base}")`,
      () => resolveSpawnModel(oldConfig, base),
      () => resolveSpawnModel(newConfig, base),
    );
    if (spawn) diffs.push(spawn);
  }
  return { ok: diffs.length === 0, diffs };
}

type Resolved = { group?: unknown; groups?: unknown };
type Outcome = { value: unknown } | { error: string };

function outcome(resolve: () => Resolved): Outcome {
  try {
    return { value: withoutGroupRefs(resolve()) };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

/** The diff line for one resolution, or undefined when both configs agree.
 *  Agreement includes both throwing the same error: an id@profile pair the
 *  old config already rejects (a model-specific `profiles` subset) is not a
 *  change the migration made. */
function compareResolution(
  label: string,
  resolveOld: () => Resolved,
  resolveNew: () => Resolved,
): string | undefined {
  const before = outcome(resolveOld);
  const after = outcome(resolveNew);
  if ('error' in after) {
    return 'error' in before && before.error === after.error
      ? undefined
      : `${label} now throws: ${after.error}`;
  }
  if ('error' in before) return `${label} no longer throws: ${before.error}`;
  if (deepEqual(before.value, after.value)) return undefined;
  return `${label} changed: ${describeDiff(before.value, after.value)}`;
}

/** `group`/`groups` are provenance metadata the migration intentionally
 *  attaches to a model — they carry no request/spawn behavior of their own
 *  (their *effect* is what every other field in the resolved output already
 *  captures), so the verifier ignores their literal presence and compares
 *  everything else byte-for-byte. */
function withoutGroupRefs(model: Resolved): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...model };
  delete rest['group'];
  delete rest['groups'];
  return rest;
}

function describeDiff(before: unknown, after: unknown): string {
  const beforeKeys = isJsonObject(before) ? before : {};
  const afterKeys = isJsonObject(after) ? after : {};
  const keys = new Set([...Object.keys(beforeKeys), ...Object.keys(afterKeys)]);
  const changed = [...keys].filter((k) => !deepEqual(beforeKeys[k], afterKeys[k]));
  return changed.join(', ') || '(unknown)';
}

/** Render each newly-added group's `spawn`/`sampling`/`tool_call_limits`
 *  sub-blocks in flow style (`{ … }`) to match the compact convention model
 *  entries already use for those fields — a freshly created Document node
 *  otherwise defaults to multi-line block style, which would inflate the
 *  very line count this migration exists to shrink. */
function styleGroupsCompact(doc: YAML.Document): void {
  const groupsNode = doc.get('groups', true);
  if (!groupsNode || !YAML.isMap(groupsNode)) return;
  for (const groupItem of groupsNode.items) {
    const groupMap = groupItem.value;
    if (!YAML.isMap(groupMap)) continue;
    for (const field of NESTED_GROUP_FIELDS) {
      const sub = groupMap.get(field, true);
      if (sub && (YAML.isMap(sub) || YAML.isSeq(sub))) sub.flow = true;
    }
  }
}

export interface MigrationResult {
  migrated: boolean;
  reason?: string;
  diffs?: string[];
  linesBefore?: number;
  linesAfter?: number;
  backupPath?: string;
  groupCount?: number;
}

/**
 * Run the migration end-to-end against the config file at `configPath`:
 * compute groups, verify a zero resolved-config diff, back up the original,
 * then rewrite via the comment-preserving writer. Writes nothing if the
 * verifier finds any mismatch or if no shared config is found to factor out.
 */
export function migrateConfig(configPath: string): MigrationResult {
  const directory = path.dirname(configPath);
  // Read-only: the migration groups keys of the raw file and verifies the resolved diff; it starts and connects nothing.
  const oldConfig = loadConfig(directory, { trust: GLOBAL_CONFIG_TRUST });
  const rawBefore = fs.readFileSync(configPath, 'utf8');
  const linesBefore = rawBefore.split('\n').length;

  const computed = computeGroups(oldConfig);
  if (Object.keys(computed.assignment).length === 0) {
    return {
      migrated: false,
      reason: 'no repeated spawn/sampling/endpoint blocks to factor into groups',
    };
  }

  const newConfig = applyComputedGroups(oldConfig, computed);
  const verify = verifyResolvedDiff(oldConfig, newConfig);
  if (!verify.ok) {
    return {
      migrated: false,
      reason: 'resolved-config verifier found mismatches',
      diffs: verify.diffs,
    };
  }

  const backupPath = `${configPath}.bak-v2migration`;
  fs.copyFileSync(configPath, backupPath);

  updateConfigFile(configPath, (doc) => {
    setTopLevel(doc, 'groups', computed.groups);
    styleGroupsCompact(doc);
    for (const [modelName, groupName] of Object.entries(computed.assignment)) {
      for (const flatKey of computed.removedFields[modelName] ?? []) {
        const { prefix, rest } = splitFlatKey(flatKey);
        if (prefix === 'scalar') setModelField(doc, modelName, rest, undefined);
        else deleteModelSubField(doc, modelName, prefix, rest);
      }
      setModelField(doc, modelName, 'group', groupName);
    }
  });

  const rawAfter = fs.readFileSync(configPath, 'utf8');
  const linesAfter = rawAfter.split('\n').length;

  return {
    migrated: true,
    linesBefore,
    linesAfter,
    backupPath,
    groupCount: Object.keys(computed.groups).length,
  };
}
