/** The relay half of a refresh: sync the laptop's cloud entries with the list
 * the answered desktop relay served — remove what it no longer serves, add what
 * it now serves, flip an entry whose kind no longer matches its group, and
 * remove a relay group the sync leaves empty. Pure: no fetch, no file, no
 * vscode. The caller hands it the relay read and every name the rest of the
 * plan already took, so no name is added twice. */

import { normalizeOpenAiCompatibleBaseUrl } from '../llm/CloudProviders';
import type { ForgeConfig, ModelConfig } from '../config/types';
import type { RelayModelRow } from '../llm/RemoteStarterHttp';
import { normalizeAddress, RELAY_GROUPS, relayGroup, type GroupShape } from './desktopConnectPlan';

/** The relay read a refresh syncs from: the first address that answered and
 *  its list, or the reason none answered. `undefined` at the call site means
 *  "no relay sync", which is why every 4-argument `planRefresh` call is
 *  unchanged. */
export type RelaySyncRead = { url: string; rows: RelayModelRow[] } | { failure: string };

/** What the relay half decided. A kind flip is a removal here AND an addition:
 *  the entry leaves its group and comes back bare `{ name, group }`, as in
 *  Connect — the laptop's own `sampling` or `api_key_secret` on it does not
 *  survive the flip. */
export interface RelaySyncPlan {
  /** Entry names the sync removes: gone from the relay's list, or flipped. */
  remove: string[];
  /** RELAY_GROUPS names whose endpoint matches the answered relay and that no
   *  remaining entry names any more, so the write deletes them from `groups`. */
  removeGroups: string[];
  /** New entries, in the relay's list order, each in the group its `kind` picks. */
  entries: Array<{ name: string; group: string }>;
  /** Group shapes for the entries above, only for a group this config lacks. */
  groups: Record<string, GroupShape>;
  /** What the owner has to be told, in their words. One owner per note: the
   *  refresh plan calls `planConnect` with no relay, so the cloud relay is
   *  spoken of here and nowhere else. */
  notes: string[];
}

/**
 * Decide the relay half of one refresh (the plan's rules 1-5).
 *
 * @param config the laptop config as it stands
 * @param relay the read this run took: the answered relay and its list, or why
 *  none answered
 * @param taken every config entry name plus every name the starter part of the
 *  plan adds, so no name is added twice; names this sync removes are addable
 * @param desktopRemoved names the desktop half of the plan already removes.
 *  They no longer name a group after the write, so the group pass counts them
 *  as gone; additions do not see them — `taken` still blocks a starter
 *  addition or config entry this sync did not remove itself
 */
export function planRelaySync(
  config: ForgeConfig,
  relay: RelaySyncRead,
  taken: Set<string>,
  desktopRemoved?: ReadonlySet<string>,
): RelaySyncPlan {
  const out: RelaySyncPlan = { remove: [], removeGroups: [], entries: [], groups: {}, notes: [] };
  if ('failure' in relay) {
    out.notes.push(
      `The desktop cloud relay did not answer (${relay.failure}); cloud models were left as they are.`,
    );
    return out;
  }
  for (const group of mismatchedGroups(config, relay.url)) {
    out.notes.push(
      `The "${group}" group does not point at the relay that answered (${relay.url}), ` +
        'so its cloud models were left as they are.',
    );
  }
  const listed = new Set(
    relay.rows.map((row) => row.id.trim()).filter((id): id is string => id.length > 0),
  );
  if (listed.size === 0) {
    // An empty answer is more likely a desktop misconfiguration than an intent
    // to delete every cloud model, so nothing is removed, nothing added, and no
    // group goes — the cloud half is left exactly as it is.
    out.notes.push('The desktop cloud relay lists no models; cloud entries were left as they are.');
    return out;
  }
  const kindByName = new Map(relay.rows.map((row) => [row.id.trim(), row.kind]));
  const removals = relayRemovals(config, relay.url, listed, kindByName);
  out.remove.push(...removals.remove);
  const additions = relayAdditions(config, relay, removals.removedNames, taken);
  out.entries.push(...additions.entries);
  Object.assign(out.groups, additions.groups);
  out.removeGroups.push(
    ...relayGroupRemovals(config, relay.url, removals.removedNames, desktopRemoved, out.entries),
  );
  return out;
}

/** Rule 2's removal pass: an owned entry the answered list dropped, or one
 *  whose relay `kind` no longer matches its group. The removed names are the
 *  ones the addition pass may re-add — a kind flip comes back in the right
 *  group, and a name the list dropped never comes back. */
function relayRemovals(
  config: ForgeConfig,
  relayUrl: string,
  listed: Set<string>,
  kindByName: Map<string, string>,
): { remove: string[]; removedNames: Set<string> } {
  const remove: string[] = [];
  const removedNames = new Set<string>();
  for (const entry of relayOwnedEntries(config, relayUrl)) {
    if (listed.has(entry.name) && entry.group === groupFor(kindByName.get(entry.name))) continue;
    // Gone from the list, or a kind that no longer matches its group: the entry
    // goes. The addition pass re-adds it in the right group when the relay still
    // lists it — a kind flip.
    remove.push(entry.name);
    removedNames.add(entry.name);
  }
  return { remove, removedNames };
}

/** Rule 2's addition pass: every listed name nothing else carries, each in the
 *  group its `kind` picks, with the group shape only for a group this config
 *  does not have. */
function relayAdditions(
  config: ForgeConfig,
  relay: { url: string; rows: RelayModelRow[] },
  removedNames: Set<string>,
  taken: Set<string>,
): { entries: Array<{ name: string; group: string }>; groups: Record<string, GroupShape> } {
  const entries: Array<{ name: string; group: string }> = [];
  const groups: Record<string, GroupShape> = {};
  // A name the config carries or the starter part adds is skipped UNLESS this
  // sync removed it: that is what lets a kind flip come back, and what keeps a
  // relay name that is already a starter addition from being added twice.
  const blocked = new Set<string>();
  for (const name of taken) if (!removedNames.has(name)) blocked.add(name);
  const addedNames = new Set<string>();
  for (const row of relay.rows) {
    const name = row.id.trim();
    if (!name || blocked.has(name) || addedNames.has(name)) continue;
    addedNames.add(name);
    const group = groupFor(row.kind);
    entries.push({ name, group });
    // Only a group this config does not have, as in Connect: an existing one may
    // point at a different host (a laptop that moved networks and was edited by
    // hand) and is left byte-identical.
    if (!config.groups?.[group]) groups[group] = relayGroup(group, relay.url);
  }
  return { entries, groups };
}

/** Rule 5's group pass: a RELAY_GROUPS group whose endpoint matches the
 *  answered relay and that no remaining entry names any more — `removedNames`
 *  are this sync's own removals, `desktopRemoved` the desktop half's; both no
 *  longer name a group after the write. */
function relayGroupRemovals(
  config: ForgeConfig,
  relayUrl: string,
  removedNames: Set<string>,
  desktopRemoved: ReadonlySet<string> | undefined,
  addedEntries: Array<{ name: string; group: string }>,
): string[] {
  const removeGroups: string[] = [];
  for (const group of Object.values(RELAY_GROUPS)) {
    const shape = config.groups?.[group];
    // A relay group on another host is never removed — "no other group is
    // removed" — and a group this config does not have has nothing to delete.
    if (!shape || !endpointMatches(shape.endpoint, relayUrl)) continue;
    const stillNamed =
      config.models.some(
        (model) =>
          !removedNames.has(model.name) &&
          !desktopRemoved?.has(model.name) &&
          namesGroup(model, group),
      ) || addedEntries.some((entry) => entry.group === group);
    if (!stillNamed) removeGroups.push(group);
  }
  return removeGroups;
}

/** The config entries the relay sync owns (rule 1): a singular `group` naming
 *  a relay group whose endpoint IS the answered relay, and nothing of its own —
 *  no `endpoint`, no `provider`, no `remote_start`. A plural `groups` list is
 *  never owned. `sampling`, `num_ctx`, `capabilities` and `api_key_secret` do
 *  NOT disown: the relay no longer serving the name makes the entry dead anyway,
 *  and a re-add is bare `{ name, group }`, as in Connect. */
function relayOwnedEntries(config: ForgeConfig, relayUrl: string): ModelConfig[] {
  const owned: ModelConfig[] = [];
  for (const model of config.models) {
    const group = model.group;
    if (group === undefined || !isRelayGroup(group)) continue;
    if (model.groups !== undefined) continue;
    if (model.endpoint !== undefined) continue;
    if (model.provider !== undefined) continue;
    if (model.remote_start !== undefined) continue;
    if (!endpointMatches(config.groups?.[group]?.endpoint, relayUrl)) continue;
    owned.push(model);
  }
  return owned;
}

/** The RELAY_GROUPS names this config carries whose endpoint is NOT the relay
 *  that answered. Their entries cannot be owned, and the note names the group
 *  instead of leaving them silently untouched (a hand-written `…/v1` still
 *  matches; any other path does not). */
function mismatchedGroups(config: ForgeConfig, relayUrl: string): string[] {
  const mismatched: string[] = [];
  for (const group of Object.values(RELAY_GROUPS)) {
    const shape = config.groups?.[group];
    if (shape && !endpointMatches(shape.endpoint, relayUrl)) mismatched.push(group);
  }
  return mismatched;
}

function isRelayGroup(group: string): boolean {
  return group === RELAY_GROUPS.openai || group === RELAY_GROUPS.ollama;
}

/** The group a relay `kind` picks, with anything unrecognised read as `openai`,
 *  exactly as Connect's relay branch does. */
function groupFor(kind: string | undefined): string {
  return RELAY_GROUPS[kind === 'ollama' ? 'ollama' : 'openai'];
}

/** Two spellings of the same relay address: `/v1` stripped off both, then the
 *  form `normalizeAddress` agrees on. */
function endpointMatches(endpoint: string | undefined, relayUrl: string): boolean {
  if (endpoint === undefined) return false;
  return (
    normalizeAddress(normalizeOpenAiCompatibleBaseUrl(endpoint)) ===
    normalizeAddress(normalizeOpenAiCompatibleBaseUrl(relayUrl))
  );
}

/** Whether an entry names a group through its singular `group` or its plural
 *  `groups` list — rule 5 counts both, so a plural-only reference keeps a group. */
function namesGroup(model: ModelConfig, group: string): boolean {
  return model.group === group || (model.groups ?? []).includes(group);
}
