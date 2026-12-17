/** Pure refresh plan, keyed by `remote_start.model` identity. Only entries for
 * the answered starter can change; malformed snapshots and broken aliases or
 * active-model references refuse the whole plan. Replace desktop-owned fields,
 * preserve laptop settings/comments, and leave unrelated providers untouched.
 * The caller supplies the snapshot, the Connect targets and (optionally) the
 * relay read; this module does no I/O. */

import type { ForgeConfig, ModelConfig } from '../config/types';
import { starterUrls } from '../config/modelSchema';
import { splitModelProfile } from '../config/ConfigResolver';
import { parseJsonValue } from '../util/jsonInput';
import {
  normalizeAddress,
  planConnect,
  type ConnectPlan,
  type ConnectTargets,
  type DesktopModelRow,
} from './desktopConnectPlan';
import {
  OWNED_FIELDS,
  projectOwnedMetadata,
  type OwnedField,
  type OwnedMetadata,
} from './desktopModelMetadata';
import { planRelaySync, type RelaySyncRead } from './desktopRefreshRelay';

/** What a refresh decided to change on one existing entry: the desktop-owned
 *  fields to write, and the ones whose stale value has to go. */
export interface RefreshEntryChange {
  set: OwnedMetadata;
  delete: OwnedField[];
}

/** The six top-level projections a refresh must not be surprised by. Captured
 *  before the preview and re-compared inside the writer's lock: a refresh that
 *  planned against a five-minute-old file would otherwise delete an entry the
 *  owner added between the read and the write. */
export interface RefreshGuard {
  models: unknown;
  active_model: unknown;
  aliases: unknown;
  profiles: unknown;
  defaults: unknown;
  groups: unknown;
}

export const REFRESH_GUARD_FIELDS = [
  'models',
  'active_model',
  'aliases',
  'profiles',
  'defaults',
  'groups',
] as const satisfies readonly (keyof ForgeConfig)[];

/** The whole refresh, decided from the config and one desktop answer. */
export interface RefreshPlan {
  /** Laptop entry names whose remote model is gone — desktop entries the
   *  starter dropped, and (relay sync only) relay-owned entries the answered
   *  cloud relay no longer lists. */
  remove: string[];
  /** Cloud relay group names the sync emptied, which the write deletes from
   *  `groups`. Empty unless a relay sync ran. */
  removeGroups: string[];
  /** Entry name → the owned-field changes for it. Only entries that differ. */
  update: Record<string, RefreshEntryChange>;
  /** New remote identities: desktop rows through Connect's own builder, and —
   *  when the caller hands the run's relay read over — the cloud names through
   *  `planRelaySync`. */
  add: ConnectPlan;
  /** Set only when `active_model` named an entry this refresh removes. */
  activeModel?: string;
  /** What the owner has to be told, in their words. */
  notes: string[];
  /** Why nothing is written at all, or `null` when the plan is good. */
  refuse: string | null;
  /** The snapshot the writer must still see, unchanged, before it mutates. */
  guard: RefreshGuard;
}

/** The exact sentence the plan's review mandates when the file moved under the
 *  preview. Spelled once, so the writer and the tests cannot disagree. */
export const STALE_REFRESH_MESSAGE =
  'The config changed while refresh was being prepared. Run Refresh desktop models again.';

/** Snapshot the six semantic fields a refresh is allowed to depend on. A copy,
 *  so a config object re-read later cannot rewrite the guard it planned with. */
export function refreshGuard(config: ForgeConfig): RefreshGuard {
  const copy = (value: unknown): unknown =>
    value === undefined ? undefined : parseJsonValue(JSON.stringify(value));
  return {
    models: copy(config.models),
    active_model: copy(config.active_model),
    aliases: copy(config.aliases),
    profiles: copy(config.profiles),
    defaults: copy(config.defaults),
    groups: copy(config.groups),
  };
}

/**
 * Decide the whole refresh.
 *
 * @param config the laptop config as it stands
 * @param answeredStarter the starter address that answered `GET /models`
 * @param rows that answer, already read through `toDesktopRow`
 * @param targets the validated addresses and shared port new entries may use
 * @param relaySync the relay read this run took, or nothing at all for "no
 *  relay sync" — every 4-argument call is unchanged
 */
export function planRefresh(
  config: ForgeConfig,
  answeredStarter: string,
  rows: DesktopModelRow[],
  targets: ConnectTargets,
  relaySync?: RelaySyncRead,
): RefreshPlan {
  const plan: RefreshPlan = {
    remove: [],
    removeGroups: [],
    update: {},
    add: emptyConnectPlan(),
    notes: [],
    refuse: null,
    guard: refreshGuard(config),
  };
  const unusable = unusableSnapshotReason(rows);
  if (unusable) {
    plan.refuse = unusable;
    return plan;
  }
  const remoteRows = rows.filter((row) => row.remote === true);
  const rowByName = new Map(remoteRows.map((row) => [row.name, row]));

  // ── which entries belong to THIS desktop, and what identity each one holds ──
  const owned = config.models.filter((model) => belongsToStarter(model, answeredStarter));
  const represented = new Set(owned.map((model) => model.remote_start?.model ?? ''));

  // ── per entry: gone, or re-project the six fields ──────────────────────────
  for (const model of owned) {
    const remoteName = model.remote_start?.model ?? '';
    const row = rowByName.get(remoteName);
    if (!row) {
      plan.remove.push(model.name);
      continue;
    }
    const change = ownedFieldChange(model, row);
    if (change) {
      plan.update[model.name] = change.change;
      plan.notes.push(...change.notes);
    }
  }

  // ── new remote identities: only what nothing on this laptop represents ──────
  const unrepresented = remoteRows.filter((row) => !represented.has(row.name));
  const collision = unrepresented
    .map((row) => collisionWith(config, row.name, answeredStarter, represented))
    .filter((reason): reason is string => reason !== null);
  const [firstCollision] = collision;
  if (firstCollision !== undefined) {
    plan.refuse = firstCollision;
    return plan;
  }
  // Connect's own builder, on a view of the config where every represented
  // identity is already taken — that is what stops a renamed laptop entry from
  // gaining a second entry beside it.
  plan.add = planConnect(
    unrepresented,
    [],
    withRepresentedIdentities(config, represented),
    targets,
  );
  plan.add.alreadyThere = plan.add.alreadyThere.filter((name) => !represented.has(name));
  plan.notes.push(...plan.add.notes);

  // ── the relay half: sync the cloud entries with the read this run took ─────
  if (relaySync !== undefined) {
    const taken = new Set(config.models.map((model) => model.name));
    for (const entry of plan.add.entries) taken.add(entry.name);
    // Names the desktop half already removes no longer name a group after the
    // write, so the group pass counts them as gone. Additions still see only
    // `taken`: a desktop removal does not unblock a name for re-add.
    const sync = planRelaySync(config, relaySync, taken, new Set(plan.remove));
    plan.remove.push(...sync.remove);
    plan.removeGroups.push(...sync.removeGroups);
    plan.add.entries.push(...sync.entries);
    Object.assign(plan.add.groups, sync.groups);
    plan.notes.push(...sync.notes);
  }

  // ── references the removals would leave dangling ────────────────────────────
  const removed = new Set(plan.remove);
  // Step 3 counts every addition of this run, grouped or not: a cloud
  // addition keeps `active_model` alive just as a starter one does. The
  // `!entry.group` split is `describeRefreshChanges`' wording, not this.
  const added = plan.add.entries.map((entry) => entry.name);
  const active = decideActiveModel(config, removed, added);
  if (active.refuse) {
    plan.refuse = active.refuse;
    return plan;
  }
  if (active.name) plan.activeModel = active.name;
  const dangling = danglingReferences(config, removed);
  if (dangling.length) {
    plan.refuse =
      `Nothing was written: removing ${plan.remove.join(', ')} would leave ` +
      `${dangling.join(', ')} naming a model the desktop no longer serves. ` +
      'Fix that reference in config.yaml, or run the refresh again after.';
    return plan;
  }
  const jobsDefault = config.jobs?.default_model;
  if (typeof jobsDefault === 'string' && removed.has(splitModelProfile(jobsDefault).base)) {
    plan.notes.push(
      `jobs.default_model still names "${jobsDefault}", which the desktop no longer serves; ` +
        'Forge left it as it is — set it to a model that exists.',
    );
  }
  return plan;
}

/** True when the refresh has anything to write. A quiet refresh is the normal
 *  answer on a laptop that is already in step, and the auto trigger shows
 *  nothing at all for it. */
export function refreshHasChanges(plan: RefreshPlan): boolean {
  return (
    plan.remove.length > 0 ||
    plan.removeGroups.length > 0 ||
    Object.keys(plan.update).length > 0 ||
    plan.add.entries.length > 0 ||
    Object.keys(plan.add.groups).length > 0 ||
    plan.activeModel !== undefined
  );
}

/** The change list, in the owner's words: what goes, what is re-read, what is
 *  new. Both the command's confirmation and the auto trigger's message use it,
 *  so the owner sees the same list they would be approving. */
export function describeRefreshChanges(plan: RefreshPlan): string {
  const parts: string[] = [];
  if (plan.remove.length) parts.push(`Removed: ${plan.remove.join(', ')}.`);
  const updated = Object.keys(plan.update);
  if (updated.length) parts.push(`Updated: ${updated.join(', ')}.`);
  const added = plan.add.entries.filter((entry) => !entry.group).map((entry) => entry.name);
  if (added.length) parts.push(`Added: ${added.join(', ')}.`);
  // The cloud additions have a `group`, so the desktop-side filter above never
  // named them; they get their own sentence instead of vanishing from the list.
  const addedCloud = plan.add.entries
    .filter((entry) => entry.group !== undefined)
    .map((entry) => entry.name);
  if (addedCloud.length) parts.push(`Added cloud: ${addedCloud.join(', ')}.`);
  if (plan.removeGroups.length) {
    parts.push(
      `Removed the empty cloud ${plan.removeGroups.length === 1 ? 'group' : 'groups'}: ${plan.removeGroups.join(', ')}.`,
    );
  }
  if (plan.activeModel !== undefined) {
    parts.push(`The active model moves to "${plan.activeModel}".`);
  }
  return parts.join(' ');
}

/** An entry is this desktop's when its `remote_start.starter` list names the
 *  address that answered. The comparison is normalized (scheme case, a default
 *  port written or implied, a trailing slash) because the address in the config
 *  and the address that answered are the same machine written two ways more
 *  often than not. */
export function belongsToStarter(model: ModelConfig, answeredStarter: string): boolean {
  if (!model.remote_start) return false;
  const answered = normalizeAddress(answeredStarter);
  return starterUrls(model.remote_start).some((url) => normalizeAddress(url) === answered);
}

/** Why this snapshot is not something a refresh may act on. Kept apart so the
 *  "an unusable answer is not permission to delete" rule has one home. */
function unusableSnapshotReason(rows: DesktopModelRow[]): string | null {
  if (rows.length === 0) {
    return (
      'Nothing was written: the desktop answered with no models at all, which is not a ' +
      'list a refresh can act on.'
    );
  }
  const named = rows.filter((row) => typeof row.name === 'string' && row.name.trim().length > 0);
  if (named.length !== rows.length) {
    return (
      `Nothing was written: ${rows.length - named.length} of the desktop's ${rows.length} ` +
      'rows have no name, so the list cannot be trusted.'
    );
  }
  const counts = new Map<string, number>();
  for (const row of named) counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
  const duplicated = [...counts].filter(([, count]) => count > 1).map(([name]) => name);
  if (duplicated.length) {
    return (
      `Nothing was written: the desktop listed ${duplicated.join(', ')} more than once, so its ` +
      'model list is contradictory. Run Forge: Check connection, then try again.'
    );
  }
  if (!named.some((row) => row.remote === true)) {
    return (
      'Nothing was written: the desktop reported no model it will serve to this laptop, so it ' +
      'is treated as unreachable rather than as "everything here is gone".'
    );
  }
  return null;
}

/** The six-field replacement for one live entry: what to write, what to delete,
 *  and what the owner has to hear. `null` when the entry is already in step, so
 *  a laptop that is up to date costs no write. */
function ownedFieldChange(
  model: ModelConfig,
  row: DesktopModelRow,
): { change: RefreshEntryChange; notes: string[] } | null {
  const projection = projectOwnedMetadata(row, row.name);
  const set: Record<string, unknown> = {};
  const del: OwnedField[] = [];
  const notes: string[] = [];
  // The entry read as a bag of fields, so the owned-field loop can compare each
  // one without asserting per field: a shallow copy of the config entry.
  const current: Record<string, unknown> = Object.fromEntries(Object.entries(model));
  for (const field of OWNED_FIELDS) {
    const next = projection.set[field];
    if (next !== undefined) {
      if (!sameValue(current[field], next)) set[field] = next;
      continue;
    }
    // The desktop gives no usable value for it. A stale one on the entry is
    // removed rather than kept: a context window or capability the desktop no
    // longer reports would otherwise live on and feed the wrong numbers.
    if (current[field] !== undefined) {
      del.push(field);
      notes.push(
        `"${model.name}": the desktop reports no usable ${field}, so the stale value is removed.`,
      );
    }
  }
  if (Object.keys(set).length === 0 && del.length === 0) return null;
  return { change: { set: set, delete: del }, notes };
}

/** Deep-enough equality for the values these fields can hold: scalars, and a
 *  capability list, which the desktop may report in any order. */
function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item) => b.some((other) => sameValue(item, other)));
  }
  return a === b;
}

/** Why a new remote identity cannot be added, or `null` when it can. A name the
 *  laptop already uses for anything else is refused rather than skipped: silently
 *  skipping would hide a model the desktop is offering and would read as success. */
function collisionWith(
  config: ForgeConfig,
  remoteName: string,
  answeredStarter: string,
  represented: Set<string>,
): string | null {
  const taken = config.models.find(
    (model) => model.name === remoteName && !represented.has(remoteName),
  );
  if (!taken) return null;
  const ownedHere = belongsToStarter(taken, answeredStarter);
  return ownedHere
    ? `Nothing was written: "${remoteName}" is offered by the desktop, but this laptop's entry ` +
        `named "${remoteName}" points at the desktop model ` +
        `"${taken.remote_start?.model ?? ''}" instead. Rename or delete that entry, then refresh.`
    : `Nothing was written: the desktop offers a model named "${remoteName}", but this config ` +
        `already has an entry called "${remoteName}" that does not come from this desktop. ` +
        'Renaming one of them and refreshing again is the fix.';
}

/** Connect's builder needs to see every represented identity as already taken,
 *  without the refresh pretending those synthetic entries are real: they exist
 *  only in this in-memory view, and the writer never sees them. */
function withRepresentedIdentities(config: ForgeConfig, represented: Set<string>): ForgeConfig {
  const existing = new Set(config.models.map((model) => model.name));
  const synthetic = [...represented]
    .filter((name) => name && !existing.has(name))
    .map(
      (name): ModelConfig => ({
        name,
        provider: 'openai-compatible',
        remote_start: {
          starter: [starterProbeAddress(config) ?? 'http://127.0.0.1:8798'],
          model: name,
        },
      }),
    );
  return { ...config, models: [...config.models, ...synthetic] };
}

/** Any address this config already dials, for the synthetic view entries only.
 *  Never written to the file, so it only has to satisfy the schema. */
function starterProbeAddress(config: ForgeConfig): string | undefined {
  for (const model of config.models) {
    if (!model.remote_start) continue;
    const url = starterUrls(model.remote_start)[0];
    if (url) return url;
  }
  return undefined;
}

/** What to do with `active_model` when the refresh removes the entry it names.
 *  The plan's rule, in order: the first kept desktop entry; the first kept entry
 *  of any kind (cloud, local, CLI); the first addition of this run; and refuse
 *  only when nothing at all would be left. A profile suffix is refused too —
 *  carrying `@worker` onto a different model would be a guess about a profile
 *  that model may not expose, and the plan forbids inventing a fallback. */
function decideActiveModel(
  config: ForgeConfig,
  removed: Set<string>,
  addedNames: string[],
): { name?: string; refuse?: string } {
  const active = config.active_model;
  if (typeof active !== 'string' || active.length === 0) return {};
  const { base, profile } = splitModelProfile(active);
  if (!removed.has(base)) return {};
  if (profile) {
    return {
      refuse:
        `Nothing was written: active_model is "${active}", and the refresh removes the entry it ` +
        "names. Picking a replacement for a profile-suffixed model is the owner's call — set " +
        'active_model to a model that stays, then refresh again.',
    };
  }
  const keptDesktop = config.models.find(
    (model) => model.remote_start && !removed.has(model.name),
  )?.name;
  const keptAny = config.models.find((model) => !removed.has(model.name))?.name;
  const replacement = keptDesktop ?? keptAny ?? addedNames[0];
  if (!replacement) {
    return {
      refuse:
        `Nothing was written: active_model is "${active}", the refresh removes it, and no model ` +
        'would be left to point it at. Turn the model back on there, or set active_model to ' +
        'a model this laptop keeps.',
    };
  }
  return { name: replacement };
}

/** Aliases that would name a removed entry. The config writer tolerates a stale
 *  name it did not introduce, which is the wrong tolerance here: a refresh that
 *  quietly left `aliases.gemma4` pointing at a deleted model would look like a
 *  success and fail on the next request. So it is refused, naming the path. */
function danglingReferences(config: ForgeConfig, removed: Set<string>): string[] {
  const rows: string[] = [];
  for (const [key, value] of Object.entries(config.aliases ?? {})) {
    if (typeof value !== 'string') continue;
    if (removed.has(splitModelProfile(value).base)) rows.push(`aliases.${key} ("${value}")`);
  }
  return rows;
}

/** An empty Connect plan, for the refusal paths, so `plan.add` always has the
 *  shape the writer reads. */
function emptyConnectPlan(): ConnectPlan {
  return {
    entries: [],
    groups: {},
    alreadyThere: [],
    refused: [],
    notAdded: [],
    notes: [],
  };
}
